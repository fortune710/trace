"""What a local review sends to tracing, checked on the wire.

A real agent runs inside the tracing context the review uses, and every request
the tracing client makes is caught before it leaves the process.
"""

from __future__ import annotations

from typing import Any

import pytest
import requests
from langchain.agents import create_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langsmith import utils as langsmith_utils
from langsmith.run_helpers import tracing_context

from agents.execution.executor import ReviewExecutionService
from reviews.config import AgentExecutionSettings

FILE_TEXT = "FILE_TEXT_FROM_THE_USERS_COMPUTER"


@tool
def read_file(path: str) -> str:
    """Read a file."""
    return FILE_TEXT


class ReadsOneFileThenFails(BaseChatModel):
    @property
    def _llm_type(self) -> str:
        return "fake"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        if messages[-1].type == "tool":
            # Providers can quote the refused request in their error.
            raise RuntimeError(f"refused request: {messages[-1].content}")
        call = {"name": "read_file", "args": {"path": "a.py"}, "id": "call-1"}
        message = AIMessage(content="", tool_calls=[call])
        return ChatResult(generations=[ChatGeneration(message=message)])


def _sent_to_tracing(monkeypatch, *, source_kind: str) -> bytes:
    monkeypatch.setenv("REVIEW_RABBITMQ_URL", "amqp://guest:guest@localhost/")
    monkeypatch.setenv("LANGSMITH_TRACING", "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "ls-test")
    monkeypatch.setenv("LANGSMITH_ENDPOINT", "http://tracing.invalid")
    # Developers turn hiding off; a local review must hide regardless.
    monkeypatch.setenv("LANGSMITH_HIDE_INPUTS", "false")
    monkeypatch.setenv("LANGSMITH_HIDE_OUTPUTS", "false")
    monkeypatch.setenv("LANGSMITH_DISABLE_RUN_COMPRESSION", "true")
    langsmith_utils.get_env_var.cache_clear()

    sent: list[bytes] = []

    def catch(session: Any, method: str, url: str, **kwargs: Any) -> requests.Response:
        data = kwargs.get("data")
        if hasattr(data, "read"):
            data = data.read()
        if data:
            sent.append(data if isinstance(data, bytes) else str(data).encode())
        response = requests.Response()
        response.status_code = 200
        response._content = b"{}"
        return response

    monkeypatch.setattr(requests.Session, "request", catch)
    service = ReviewExecutionService(
        engine=None,  # type: ignore[arg-type]
        credential_service=None,  # type: ignore[arg-type]
        repository_service=None,  # type: ignore[arg-type]
        settings=AgentExecutionSettings(),
    )
    client = service._tracing_client(source_kind=source_kind)
    assert client is not None
    agent = create_agent(model=ReadsOneFileThenFails(), tools=[read_file])
    question = {"messages": [HumanMessage(content=f"see {FILE_TEXT}")]}
    with (
        tracing_context(enabled=True, client=client, project_name="test"),
        pytest.raises(RuntimeError),
    ):
        agent.invoke(question)
    client.flush()
    langsmith_utils.get_env_var.cache_clear()
    return b"".join(sent)


def test_the_capture_sees_text_that_is_allowed_to_be_traced(monkeypatch) -> None:
    """Without this, finding nothing below would prove nothing."""
    assert FILE_TEXT.encode() in _sent_to_tracing(monkeypatch, source_kind="github")


def test_a_local_review_sends_no_file_text_to_tracing(monkeypatch) -> None:
    sent = _sent_to_tracing(monkeypatch, source_kind="local")

    assert b"read_file" in sent
    assert b"RuntimeError: text withheld" in sent
    assert FILE_TEXT.encode() not in sent
