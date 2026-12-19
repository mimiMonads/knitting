"""Run with: python3 python/example.py"""

import asyncio
import os

from knitting import create_pool


def square(value):
    return {"input": value, "square": value * value, "worker_pid": os.getpid()}


def greet(name):
    return f"Hello, {name}!"


async def main():
    with create_pool({"square": square, "greet": greet}, workers=2) as pool:
        # Submitting starts work immediately; gather waits for all the calls.
        squares = [pool.call.square(value) for value in range(6)]
        results = await asyncio.gather(*squares, pool.call.greet("knitting"))
        for result in results:
            print(result)


if __name__ == "__main__":
    asyncio.run(main())
