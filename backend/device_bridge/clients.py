"""The relay's own Redis clients.

The shared client gives up on a command after three seconds, which is shorter
than a review waits for the desktop to answer.
"""

from __future__ import annotations

from functools import lru_cache

from redis import Redis
from redis.asyncio import Redis as AsyncRedis

from db.session import get_redis_url
from device_bridge.relay import CALL_TIMEOUT_SECONDS


@lru_cache
def get_device_redis() -> AsyncRedis:
    """For the API, which holds the sockets."""
    return AsyncRedis.from_url(
        get_redis_url(),
        decode_responses=True,
        health_check_interval=30,
        socket_connect_timeout=3,
        socket_timeout=10,
    )


@lru_cache
def get_worker_redis() -> Redis:
    """For the review worker, which blocks while the desktop answers."""
    return Redis.from_url(
        get_redis_url(),
        decode_responses=True,
        health_check_interval=30,
        socket_connect_timeout=3,
        socket_timeout=CALL_TIMEOUT_SECONDS + 5,
    )


async def close_device_redis() -> None:
    if get_device_redis.cache_info().currsize == 0:
        return
    await get_device_redis().aclose()
    get_device_redis.cache_clear()
