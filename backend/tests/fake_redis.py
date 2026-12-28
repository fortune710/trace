"""The few Redis commands the device relay uses, held in memory.

One store serves both the worker's blocking client and the API's async client.
Time only moves when a test calls ``advance``, so expiry can be tested.
Real Redis behaviour is covered by the integration tests.
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any


class FakeRedisStore:
    def __init__(self) -> None:
        self._values: dict[str, Any] = {}
        self._expires: dict[str, float] = {}
        self._offset = 0.0
        self.changed = threading.Condition(threading.RLock())

    def now(self) -> float:
        return time.monotonic() + self._offset

    def advance(self, seconds: float) -> None:
        with self.changed:
            self._offset += seconds

    def _live(self, key: str) -> Any:
        if key in self._expires and self._expires[key] <= self.now():
            self._values.pop(key, None)
            self._expires.pop(key, None)
        return self._values.get(key)

    def get(self, key: str) -> Any:
        with self.changed:
            return self._live(key)

    def set(
        self, key: str, value: str, ex: int | None = None, nx: bool = False
    ) -> bool | None:
        with self.changed:
            if nx and self._live(key) is not None:
                return None
            self._values[key] = value
            self._expires.pop(key, None)
            if ex is not None:
                self._expires[key] = self.now() + ex
            return True

    def exists(self, key: str) -> int:
        return int(self.get(key) is not None)

    def expire(self, key: str, seconds: int) -> bool:
        with self.changed:
            if self._live(key) is None:
                return False
            self._expires[key] = self.now() + seconds
            return True

    def delete(self, *keys: str) -> int:
        with self.changed:
            found = 0
            for key in keys:
                found += self._live(key) is not None
                self._values.pop(key, None)
                self._expires.pop(key, None)
            return found

    def rpush(self, key: str, value: str) -> int:
        with self.changed:
            items = self._live(key)
            if items is None:
                items = self._values[key] = []
            items.append(value)
            self.changed.notify_all()
            return len(items)

    def lpop(self, key: str) -> str | None:
        with self.changed:
            items = self._live(key)
            if not items:
                return None
            value = items.pop(0)
            if not items:
                self.delete(key)
            return value

    def keys(self) -> list[str]:
        with self.changed:
            return [key for key in list(self._values) if self._live(key) is not None]

    def dump(self) -> str:
        """Everything currently held, for checking what was written."""
        with self.changed:
            return repr({key: self._live(key) for key in self.keys()})


class FakeRedis:
    def __init__(self, store: FakeRedisStore) -> None:
        self._store = store

    def __getattr__(self, name: str) -> Any:
        return getattr(self._store, name)

    def blpop(self, keys: list[str], timeout: float = 0) -> tuple[str, str] | None:
        deadline = time.monotonic() + timeout
        with self._store.changed:
            while True:
                for key in keys:
                    value = self._store.lpop(key)
                    if value is not None:
                        return key, value
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                self._store.changed.wait(remaining)


class FakeAsyncRedis:
    def __init__(self, store: FakeRedisStore) -> None:
        self._store = store

    def __getattr__(self, name: str) -> Any:
        method = getattr(self._store, name)

        async def call(*args: Any, **kwargs: Any) -> Any:
            return method(*args, **kwargs)

        return call

    async def blpop(
        self, keys: list[str], timeout: float = 0
    ) -> tuple[str, str] | None:
        deadline = time.monotonic() + timeout
        while True:
            for key in keys:
                value = self._store.lpop(key)
                if value is not None:
                    return key, value
            if time.monotonic() >= deadline:
                return None
            await asyncio.sleep(0.005)
