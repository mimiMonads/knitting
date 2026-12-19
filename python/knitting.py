"""A small process-pool prototype using shared memory for call payloads."""

from __future__ import annotations

import asyncio
from concurrent.futures import Future
from multiprocessing import shared_memory
import pickle
import secrets
import struct
from typing import Any, Callable, Mapping

from bitmap_pool import BitmapExecutor


# A call has private request and response blocks. The executor's process-safe
# queues publish ownership: these fields are *not* atomic and must not be
# polled while the other process owns the block.
_HEADER = struct.Struct("!4sBBB16sQ")
_MAGIC = b"KNTG"
_VERSION = 1
_REQUEST, _RESPONSE = 1, 2
_READY, _CLAIMED, _RESERVED, _COMPLETE, _ACKNOWLEDGED = range(1, 6)
# Keep small serialized arguments in the request slot. Larger values and pools
# with larger result limits retain the per-call shared-memory frame path.
_INLINE_ARGUMENT_BYTES = 4096
_STAGING_LIMIT = 1024 * 1024


class ProtocolError(ValueError):
    """A shared-memory frame does not belong to the expected call or phase."""


def _write_frame(buf, role: int, state: int, call_id: bytes, data: bytes) -> None:
    if len(data) > len(buf) - _HEADER.size:
        raise ProtocolError("payload exceeds shared-memory frame capacity")
    buf[_HEADER.size:_HEADER.size + len(data)] = data
    _HEADER.pack_into(buf, 0, _MAGIC, _VERSION, role, state, call_id, len(data))


def _read_frame(buf, role: int, state: int, call_id: bytes, capacity: int) -> bytes:
    if len(buf) < _HEADER.size:
        raise ProtocolError("truncated shared-memory frame")
    magic, version, actual_role, actual_state, actual_id, length = _HEADER.unpack_from(buf)
    if magic != _MAGIC or version != _VERSION:
        raise ProtocolError("invalid shared-memory protocol or version")
    if actual_role != role or actual_state != state:
        raise ProtocolError("unexpected shared-memory frame role or state")
    if actual_id != call_id:
        raise ProtocolError("shared-memory frame belongs to a different call")
    if length > capacity or length > len(buf) - _HEADER.size:
        raise ProtocolError("shared-memory frame length exceeds capacity")
    return bytes(buf[_HEADER.size:_HEADER.size + length])


# Populated once in each worker by the process-pool initializer.
_worker_tasks: dict[str, Callable[[Any], Any]] = {}


def _initialize_worker(tasks: dict[str, Callable[[Any], Any]]) -> None:
    global _worker_tasks
    _worker_tasks = tasks


def _execute(name: str, input_name: str, input_size: int,
             output_name: str, output_capacity: int, call_id: bytes) -> int:
    """The queue hands both frames to this worker until its result is sent."""
    input_block = shared_memory.SharedMemory(name=input_name)
    try:
        output_block = shared_memory.SharedMemory(name=output_name)
        try:
            encoded = _read_frame(input_block.buf, _REQUEST, _READY, call_id, input_size)
            if len(encoded) != input_size:
                raise ProtocolError("request length does not match its descriptor")
            if _read_frame(output_block.buf, _RESPONSE, _RESERVED, call_id, output_capacity):
                raise ProtocolError("reserved response frame is not empty")
            _write_frame(input_block.buf, _REQUEST, _CLAIMED, call_id, encoded)
            argument = pickle.loads(encoded)
            result = _worker_tasks[name](argument)
            encoded = pickle.dumps(result, protocol=pickle.HIGHEST_PROTOCOL)
            if len(encoded) > output_capacity:
                raise ValueError(
                    f"serialized result is {len(encoded)} bytes; "
                    f"max_result_bytes is {output_capacity}"
                )
            _write_frame(output_block.buf, _RESPONSE, _COMPLETE, call_id, encoded)
        finally:
            output_block.close()
    finally:
        input_block.close()
    return len(encoded)


def _execute_inline(name: str, argument: bytes, output_capacity: int) -> bytes:
    result = _worker_tasks[name](pickle.loads(argument))
    encoded = pickle.dumps(result, protocol=pickle.HIGHEST_PROTOCOL)
    if len(encoded) > output_capacity:
        raise ValueError(
            f"serialized result is {len(encoded)} bytes; "
            f"max_result_bytes is {output_capacity}"
        )
    return encoded


class Call:
    """A submitted call: await it in asyncio or use result() in sync code."""

    def __init__(self, work: Future, result: Future):
        self._work = work
        self._result = result

    async def _wait(self):
        wrapped = asyncio.wrap_future(self._result)
        # A caller may stop waiting before the worker fails. Retrieving the
        # exception prevents an orphaned asyncio Future warning, while other
        # callers can still await or read the underlying result.
        wrapped.add_done_callback(lambda f: None if f.cancelled() else f.exception())
        return await asyncio.shield(wrapped)

    def __await__(self):
        return self._wait().__await__()

    def result(self, timeout: float | None = None) -> Any:
        return self._result.result(timeout)

    def exception(self, timeout: float | None = None) -> BaseException | None:
        return self._result.exception(timeout)

    def done(self) -> bool:
        return self._result.done()

    def cancel(self) -> bool:
        """Cancel a call that has not started; running work is not interrupted."""
        return self._work.cancel()

    def cancelled(self) -> bool:
        return self._result.cancelled()


class _Calls:
    def __init__(self, pool: Pool):
        self._pool = pool

    def __getattr__(self, name: str):
        if name not in self._pool._tasks:
            raise AttributeError(f"no task named {name!r}")
        return lambda argument: self._pool.submit(name, argument)


class Pool:
    """Run registered, one-argument functions in separate Python processes."""

    def __init__(self, tasks: Mapping[str, Callable[[Any], Any]], *,
                 workers: int | None = None, max_result_bytes: int = 1024 * 1024,
                 spin_microseconds: float | None = None, park_ms: float | None = 1):
        self._tasks = dict(tasks)
        if not self._tasks:
            raise ValueError("at least one task is required")
        for name, function in self._tasks.items():
            if not isinstance(name, str) or not name.isidentifier() or name.startswith("_"):
                raise ValueError("task names must be public Python identifiers")
            if not callable(function) or asyncio.iscoroutinefunction(function):
                raise TypeError(f"task {name!r} must be a synchronous callable")
        if workers is not None and (isinstance(workers, bool) or not isinstance(workers, int) or workers < 1):
            raise ValueError("workers must be a positive integer")
        if isinstance(max_result_bytes, bool) or not isinstance(max_result_bytes, int) or max_result_bytes < 1:
            raise ValueError("max_result_bytes must be a positive integer")
        self._max_result_bytes = max_result_bytes
        self._executor = BitmapExecutor(
            self._tasks, max_workers=workers,
            staging_capacity=min(max_result_bytes, _STAGING_LIMIT),
            spin_microseconds=spin_microseconds, park_ms=park_ms,
        )
        self.call = _Calls(self)

    def submit(self, name: str, argument: Any) -> Call:
        if name not in self._tasks:
            raise KeyError(f"no task named {name!r}")
        encoded = pickle.dumps(argument, protocol=pickle.HIGHEST_PROTOCOL)
        # Leave ample room for the task name and descriptor in the slot;
        # unusually long names use the existing frame path.
        if (len(encoded) <= _INLINE_ARGUMENT_BYTES and len(name.encode("utf-8")) <= 1024
                and self._max_result_bytes <= _STAGING_LIMIT):
            work = self._executor.submit(_execute_inline, name, encoded, self._max_result_bytes)
            result: Future = Future()

            def complete_inline(future: Future) -> None:
                if future.cancelled():
                    result.cancel()
                    return
                try:
                    value = pickle.loads(future.result())
                except BaseException as exc:
                    result.set_exception(exc)
                else:
                    result.set_result(value)

            work.add_done_callback(complete_inline)
            return Call(work, result)
        call_id = secrets.token_bytes(16)
        input_block = shared_memory.SharedMemory(create=True, size=_HEADER.size + len(encoded))
        try:
            output_block = shared_memory.SharedMemory(create=True, size=_HEADER.size + self._max_result_bytes)
        except BaseException:
            input_block.close()
            input_block.unlink()
            raise
        try:
            _write_frame(input_block.buf, _REQUEST, _READY, call_id, encoded)
            _write_frame(output_block.buf, _RESPONSE, _RESERVED, call_id, b"")
            work = self._executor.submit(
                _execute, name, input_block.name, len(encoded),
                output_block.name, self._max_result_bytes, call_id,
            )
        except BaseException:
            input_block.close()
            input_block.unlink()
            output_block.close()
            output_block.unlink()
            raise

        result: Future = Future()

        def complete(future: Future) -> None:
            value = None
            error = None
            cancelled = future.cancelled()
            try:
                if not cancelled:
                    size = future.result()
                    request = _read_frame(input_block.buf, _REQUEST, _CLAIMED, call_id, len(encoded))
                    if len(request) != len(encoded):
                        raise ProtocolError("claimed request length does not match its descriptor")
                    response = _read_frame(output_block.buf, _RESPONSE, _COMPLETE, call_id, self._max_result_bytes)
                    if len(response) != size:
                        raise ProtocolError("response length does not match its completion")
                    value = pickle.loads(response)
                    _write_frame(output_block.buf, _RESPONSE, _ACKNOWLEDGED, call_id, response)
            except BaseException as exc:
                error = exc
            finally:
                input_block.close()
                input_block.unlink()
                output_block.close()
                output_block.unlink()
            if cancelled:
                result.cancel()
            elif error is not None:
                result.set_exception(error)
            else:
                result.set_result(value)

        work.add_done_callback(complete)
        return Call(work, result)

    def shutdown(self, wait: bool = True, *, cancel_futures: bool = False) -> None:
        self._executor.shutdown(wait=wait, cancel_futures=cancel_futures)

    def __enter__(self) -> Pool:
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.shutdown()


def create_pool(tasks: Mapping[str, Callable[[Any], Any]], *,
                workers: int | None = None, max_result_bytes: int = 1024 * 1024,
                spin_microseconds: float | None = None, park_ms: float | None = 1) -> Pool:
    return Pool(tasks, workers=workers, max_result_bytes=max_result_bytes,
                spin_microseconds=spin_microseconds, park_ms=park_ms)
