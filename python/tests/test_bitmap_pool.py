import concurrent.futures
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bitmap_pool
from knitting import create_pool


def square(value):
    return value * value


class BitmapPoolIntegrationTests(unittest.TestCase):
    def test_many_concurrent_submissions_wrap_bitmap_lanes(self):
        with create_pool({"square": square}, workers=3) as pool:
            self.assertIsInstance(pool._executor, bitmap_pool.BitmapExecutor)
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as submitters:
                calls = list(submitters.map(pool.call.square, range(150)))
            self.assertEqual([c.result(timeout=20) for c in calls], [i * i for i in range(150)])
            # More than 32 messages per lane causes bitmap slots to be reused.
            self.assertTrue(all(host == worker for host, worker, _ in
                                (lane.snapshot() for lane in pool._executor._requests)))
            self.assertTrue(any(max(lane._generation) > 1 for lane in pool._executor._requests))

    def test_shutdown_without_wait_finishes_accepted_calls(self):
        pool = create_pool({"square": square}, workers=2)
        calls = [pool.call.square(i) for i in range(40)]
        pool.shutdown(wait=False)
        self.assertEqual([call.result(timeout=20) for call in calls], [i * i for i in range(40)])
        pool.shutdown(wait=True)
        with self.assertRaises(RuntimeError):
            pool.call.square(1)

    def test_dispatch_failure_rejects_dequeued_future(self):
        class FailingFuture(concurrent.futures.Future):
            def set_running_or_notify_cancel(self):
                raise RuntimeError("injected dispatch failure")

        with mock.patch.object(bitmap_pool, "Future", FailingFuture):
            with create_pool({"square": square}, workers=1) as pool:
                call = pool.call.square(5)
                with self.assertRaises(BrokenProcessPool):
                    call.result(timeout=10)


if __name__ == "__main__":
    unittest.main()
