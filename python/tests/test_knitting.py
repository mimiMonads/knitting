import asyncio
from concurrent.futures import CancelledError
from concurrent.futures.process import BrokenProcessPool
from multiprocessing import shared_memory
from unittest import mock
import os
import pickle
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from knitting import create_pool


def square(value):
    return value * value


def worker_pid(_):
    return os.getpid()


def fail(_):
    raise ValueError("task failed")


def large_result(size):
    return b"x" * size


def echo(value):
    return value


def sleep_then(value):
    time.sleep(0.15)
    return value


def crash(_):
    os._exit(13)


def slow_fail(_):
    time.sleep(0.15)
    raise ValueError("late failure")


def slow_pid(_):
    time.sleep(0.3)
    return os.getpid()


class PoolTests(unittest.TestCase):
    def test_sync_calls_run_in_worker_and_continue_after_error(self):
        with create_pool({"square": square, "pid": worker_pid, "fail": fail}, workers=2) as pool:
            calls = [pool.call.square(n) for n in range(8)]
            self.assertEqual([call.result(timeout=10) for call in calls], [n * n for n in range(8)])
            self.assertNotEqual(pool.call.pid(None).result(timeout=10), os.getpid())
            with self.assertRaisesRegex(ValueError, "task failed"):
                pool.call.fail(None).result(timeout=10)
            self.assertEqual(pool.call.square(5).result(timeout=10), 25)
        with self.assertRaises(RuntimeError):
            pool.call.square(2)

    def test_both_workers_execute_calls(self):
        with create_pool({"pid": slow_pid}, workers=2) as pool:
            calls = [pool.call.pid(None) for _ in range(4)]
            self.assertEqual(len({call.result(timeout=10) for call in calls}), 2)

    def test_cancel_queued_call(self):
        with create_pool({"slow": sleep_then}, workers=1) as pool:
            calls = [pool.call.slow(n) for n in range(12)]
            self.assertTrue(calls[-1].cancel())
            with self.assertRaises(CancelledError):
                calls[-1].result(timeout=10)
            self.assertTrue(calls[-1].cancelled())
            self.assertEqual(calls[0].result(timeout=10), 0)

    def test_worker_crash_rejects_calls_and_cleans_shared_memory(self):
        names = []
        original = shared_memory.SharedMemory

        def track(*args, **kwargs):
            block = original(*args, **kwargs)
            if kwargs.get("create"):
                names.append(block.name)
            return block

        with mock.patch("knitting.shared_memory.SharedMemory", side_effect=track):
            with create_pool({"crash": crash, "slow": sleep_then}, workers=1) as pool:
                failed = pool.call.crash(None)
                pending = pool.call.slow(1)
                for call in (failed, pending):
                    with self.assertRaises(BrokenProcessPool):
                        call.result(timeout=10)
            self.assertGreaterEqual(len(names), 1)
            for name in names:
                with self.assertRaises(FileNotFoundError):
                    original(name=name)

    def test_async_calls_and_cancelled_wait(self):
        async def run():
            with create_pool({"square": square, "slow": sleep_then, "slow_fail": slow_fail}, workers=2) as pool:
                calls = [pool.call.square(n) for n in range(4)]
                self.assertEqual(await asyncio.gather(*calls), [0, 1, 4, 9])
                slow = pool.call.slow(42)
                with self.assertRaises(asyncio.TimeoutError):
                    await asyncio.wait_for(slow, timeout=0.01)
                self.assertEqual(await slow, 42)
                failure = pool.call.slow_fail(None)
                with self.assertRaises(asyncio.TimeoutError):
                    await asyncio.wait_for(failure, timeout=0.01)
                with self.assertRaisesRegex(ValueError, "late failure"):
                    await failure
        asyncio.run(run())

    def test_oversized_results_and_bad_inputs(self):
        with create_pool({"data": large_result, "square": square}, workers=1, max_result_bytes=100) as pool:
            with self.assertRaisesRegex(ValueError, "max_result_bytes"):
                pool.call.data(200).result(timeout=10)
            with self.assertRaises(Exception):
                pool.call.square(lambda: None)
            self.assertEqual(pool.call.square(3).result(timeout=10), 9)
            with self.assertRaises(AttributeError):
                pool.call.unknown(1)

    def test_inline_staged_and_large_frame_payloads(self):
        # Inputs above the inline threshold use a per-call shared frame;
        # results above the response slot threshold use the worker's staging
        # buffer. Mix calls so early buffer reuse would corrupt a result.
        with create_pool({"echo": echo, "data": large_result}, workers=2) as pool:
            inputs = [bytes([i]) * (5000 + i) for i in range(24)]
            calls = [pool.call.echo(value) for value in inputs]
            calls += [pool.call.data(6000 + i) for i in range(24)]
            expected = inputs + [b"x" * (6000 + i) for i in range(24)]
            self.assertEqual([call.result(timeout=10) for call in calls], expected)

        # A result limit larger than the bounded staging block uses the frame
        # path, without allocating that much staging memory for every worker.
        with create_pool({"data": large_result}, workers=1, max_result_bytes=2 * 1024 * 1024) as pool:
            self.assertEqual(pool.call.data(1100000).result(timeout=10), b"x" * 1100000)

    def test_near_result_limit_and_long_name(self):
        value = b"x" * 10000
        encoded_size = len(pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL))
        long_name = "task" + "x" * 5000
        with create_pool({long_name: echo}, workers=1, max_result_bytes=encoded_size) as pool:
            self.assertEqual(pool.submit(long_name, value).result(timeout=10), value)
            self.assertEqual(pool.submit(long_name, 123).result(timeout=10), 123)
        with create_pool({"data": large_result}, workers=1, max_result_bytes=encoded_size) as pool:
            self.assertEqual(pool.call.data(len(value)).result(timeout=10), value)
        with create_pool({"data": large_result}, workers=1, max_result_bytes=encoded_size - 1) as pool:
            with self.assertRaisesRegex(ValueError, "max_result_bytes"):
                pool.call.data(len(value)).result(timeout=10)

    def test_invalid_configuration(self):
        with self.assertRaises(ValueError):
            create_pool({})
        with self.assertRaises(ValueError):
            create_pool({"x": square}, workers=0)
        with self.assertRaises(ValueError):
            create_pool({"x": square}, max_result_bytes=0)
        with self.assertRaises(TypeError):
            create_pool({"x": 1})


if __name__ == "__main__":
    unittest.main()
