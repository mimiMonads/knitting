import multiprocessing
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from slot_queue import QueueClosed, SlotQueue


def _round_trip(queue, received, release):
    with queue.claim(timeout=10) as item:
        received.send((item.slot, item.data, queue.snapshot()))
        if not release.wait(10):
            raise RuntimeError("parent did not release claim")


def _consume_many(queue, results, count):
    for _ in range(count):
        with queue.claim(timeout=10) as item:
            results.put(item.data)


def _blocked_claim(queue, results):
    try:
        queue.claim()
    except QueueClosed:
        results.put("closed")


def _blocked_put(queue, results):
    try:
        queue.put(b"more")
    except QueueClosed:
        results.put("closed")


class SlotQueueTests(unittest.TestCase):
    def setUp(self):
        self.ctx = multiprocessing.get_context("spawn")

    def test_cross_process_claim_holds_slot_until_ack(self):
        queue = SlotQueue(slots=1, max_payload=32, ctx=self.ctx)
        queue.put(b"first")
        host, worker, claims = queue.snapshot()
        self.assertEqual((host ^ worker, claims), (1, 0))
        received, sender = self.ctx.Pipe(duplex=False)
        release = self.ctx.Event()
        process = self.ctx.Process(target=_round_trip, args=(queue, sender, release))
        process.start()
        try:
            self.assertTrue(received.poll(10))
            slot, data, (host, worker, claims) = received.recv()
            self.assertEqual((slot, data, host ^ worker, claims), (0, b"first", 1, 1))
            with self.assertRaises(TimeoutError):
                queue.put(b"second", timeout=0.05)
            release.set()
            process.join(10)
            self.assertEqual(process.exitcode, 0)
            host, worker, claims = queue.snapshot()
            self.assertEqual((host ^ worker, claims), (0, 0))
            queue.put(b"second", timeout=1)
            with queue.claim(timeout=1) as item:
                self.assertEqual(item.data, b"second")
        finally:
            release.set()
            process.join(10)
            if process.is_alive():
                process.terminate()
                process.join()
            received.close()
            sender.close()
            queue.close()

    def test_reuses_slots_across_many_bitmap_toggles(self):
        queue = SlotQueue(slots=3, max_payload=16, ctx=self.ctx)
        used = set()
        for i in range(100):
            value = str(i).encode()
            used.add(queue.put(value, timeout=0))
            with queue.claim(timeout=0) as item:
                self.assertEqual(item.data, value)
        self.assertEqual(used, {0, 1, 2})
        host, worker, claimed = queue.snapshot()
        self.assertEqual((host ^ worker, claimed), (0, 0))

    def test_concurrent_consumers_do_not_duplicate_or_drop(self):
        queue = SlotQueue(slots=4, max_payload=16, ctx=self.ctx)
        results = self.ctx.Queue()
        processes = [self.ctx.Process(target=_consume_many, args=(queue, results, 20)) for _ in range(2)]
        for process in processes:
            process.start()
        try:
            for i in range(40):
                queue.put(str(i).encode(), timeout=10)
            values = [int(results.get(timeout=10)) for _ in range(40)]
            self.assertEqual(sorted(values), list(range(40)))
            for process in processes:
                process.join(10)
                self.assertEqual(process.exitcode, 0)
        finally:
            queue.close()
            for process in processes:
                process.join(2)
                if process.is_alive():
                    process.terminate()
                    process.join()
            results.close()

    def test_close_wakes_blocked_consumer_and_drains_publications(self):
        queue = SlotQueue(slots=1, max_payload=8, ctx=self.ctx)
        results = self.ctx.Queue()
        process = self.ctx.Process(target=_blocked_claim, args=(queue, results))
        process.start()
        try:
            queue.close()
            self.assertEqual(results.get(timeout=10), "closed")
            process.join(10)
            self.assertEqual(process.exitcode, 0)
            with self.assertRaises(QueueClosed):
                queue.put(b"x")
        finally:
            process.join(2)
            if process.is_alive():
                process.terminate()
                process.join()
            results.close()
        queue = SlotQueue(slots=1, max_payload=8, ctx=self.ctx)
        queue.put(b"queued")
        queue.close()
        with queue.claim(timeout=0) as item:
            self.assertEqual(item.data, b"queued")
        with self.assertRaises(QueueClosed):
            queue.claim(timeout=0)

    def test_close_wakes_blocked_producer(self):
        queue = SlotQueue(slots=1, max_payload=8, ctx=self.ctx)
        queue.put(b"full")
        results = self.ctx.Queue()
        process = self.ctx.Process(target=_blocked_put, args=(queue, results))
        process.start()
        try:
            queue.close()
            self.assertEqual(results.get(timeout=10), "closed")
            process.join(10)
            self.assertEqual(process.exitcode, 0)
            with queue.claim(timeout=0) as item:
                self.assertEqual(item.data, b"full")
        finally:
            process.join(2)
            if process.is_alive():
                process.terminate()
                process.join()
            results.close()

    def test_failed_consumer_can_ack_and_invalid_operations_are_rejected(self):
        queue = SlotQueue(slots=1, max_payload=8, ctx=self.ctx)
        with self.assertRaises(ValueError):
            queue.put(b"too long!")
        with self.assertRaises(TypeError):
            queue.put("not bytes")
        queue.put(b"one")
        claim = queue.claim()
        with self.assertRaisesRegex(RuntimeError, "failure"):
            with claim:
                raise RuntimeError("failure")
        with self.assertRaises(RuntimeError):
            claim.ack()
        queue.put(b"two", timeout=0)
        next_claim = queue.claim()
        with self.assertRaises(RuntimeError):
            queue._ack(claim.slot, claim._generation)
        self.assertEqual(next_claim.data, b"two")
        next_claim.ack()


if __name__ == "__main__":
    unittest.main()
