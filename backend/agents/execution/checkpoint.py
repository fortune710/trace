"""Saved progress for local reviews, without any file text.

LangGraph records everything an agent read so that it can carry on later. For a
folder on the user's computer that record would put their files on the server.
So the agent's saved state never holds them: it holds a fingerprint of each file
or search result, and the text is put back just before each model call, from
memory or by asking the desktop again.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from typing import Any
from uuid import UUID

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
from langgraph.checkpoint.serde.types import ERROR
from sqlalchemy.engine import Engine

from agents.execution.tools import read_file_result
from device_bridge.relay import DeviceSnapshotMissing
from external_repositories.service import ReviewSourceFileError

# Tools whose results contain the user's own text.
_CONTENT_TOOLS = frozenset({"read_file", "search_code"})
_WITHHELD = "trace_withheld"


def thread_id(review_id: UUID | None, review_agent_id: UUID | None) -> str:
    return f"{review_id}:{review_agent_id}"


def progress_serializer() -> JsonPlusSerializer:
    """Only LangGraph's safe types and the findings may be loaded back."""
    return JsonPlusSerializer(
        allowed_msgpack_modules=[
            ("agents.execution.agent", "ReviewFindingBatch"),
            ("agents.execution.agent", "ReviewFindingOutput"),
        ]
    )


class WithoutErrorText:
    """Save which error stopped a step, never its message.

    A provider's error can quote the request it refused, files included.
    """

    def put_writes(
        self,
        config: RunnableConfig,
        writes: Sequence[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        super().put_writes(  # type: ignore[misc]
            config,
            [
                (channel, type(value).__name__ if channel == ERROR else value)
                for channel, value in writes
            ],
            task_id,
            task_path,
        )


@contextmanager
def open_saver(engine: Engine) -> Iterator[BaseCheckpointSaver]:
    """A saver on its own connection; the tables live in the private schema."""
    # Imported here: psycopg needs the system's libpq, which only a process that
    # talks to PostgreSQL has to have.
    from langgraph.checkpoint.postgres import PostgresSaver
    from psycopg import Connection
    from psycopg.rows import dict_row

    class ProgressSaver(WithoutErrorText, PostgresSaver):
        pass

    url = engine.url.set(drivername="postgresql").render_as_string(hide_password=False)
    with Connection.connect(
        url,
        autocommit=True,
        prepare_threshold=0,
        row_factory=dict_row,
        options="-c search_path=private",
    ) as connection:
        yield ProgressSaver(connection, serde=progress_serializer())


def _fingerprint(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


class LocalContentMiddleware(AgentMiddleware):
    """Keep file and search text out of the state an agent saves."""

    def __init__(self) -> None:
        super().__init__()
        # The text this process has already seen, by the fingerprint saved.
        self._texts: dict[str, str] = {}

    def wrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        result = handler(request)
        name = request.tool_call["name"]
        if (
            name not in _CONTENT_TOOLS
            or not isinstance(result, ToolMessage)
            or result.status == "error"
        ):
            return result
        text = str(result.content)
        data = json.loads(text)
        withheld = {"text": _fingerprint(text)}
        if name == "read_file":
            withheld["source"] = _fingerprint(data["content"])
            withheld["source_ref"] = data["source_ref"]
        else:
            withheld["source"] = _fingerprint(_canonical(data))
        self._texts[withheld["text"]] = text
        return result.model_copy(update={"content": json.dumps({_WITHHELD: withheld})})

    def wrap_model_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        calls: dict[str, Any] = {}
        messages: list[BaseMessage] = []
        for message in request.messages:
            if isinstance(message, AIMessage):
                calls.update({str(call["id"]): call for call in message.tool_calls})
            messages.append(self._restored(message, calls, request.runtime.context))
        return handler(request.override(messages=messages))

    def _restored(
        self, message: BaseMessage, calls: dict[str, Any], context: Any
    ) -> BaseMessage:
        if (
            not isinstance(message, ToolMessage)
            or message.name not in _CONTENT_TOOLS
            or message.status == "error"
        ):
            return message
        withheld = json.loads(str(message.content))[_WITHHELD]
        text = self._texts.get(withheld["text"])
        if text is None:
            text = self._read_again(calls[message.tool_call_id], withheld, context)
            self._texts[withheld["text"]] = text
        return message.model_copy(update={"content": text})

    @staticmethod
    def _read_again(
        call: dict[str, Any], withheld: dict[str, str], context: Any
    ) -> str:
        """Fetch what an earlier process read, and check it has not changed."""
        arguments = call["args"]
        try:
            if call["name"] == "read_file":
                path = arguments["path"]
                content = context.source_reader().read_file(
                    path=path, log_context=context.github_log_context()
                )
                source = _fingerprint(content)
                result = read_file_result(path, content, withheld["source_ref"])
            else:
                result = context.device_reader().search(
                    query=arguments["query"].strip(),
                    path_prefix=arguments.get("path_prefix"),
                )
                source = _fingerprint(_canonical(result))
        except ReviewSourceFileError:
            raise DeviceSnapshotMissing("source_changed") from None
        if source != withheld["source"]:
            raise DeviceSnapshotMissing("source_changed")
        return json.dumps(result, ensure_ascii=False)
