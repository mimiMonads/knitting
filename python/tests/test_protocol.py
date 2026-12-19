import pickle
from multiprocessing import shared_memory
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import knitting


def increment(value):
    return value + 1


class FrameTests(unittest.TestCase):
    def test_rejects_stale_wrong_role_and_incomplete_frames(self):
        buf = bytearray(knitting._HEADER.size + 10)
        call_id = b"a" * 16
        knitting._write_frame(buf, knitting._REQUEST, knitting._READY, call_id, b"hello")
        self.assertEqual(knitting._read_frame(buf, knitting._REQUEST, knitting._READY, call_id, 10), b"hello")
        for role, state, identity in (
            (knitting._RESPONSE, knitting._READY, call_id),
            (knitting._REQUEST, knitting._CLAIMED, call_id),
            (knitting._REQUEST, knitting._READY, b"b" * 16),
        ):
            with self.subTest(role=role, state=state, identity=identity):
                with self.assertRaises(knitting.ProtocolError):
                    knitting._read_frame(buf, role, state, identity, 10)

    def test_rejects_invalid_header_and_out_of_bounds_length(self):
        call_id = b"a" * 16
        with self.assertRaises(knitting.ProtocolError):
            knitting._read_frame(bytearray(2), knitting._REQUEST, knitting._READY, call_id, 10)
        for magic, version, length, capacity in (
            (b"BAD!", knitting._VERSION, 0, 10),
            (knitting._MAGIC, 99, 0, 10),
            (knitting._MAGIC, knitting._VERSION, 11, 10),
            (knitting._MAGIC, knitting._VERSION, 8, 5),
        ):
            with self.subTest(magic=magic, version=version, length=length, capacity=capacity):
                buf = bytearray(knitting._HEADER.size + 10)
                knitting._HEADER.pack_into(buf, 0, magic, version, knitting._REQUEST, knitting._READY, call_id, length)
                with self.assertRaises(knitting.ProtocolError):
                    knitting._read_frame(buf, knitting._REQUEST, knitting._READY, call_id, capacity)

    def test_worker_claims_request_and_publishes_matching_result(self):
        call_id = b"a" * 16
        encoded = pickle.dumps(41)
        request = shared_memory.SharedMemory(create=True, size=knitting._HEADER.size + len(encoded))
        response = shared_memory.SharedMemory(create=True, size=knitting._HEADER.size + 100)
        try:
            knitting._initialize_worker({"increment": increment})
            knitting._write_frame(request.buf, knitting._REQUEST, knitting._READY, call_id, encoded)
            knitting._write_frame(response.buf, knitting._RESPONSE, knitting._RESERVED, call_id, b"")
            size = knitting._execute("increment", request.name, len(encoded), response.name, 100, call_id)
            self.assertEqual(knitting._read_frame(request.buf, knitting._REQUEST, knitting._CLAIMED, call_id, len(encoded)), encoded)
            data = knitting._read_frame(response.buf, knitting._RESPONSE, knitting._COMPLETE, call_id, 100)
            self.assertEqual(size, len(data))
            self.assertEqual(pickle.loads(data), 42)
        finally:
            request.close()
            request.unlink()
            response.close()
            response.unlink()

    def test_worker_rejects_crosswired_response(self):
        call_id = b"a" * 16
        encoded = pickle.dumps(41)
        request = shared_memory.SharedMemory(create=True, size=knitting._HEADER.size + len(encoded))
        response = shared_memory.SharedMemory(create=True, size=knitting._HEADER.size + 100)
        try:
            task = mock.Mock(side_effect=increment)
            knitting._initialize_worker({"increment": task})
            knitting._write_frame(request.buf, knitting._REQUEST, knitting._READY, call_id, encoded)
            knitting._write_frame(response.buf, knitting._RESPONSE, knitting._RESERVED, b"b" * 16, b"")
            with self.assertRaises(knitting.ProtocolError):
                knitting._execute("increment", request.name, len(encoded), response.name, 100, call_id)
            task.assert_not_called()
        finally:
            request.close()
            request.unlink()
            response.close()
            response.unlink()


if __name__ == "__main__":
    unittest.main()
