"""Process-pool executor using Knitting-style request and return slot lanes.

The executor queues only small descriptors; the caller owns payload blocks.
"""
from __future__ import annotations

from concurrent.futures import Future
from concurrent.futures.process import BrokenProcessPool
import multiprocessing
from multiprocessing import shared_memory
import os
import pickle
import queue
import threading

from slot_queue import QueueClosed, SlotQueue, validate_duration


_SLOT_BYTES = 8192
_POLL = 0.1
_STOP = None


def _worker_main(requests, responses, tasks, staging_name, spin_microseconds, park_ms):
    # Import here so this module remains independent of the public pool API.
    from knitting import _execute, _execute_inline, _initialize_worker

    _initialize_worker(tasks)
    staging = shared_memory.SharedMemory(name=staging_name)
    while True:
        try:
            claim = requests.claim(spin_microseconds=spin_microseconds, park_ms=park_ms)
        except QueueClosed:
            return
        with claim:
            message = pickle.loads(claim.data)
        if message is _STOP:
            return
        call_id, inline, args = message
        try:
            if inline:
                value = _execute_inline(*args)
                # Result data larger than a queue slot is placed in the
                # worker's reusable shared staging block. The parent copies it
                # before assigning the worker another call.
                if len(value) > _SLOT_BYTES // 2:
                    staging.buf[:len(value)] = value
                    value = (True, len(value))
                else:
                    value = (False, value)
            else:
                value = _execute(*args)
            response = (call_id, True, value)
            encoded = pickle.dumps(response, protocol=pickle.HIGHEST_PROTOCOL)
        except BaseException as exc:
            try:
                encoded = pickle.dumps((call_id, False, exc), protocol=pickle.HIGHEST_PROTOCOL)
            except BaseException:
                encoded = pickle.dumps((call_id, False, RuntimeError(
                    f"worker raised an unpicklable {type(exc).__name__}: {exc}"
                )), protocol=pickle.HIGHEST_PROTOCOL)
        if len(encoded) > _SLOT_BYTES:
            encoded = pickle.dumps((call_id, False, RuntimeError(
                "worker exception exceeds the return descriptor capacity"
            )), protocol=pickle.HIGHEST_PROTOCOL)
        try:
            responses.put(encoded)
        except QueueClosed:
            return


class BitmapExecutor:
    """Small Future executor with dedicated bidirectional bitmap lanes.

    ``submit`` is nonblocking even when the lanes are full. At most one call
    is assigned per worker; outstanding calls wait locally and remain
    cancellable until dispatched. Only the parent owns payload cleanup.
    """

    def __init__(self, tasks, max_workers=None, staging_capacity=1024 * 1024,
                 spin_microseconds=None, park_ms=1):
        self._ctx = multiprocessing.get_context("spawn")
        self._count = max_workers or min(4, os.cpu_count() or 1)
        self.spin_microseconds = (50 if self._count == 1 else 0) if spin_microseconds is None else spin_microseconds
        self.park_ms = park_ms
        validate_duration(self.spin_microseconds, "spin_microseconds")
        if park_ms is not None:
            validate_duration(park_ms, "park_ms")
        self._lock = threading.Lock()
        self._pending = queue.Queue()
        self._active = [None] * self._count
        self._slots = [threading.Semaphore(1) for _ in range(self._count)]
        self._expected_exit = [False] * self._count
        self._next_id = 0
        self._shutdown = False
        self._broken = None
        self._stop_event = threading.Event()
        self._cleanup = None
        self._requests = [SlotQueue(max_payload=_SLOT_BYTES, ctx=self._ctx) for _ in range(self._count)]
        self._responses = [SlotQueue(max_payload=_SLOT_BYTES, ctx=self._ctx) for _ in range(self._count)]
        self._staging = []
        try:
            for _ in range(self._count):
                self._staging.append(shared_memory.SharedMemory(create=True, size=staging_capacity))
        except BaseException:
            for block in self._staging:
                block.close()
                block.unlink()
            raise
        self._processes = [self._ctx.Process(
            target=_worker_main, args=(self._requests[i], self._responses[i], tasks, self._staging[i].name,
                                       self.spin_microseconds, self.park_ms)
        ) for i in range(self._count)]
        started = []
        try:
            for process in self._processes:
                process.start()
                started.append(process)
        except BaseException:
            for process in started:
                process.terminate()
            for process in started:
                process.join()
            for block in self._staging:
                block.close()
                block.unlink()
            raise
        self._feeders = [threading.Thread(target=self._feed, args=(i,), daemon=True) for i in range(self._count)]
        self._collectors = [threading.Thread(target=self._collect, args=(i,), daemon=True) for i in range(self._count)]
        self._monitor = threading.Thread(target=self._watch, daemon=True)
        for thread in self._feeders + self._collectors:
            thread.start()
        self._monitor.start()

    def submit(self, fn, *args):
        # _execute's arguments are block names, sizes and IDs, never payloads.
        with self._lock:
            if self._broken is not None:
                raise self._broken
            if self._shutdown:
                raise RuntimeError("cannot schedule new futures after shutdown")
            call_id = self._next_id
            self._next_id += 1
            inline = fn.__name__ == "_execute_inline"
            data = pickle.dumps((call_id, inline, args), protocol=pickle.HIGHEST_PROTOCOL)
            if len(data) > _SLOT_BYTES:
                raise ValueError("request descriptor exceeds slot capacity")
            future = Future()
            self._pending.put_nowait((call_id, future, data, inline))
            return future

    def _feed(self, index):
        semaphore = self._slots[index]
        while not self._stop_event.is_set():
            if not semaphore.acquire(timeout=_POLL):
                continue
            future = None
            try:
                while not self._stop_event.is_set():
                    try:
                        item = self._pending.get(timeout=_POLL)
                        break
                    except queue.Empty:
                        continue
                else:
                    semaphore.release()
                    return
                if item is _STOP:
                    with self._lock:
                        self._expected_exit[index] = True
                    encoded = pickle.dumps(_STOP)
                    while not self._stop_event.is_set():
                        try:
                            self._requests[index].put(encoded, timeout=_POLL)
                            break
                        except TimeoutError:
                            continue
                    semaphore.release()
                    return
                call_id, future, data, inline = item
                if not future.set_running_or_notify_cancel():
                    semaphore.release()
                    continue
                with self._lock:
                    broken = self._broken
                    if broken is None:
                        self._active[index] = (call_id, future, inline)
                if broken is not None:
                    future.set_exception(broken)
                    semaphore.release()
                    return
                while not self._stop_event.is_set():
                    try:
                        self._requests[index].put(data, timeout=_POLL)
                        break
                    except TimeoutError:
                        continue
            except BaseException as exc:
                self._fail(f"request dispatch failed: {exc}")
                # A failure can occur after dequeue but before the future is
                # registered in _active. In that window _fail cannot find it.
                if future is not None and not future.done():
                    try:
                        future.set_exception(self._broken)
                    except BaseException:
                        # Cancellation or a concurrent completion won.
                        pass
                return

    def _collect(self, index):
        while not self._stop_event.is_set():
            try:
                try:
                    claim = self._responses[index].claim(timeout=_POLL)
                except TimeoutError:
                    continue
                with claim:
                    call_id, success, outcome = pickle.loads(claim.data)
                with self._lock:
                    active = self._active[index]
                    if active is None or active[0] != call_id:
                        raise RuntimeError("unexpected worker response ID")
                if success and active[2]:
                    staged, value = outcome
                    if staged:
                        if not isinstance(value, int) or not 0 <= value <= self._staging[index].size:
                            raise RuntimeError("invalid staged result length")
                        outcome = bytes(self._staging[index].buf[:value])
                    else:
                        outcome = value
                with self._lock:
                    if self._active[index] is active:
                        self._active[index] = None
                self._slots[index].release()
                future = active[1]
                if success:
                    future.set_result(outcome)
                else:
                    future.set_exception(outcome)
            except QueueClosed:
                return
            except BaseException as exc:
                self._fail(f"response collection failed: {exc}")
                return

    def _watch(self):
        while not self._stop_event.wait(_POLL):
            for index, process in enumerate(self._processes):
                if process.exitcode is None:
                    continue
                with self._lock:
                    expected = self._expected_exit[index]
                if not expected or process.exitcode != 0:
                    self._fail(f"worker exited unexpectedly (exit code {process.exitcode})")
                    return
            if all(process.exitcode is not None for process in self._processes):
                return

    def _fail(self, message):
        with self._lock:
            if self._broken is not None:
                return
            self._broken = BrokenProcessPool(message)
            self._shutdown = True
            self._stop_event.set()
            active = [entry[1] for entry in self._active if entry is not None]
            self._active = [None] * self._count
            queued = []
            while True:
                try:
                    item = self._pending.get_nowait()
                except queue.Empty:
                    break
                if item is not _STOP:
                    queued.append(item[1])
            error = self._broken
        for future in active + queued:
            if not future.done():
                try:
                    future.set_exception(error)
                except BaseException:
                    pass
        for process in self._processes:
            if process.is_alive():
                process.terminate()
        self._start_cleanup()

    def _start_cleanup(self):
        with self._lock:
            if self._cleanup is None:
                self._cleanup = threading.Thread(target=self._finish, daemon=True)
                self._cleanup.start()
            return self._cleanup

    def _finish(self):
        for process in self._processes:
            process.join()
        self._stop_event.set()
        for thread in self._feeders + self._collectors:
            thread.join()
        for lane in self._requests + self._responses:
            lane.close()
        for block in self._staging:
            block.close()
            block.unlink()

    def shutdown(self, wait=True, *, cancel_futures=False):
        cancelled = []
        with self._lock:
            if not self._shutdown:
                self._shutdown = True
                if cancel_futures:
                    while True:
                        try:
                            item = self._pending.get_nowait()
                        except queue.Empty:
                            break
                        if item is not _STOP:
                            cancelled.append(item[1])
                for _ in self._processes:
                    self._pending.put_nowait(_STOP)
        for future in cancelled:
            future.cancel()
        cleanup = self._start_cleanup()
        if wait:
            cleanup.join()
