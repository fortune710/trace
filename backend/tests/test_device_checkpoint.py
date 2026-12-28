"""Saved agent progress resumes where it stopped and holds no file text."""

from dataclasses import replace
from typing import Any
from uuid import uuid4

import pytest
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import InMemorySaver

from agents.execution.agent import Agent, ReviewTarget
from agents.execution.checkpoint import (
    WithoutErrorText,
    progress_serializer,
    thread_id,
)
from agents.execution.tools import ToolExecutionContext
from device_bridge.relay import DeviceSnapshotMissing, DeviceUnavailable
from tests.device_fakes import FakeChannel, device_context

MARKER = "MARKER_9f1c_only_in_the_file"
SEARCH_MARKER = "MARKER_77aa_only_in_a_match"


class MemoryProgress(WithoutErrorText, InMemorySaver):
    pass


def memory_progress() -> MemoryProgress:
    return MemoryProgress(serde=progress_serializer())


def saved_bytes(saver: InMemorySaver) -> bytes:
    return repr((dict(saver.storage), dict(saver.blobs), dict(saver.writes))).encode()


class Desktop(FakeChannel):
    """A desktop that can go offline after a given number of answers."""

    def __init__(self) -> None:
        super().__init__({"a.ts": f"const a = '{MARKER}';\n", "b.ts": "export {};\n"})
        self.answers_left: int | None = None

    def call(self, action: str, parameters: dict[str, object]) -> dict[str, Any]:
        if self.answers_left == 0:
            self.calls.append((action, parameters))
            raise DeviceUnavailable(f"device_timeout while holding {MARKER}")
        if self.answers_left is not None:
            self.answers_left -= 1
        result = super().call(action, parameters)
        if action == "search_code":
            result["matches"][0]["line"] = SEARCH_MARKER
        return result


class Script:
    """Read a file and search, then read another file, then report."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.seen: list[str] = []
        script = self

        class ScriptedModel(BaseChatModel):
            @property
            def _llm_type(self) -> str:
                return "scripted"

            def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
                return self

            def _generate(self, messages, stop=None, run_manager=None, **kwargs):  # type: ignore[no-untyped-def]
                script.seen.append(
                    "\n".join(str(m.content) for m in messages if m.type == "tool")
                )
                turn = sum(1 for m in messages if m.type == "ai")
                calls = [
                    [
                        ("read_file", {"source": "local", "path": "a.ts"}),
                        ("search_code", {"source": "local", "query": "const"}),
                    ],
                    [("read_file", {"source": "local", "path": "b.ts"})],
                    [("ReviewFindingBatch", {"findings": [FINDING]})],
                ][turn]
                message = AIMessage(
                    content="",
                    tool_calls=[
                        {"name": name, "args": args, "id": f"call-{turn}-{index}"}
                        for index, (name, args) in enumerate(calls)
                    ],
                )
                return ChatResult(generations=[ChatGeneration(message=message)])

        monkeypatch.setattr(Agent, "_model", lambda self: ScriptedModel())


FINDING = {
    "severity": "high",
    "title": "Hard-coded value",
    "explanation": "A value is written into the file.",
    "prompt_text": "Move it to configuration.",
}
TARGET = ReviewTarget("local", "local-source", "a" * 64)


def context_for(desktop: Desktop, saver: InMemorySaver) -> ToolExecutionContext:
    return replace(
        device_context(desktop),
        review_id=REVIEW,
        review_agent_id=AGENT,
        saver=saver,
    )


REVIEW, AGENT = uuid4(), uuid4()


def run(desktop: Desktop, saver: InMemorySaver):  # type: ignore[no-untyped-def]
    return Agent(provider="openai", model="test").run(
        review_target=TARGET, tool_context=context_for(desktop, saver)
    )


def test_the_model_reads_the_files_and_nothing_saved_contains_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = Script(monkeypatch)
    saver = memory_progress()

    batch = run(Desktop(), saver)

    assert [finding.title for finding in batch.findings] == ["Hard-coded value"]
    assert MARKER in script.seen[1] and SEARCH_MARKER in script.seen[1]
    assert MARKER.encode() not in saved_bytes(saver)
    assert SEARCH_MARKER.encode() not in saved_bytes(saver)
    assert thread_id(REVIEW, AGENT) in saver.storage


def test_resume_repeats_only_the_call_that_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = Script(monkeypatch)
    saver = memory_progress()
    desktop = Desktop()
    desktop.answers_left = 2

    with pytest.raises(DeviceUnavailable):
        run(desktop, saver)
    assert MARKER.encode() not in saved_bytes(saver)
    assert len(script.seen) == 2

    returned = Desktop()
    batch = run(returned, saver)

    # The interrupted read, plus a fresh read of what the model still needs.
    assert sorted(
        (action, str(parameters.get("path"))) for action, parameters in returned.calls
    ) == [("read_file", "a.ts"), ("read_file", "b.ts"), ("search_code", "None")]
    assert returned.calls[0] == ("read_file", {"path": "b.ts"})
    assert len(script.seen) == 3
    assert MARKER in script.seen[2] and SEARCH_MARKER in script.seen[2]
    assert [finding.title for finding in batch.findings] == ["Hard-coded value"]
    assert MARKER.encode() not in saved_bytes(saver)


def test_a_finished_agent_is_not_run_again(monkeypatch: pytest.MonkeyPatch) -> None:
    script = Script(monkeypatch)
    saver = memory_progress()
    run(Desktop(), saver)
    desktop = Desktop()

    batch = run(desktop, saver)

    assert desktop.calls == []
    assert len(script.seen) == 3
    assert len(batch.findings) == 1


@pytest.mark.parametrize("change", ["edited", "removed"])
def test_a_copy_that_changed_fails_instead_of_resuming(
    monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    Script(monkeypatch)
    saver = memory_progress()
    desktop = Desktop()
    desktop.answers_left = 2
    with pytest.raises(DeviceUnavailable):
        run(desktop, saver)

    returned = Desktop()
    if change == "edited":
        returned.files["a.ts"] = "const a = 'different';\n"
    else:
        del returned.files["a.ts"]

    with pytest.raises(DeviceSnapshotMissing, match="source_changed"):
        run(returned, saver)


def test_a_refused_read_is_saved_as_its_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = Script(monkeypatch)
    saver = memory_progress()
    desktop = Desktop()
    desktop.refused["a.ts"] = "path_excluded"

    run(desktop, saver)

    assert "path_excluded" in script.seen[1]
    assert "path_excluded" in script.seen[2]


def test_a_failure_from_the_model_provider_is_saved_without_its_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Echoing(BaseChatModel):
        @property
        def _llm_type(self) -> str:
            return "echoing"

        def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):  # type: ignore[no-untyped-def]
            raise ValueError(f"bad request near {MARKER}")

    monkeypatch.setattr(Agent, "_model", lambda self: Echoing())
    saver = memory_progress()

    with pytest.raises(ValueError, match=MARKER):
        run(Desktop(), saver)

    assert MARKER.encode() not in saved_bytes(saver)
