import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from knitting import create_pool
from slot_queue import SlotQueue


def identity(value):
    return value


class IdlePolicyTests(unittest.TestCase):
    def test_one_worker_defaults_and_explicit_options(self):
        with create_pool({"identity": identity}, workers=1) as pool:
            self.assertEqual(pool._executor.spin_microseconds, 50)
            self.assertEqual(pool._executor.park_ms, 1)
            self.assertEqual(pool.call.identity(7).result(timeout=10), 7)
        with create_pool({"identity": identity}, workers=2) as pool:
            self.assertEqual(pool._executor.spin_microseconds, 0)
        with create_pool({"identity": identity}, workers=1, spin_microseconds=100,
                         park_ms=None) as pool:
            self.assertEqual(pool._executor.spin_microseconds, 100)
            self.assertIsNone(pool._executor.park_ms)
            self.assertEqual(pool.call.identity(9).result(timeout=10), 9)

    def test_invalid_wait_configuration(self):
        for setting in ("spin_microseconds", "park_ms"):
            for value in (-1, float("nan"), float("inf"), True, "50"):
                with self.subTest(setting=setting, value=value):
                    with self.assertRaisesRegex(ValueError, setting):
                        create_pool({"identity": identity}, workers=1, **{setting: value})

    def test_spin_polls_then_parks_and_zero_parks_immediately(self):
        queue = SlotQueue(slots=1, max_payload=8)
        with (mock.patch("slot_queue.time.perf_counter_ns", side_effect=[0, 1000, 50000]) as clock,
              mock.patch.object(queue._condition, "wait", side_effect=RuntimeError("park")) as wait):
            with self.assertRaisesRegex(RuntimeError, "park"):
                queue.claim(spin_microseconds=50)
        self.assertEqual(clock.call_count, 3)
        wait.assert_called_once_with(None)

        with (mock.patch("slot_queue.time.perf_counter_ns", return_value=0) as clock,
              mock.patch.object(queue._condition, "wait", side_effect=RuntimeError("park")) as wait):
            with self.assertRaisesRegex(RuntimeError, "park"):
                queue.claim(spin_microseconds=0)
        self.assertEqual(clock.call_count, 1)
        wait.assert_called_once_with(None)

    def test_timed_wake_restarts_spin(self):
        queue = SlotQueue(slots=1, max_payload=8)
        times = [0, 1000, 50000, 55000, 60000, 105000]
        with (mock.patch("slot_queue.time.perf_counter_ns", side_effect=times) as clock,
              mock.patch.object(queue._condition, "wait", side_effect=[False, RuntimeError("park")]) as wait):
            with self.assertRaisesRegex(RuntimeError, "park"):
                queue.claim(spin_microseconds=50, park_ms=1)
        self.assertEqual(clock.call_count, len(times))
        self.assertEqual(wait.call_count, 2)
        wait.assert_called_with(0.001)

    def test_publication_at_park_boundary_is_not_lost(self):
        queue = SlotQueue(slots=1, max_payload=8)
        waiting = threading.Event()
        original_wait = queue._condition.wait
        results = []

        def announce_then_wait(timeout=None):
            # claim() holds the condition lock until wait() atomically releases
            # it; a producer awakened here cannot slip between check and park.
            waiting.set()
            return original_wait(timeout)

        def consume():
            with queue.claim(timeout=3, spin_microseconds=50, park_ms=None) as claim:
                results.append(claim.data)

        with mock.patch.object(queue._condition, "wait", side_effect=announce_then_wait):
            thread = threading.Thread(target=consume)
            thread.start()
            try:
                self.assertTrue(waiting.wait(3))
                queue.put(b"ready")
                thread.join(3)
                self.assertFalse(thread.is_alive())
                self.assertEqual(results, [b"ready"])
            finally:
                queue.close()
                thread.join(3)

    def test_claim_timeout_applies_during_spin_and_timed_parks(self):
        queue = SlotQueue(slots=1, max_payload=8)
        with self.assertRaises(TimeoutError):
            queue.claim(timeout=0.002, spin_microseconds=100_000, park_ms=1)
        with self.assertRaises(TimeoutError):
            queue.claim(timeout=0.005, spin_microseconds=50, park_ms=1)


if __name__ == "__main__":
    unittest.main()
