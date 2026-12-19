"""A process-shared, bounded slot queue with Knitting's XOR ownership rule.

The producer publishes a slot by toggling its host bit after writing the
payload. The consumer acknowledges it by toggling the matching worker bit.
Equal bits mean free; unequal bits mean published. A process-shared condition
provides the memory ordering and wakeups that TypeScript obtains from Atomics.
"""

from __future__ import annotations

import ctypes
import math
import multiprocessing
import time


class QueueClosed(RuntimeError):
    """The queue was closed and can no longer accept or deliver messages."""


def validate_duration(value: float, name: str) -> None:
    """Validate a finite, non-negative duration with a representable ns value."""
    try:
        valid = (not isinstance(value, bool) and isinstance(value, (int, float))
                 and math.isfinite(value) and 0 <= value <= 1_000_000_000)
    except OverflowError:
        valid = False
    if not valid:
        raise ValueError(f"{name} must be a finite non-negative number no greater than 1000000000")


class SlotClaim:
    """A copied message whose shared slot is retained until acknowledged."""

    def __init__(self, queue, slot: int, generation: int, data: bytes):
        self._queue = queue
        self.slot = slot
        self.data = data
        self._generation = generation
        self._acknowledged = False

    def ack(self) -> None:
        if self._acknowledged:
            raise RuntimeError("slot has already been acknowledged")
        self._queue._ack(self.slot, self._generation)
        self._acknowledged = True

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.ack()


class SlotQueue:
    """Bounded reusable payload slots shared with spawned processes.

    Publication/acknowledgement follow Knitting's paired bitmap protocol.
    Claims can complete out of order. This is not a FIFO queue. The Python
    process-shared lock serializes updates instead of using atomic operations.
    A consumer must acknowledge each claim, even when processing fails.
    """

    def __init__(self, slots: int = 32, max_payload: int = 1024 * 1024, *, ctx=None):
        if isinstance(slots, bool) or not isinstance(slots, int) or not 1 <= slots <= 64:
            raise ValueError("slots must be an integer between 1 and 64")
        if isinstance(max_payload, bool) or not isinstance(max_payload, int) or max_payload < 1:
            raise ValueError("max_payload must be a positive integer")
        ctx = ctx or multiprocessing.get_context("spawn")
        self.slots = slots
        self.max_payload = max_payload
        self._mask = (1 << slots) - 1
        self._data = ctx.RawArray(ctypes.c_ubyte, slots * max_payload)
        self._lengths = ctx.RawArray(ctypes.c_size_t, slots)
        self._generation = ctx.RawArray(ctypes.c_ulonglong, slots)
        self._host_bits = ctx.RawValue(ctypes.c_ulonglong, 0)
        self._worker_bits = ctx.RawValue(ctypes.c_ulonglong, 0)
        # Python permits more than one consumer. A separate claim mask prevents
        # them selecting the same published slot while processing occurs.
        self._claimed = ctx.RawValue(ctypes.c_ulonglong, 0)
        self._put_cursor = ctx.RawValue(ctypes.c_uint, 0)
        self._get_cursor = ctx.RawValue(ctypes.c_uint, 0)
        self._closed = ctx.RawValue(ctypes.c_bool, False)
        self._condition = ctx.Condition(ctx.Lock())

    @staticmethod
    def _deadline(timeout):
        if timeout is None:
            return None
        if timeout < 0:
            raise ValueError("timeout must be non-negative")
        return time.monotonic() + timeout

    def _wait(self, deadline, max_wait=None):
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("timed out waiting for a queue slot")
            max_wait = remaining if max_wait is None else min(remaining, max_wait)
        self._condition.wait(max_wait)

    def _select(self, mask: int, start: int) -> int:
        for offset in range(self.slots):
            slot = (start + offset) % self.slots
            if mask & (1 << slot):
                return slot
        raise AssertionError("cannot select a slot from an empty mask")

    def put(self, data: bytes, timeout: float | None = None) -> int:
        """Publish bytes and return the slot index; wait while all are busy."""
        if not isinstance(data, bytes):
            raise TypeError("slot payload must be bytes")
        if len(data) > self.max_payload:
            raise ValueError("payload exceeds max_payload")
        deadline = self._deadline(timeout)
        with self._condition:
            while True:
                if self._closed.value:
                    raise QueueClosed("queue is closed")
                free = ~(self._host_bits.value ^ self._worker_bits.value) & self._mask
                if free:
                    break
                self._wait(deadline)
            slot = self._select(free, self._put_cursor.value)
            if self._generation[slot] == (1 << 64) - 1:
                raise OverflowError("slot generation exhausted")
            start = slot * self.max_payload
            self._data[start:start + len(data)] = data
            self._lengths[slot] = len(data)
            self._generation[slot] += 1
            # Publication is last: the consumer cannot see a partial payload.
            self._host_bits.value ^= 1 << slot
            self._put_cursor.value = (slot + 1) % self.slots
            self._condition.notify_all()
            return slot

    def claim(self, timeout: float | None = None, *, spin_microseconds: float = 0,
              park_ms: float | None = None) -> SlotClaim:
        """Claim a slot, optionally polling briefly before parking.

        Spin checks take and release the same process-shared lock as writers;
        the final predicate check and condition wait are atomic with respect to
        publication, so a notification cannot be lost at the transition.
        """
        validate_duration(spin_microseconds, "spin_microseconds")
        if park_ms is not None:
            validate_duration(park_ms, "park_ms")
        deadline = self._deadline(timeout)
        spin_ns = int(spin_microseconds * 1000)
        spin_until = time.perf_counter_ns() + spin_ns
        park_seconds = None if park_ms is None else park_ms / 1000
        while True:
            parked = False
            with self._condition:
                ready = (self._host_bits.value ^ self._worker_bits.value) & ~self._claimed.value & self._mask
                if ready:
                    slot = self._select(ready, self._get_cursor.value)
                    bit = 1 << slot
                    start = slot * self.max_payload
                    data = bytes(self._data[start:start + self._lengths[slot]])
                    self._claimed.value |= bit
                    self._get_cursor.value = (slot + 1) % self.slots
                    return SlotClaim(self, slot, self._generation[slot], data)
                if self._closed.value:
                    raise QueueClosed("queue is closed and empty")
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError("timed out waiting for a queue slot")
                if not spin_microseconds or time.perf_counter_ns() >= spin_until:
                    self._wait(deadline, park_seconds)
                    parked = True
            # During spinning, release the lock before the next bitmap check so
            # producers can publish. After a wait, the predicate is rechecked.
            if parked:
                spin_until = time.perf_counter_ns() + spin_ns

    def _ack(self, slot: int, generation: int) -> None:
        with self._condition:
            bit = 1 << slot
            if (not self._claimed.value & bit or self._generation[slot] != generation
                    or not (self._host_bits.value ^ self._worker_bits.value) & bit):
                raise RuntimeError("stale or invalid slot acknowledgement")
            self._claimed.value &= ~bit
            # Worker publication marks the slot free again.
            self._worker_bits.value ^= bit
            self._condition.notify_all()

    def close(self) -> None:
        """Reject new puts and wake waiters; published messages can be drained."""
        with self._condition:
            self._closed.value = True
            self._condition.notify_all()

    def snapshot(self) -> tuple[int, int, int]:
        """Return synchronized host, worker, and outstanding-claim bitmaps."""
        with self._condition:
            return self._host_bits.value, self._worker_bits.value, self._claimed.value
