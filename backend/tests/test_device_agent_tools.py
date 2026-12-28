"""Local reviews ask the user's computer; nothing is read on the server."""

import logging
from types import SimpleNamespace

import pytest
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import ToolException

from agents.execution.agent import Agent, DiffAgent, ReviewFindingOutput, ReviewTarget
from agents.execution.patches import build_patch
from agents.execution.tools import (
    FINDING_PLAIN_LANGUAGE_INSTRUCTIONS,
    LOCAL_ONLY_TOOLS,
    list_paths,
    query_code_map,
    read_file,
    search_code,
    validate_diff,
)
from device_bridge.relay import DeviceSnapshotMissing, DeviceUnavailable
from external_repositories.service import ReviewSourceFileError
from tests.device_fakes import FakeChannel, device_context


def runtime(channel: FakeChannel) -> SimpleNamespace:
    return SimpleNamespace(context=device_context(channel))


def test_list_paths_asks_the_desktop() -> None:
    channel = FakeChannel({"b.ts": "", "a.ts": ""})

    result = list_paths.func(
        source="local", path_prefix="src", max_results=900, runtime=runtime(channel)
    )

    assert channel.calls == [("list_paths", {"path_prefix": "src", "max_results": 500})]
    assert result == {"paths": ["a.ts", "b.ts"], "truncated": False, "skipped_paths": 2}


def test_read_file_asks_the_desktop_once_per_file() -> None:
    channel = FakeChannel({"a.ts": "one\n"})
    tools = runtime(channel)

    first = read_file.func(source="local", path="a.ts", runtime=tools)
    second = read_file.func(source="local", path="a.ts", runtime=tools)

    assert channel.calls == [("read_file", {"path": "a.ts"})]
    assert first["content"] == second["content"] == "one\n"
    assert first["numbered_content"] == "1: one\n"


def test_search_code_is_one_request_and_its_query_is_not_logged(
    caplog: pytest.LogCaptureFixture,
) -> None:
    channel = FakeChannel()
    caplog.set_level(logging.INFO, logger="trace.agent_execution.tools")

    result = search_code.func(
        source="local", query="  sk_live_secret  ", runtime=runtime(channel)
    )

    assert channel.calls == [
        ("search_code", {"query": "sk_live_secret", "path_prefix": None})
    ]
    assert result["matches"][0]["path"] == "a.ts"
    assert "sk_live_secret" not in caplog.text
    assert '"query_characters": ' in caplog.text


def test_query_code_map_asks_the_desktop() -> None:
    channel = FakeChannel()

    result = query_code_map.func(
        source="local", kind="route", path_prefix=None, runtime=runtime(channel)
    )

    assert channel.calls == [("query_code_map", {"kind": "route", "path_prefix": None})]
    assert result["entries"][0]["kind"] == "route"


@pytest.mark.parametrize(
    "call",
    [
        lambda tools: list_paths.func(source="local", runtime=tools),
        lambda tools: read_file.func(source="local", path="a.ts", runtime=tools),
        lambda tools: search_code.func(source="local", query="x", runtime=tools),
        lambda tools: query_code_map.func(source="local", runtime=tools),
    ],
)
def test_a_refusal_from_the_desktop_reaches_the_model(call) -> None:  # type: ignore[no-untyped-def]
    channel = FakeChannel()
    channel.failure = ReviewSourceFileError("path_excluded")

    with pytest.raises(ToolException, match="path_excluded"):
        call(runtime(channel))


@pytest.mark.parametrize(
    "failure",
    [DeviceUnavailable("device_timeout"), DeviceSnapshotMissing("snapshot_missing")],
)
@pytest.mark.parametrize(
    "call",
    [
        lambda tools: list_paths.func(source="local", runtime=tools),
        lambda tools: read_file.func(source="local", path="a.ts", runtime=tools),
        lambda tools: search_code.func(source="local", query="x", runtime=tools),
        lambda tools: query_code_map.func(source="local", runtime=tools),
    ],
)
def test_an_unreachable_computer_is_not_a_tool_error(call, failure) -> None:  # type: ignore[no-untyped-def]
    channel = FakeChannel()
    channel.failure = failure

    with pytest.raises(type(failure)):
        call(runtime(channel))


def test_the_code_map_tool_is_named_for_plain_language_and_handles_errors() -> None:
    assert LOCAL_ONLY_TOOLS == (query_code_map,)
    assert query_code_map.handle_tool_error is True
    assert "query_code_map" in FINDING_PLAIN_LANGUAGE_INSTRUCTIONS


def scripted(monkeypatch: pytest.MonkeyPatch, tool_name: str, args: dict) -> list:
    """A model that calls one tool, then gives up, in the real agent loop."""
    offered: list[str] = []

    class ScriptedModel(BaseChatModel):
        @property
        def _llm_type(self) -> str:
            return "scripted"

        def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
            offered.extend(getattr(item, "name", "") for item in tools)
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):  # type: ignore[no-untyped-def]
            calls = [{"name": tool_name, "args": args, "id": "call-1"}]
            return ChatResult(
                generations=[
                    ChatGeneration(message=AIMessage(content="", tool_calls=calls))
                ]
            )

    monkeypatch.setattr(Agent, "_model", lambda self: ScriptedModel())
    return offered


@pytest.mark.parametrize(
    ("source_kind", "has_code_map"), [("local", True), ("github", False)]
)
def test_only_local_reviews_are_offered_the_code_map(
    monkeypatch: pytest.MonkeyPatch, source_kind: str, has_code_map: bool
) -> None:
    offered = scripted(monkeypatch, "read_file", {"source": "local", "path": "a.ts"})
    channel = FakeChannel()
    channel.failure = DeviceUnavailable("device_timeout")

    with pytest.raises(DeviceUnavailable):
        Agent(provider="openai", model="test").run(
            review_target=ReviewTarget(source_kind, "id", "a" * 64),
            tool_context=device_context(channel)
            if source_kind == "local"
            else _failing_github(channel),
        )

    assert ("query_code_map" in offered) is has_code_map


def _failing_github(channel: FakeChannel):  # type: ignore[no-untyped-def]
    from dataclasses import replace

    class Reader:
        def read_file(self, **kwargs):  # type: ignore[no-untyped-def]
            raise DeviceUnavailable("stands in for any failure that escapes")

    return replace(
        device_context(channel), source_kind="local", repository_access=Reader()
    )


def test_the_patch_writer_does_not_swallow_an_unreachable_computer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scripted(monkeypatch, "read_file", {"source": "local", "path": "a.ts"})
    channel = FakeChannel()
    channel.failure = DeviceUnavailable("device_timeout")
    submissions: list[object] = []

    with pytest.raises(DeviceUnavailable):
        DiffAgent(provider="openai", model="test").run(
            finding=ReviewFindingOutput(
                severity="high", title="t", explanation="e", prompt_text="p"
            ),
            review_target=ReviewTarget("local", "id", "a" * 64),
            tool_context=device_context(channel),
            on_submission=lambda **values: submissions.append(values),
        )

    assert submissions == []


def patch_for(original: dict[str, str | None], updated: dict[str, str]) -> str:
    return build_patch(
        original=original, updated=updated, snapshot={"revision": "a" * 64}
    ).diff


def test_checking_a_patch_reads_only_the_files_it_touches() -> None:
    channel = FakeChannel({"app.py": "old\r\n", "other.py": "untouched\n"})
    diff = patch_for(
        {"app.py": "old\r\n", "new/notes.md": None},
        {"app.py": "new\r\n", "new/notes.md": "hello\n"},
    )

    result = validate_diff.func(source="local", diff=diff, runtime=runtime(channel))

    assert result["valid"] is True
    assert sorted(parameters["path"] for _, parameters in channel.calls) == [
        "app.py",
        "new/notes.md",
    ]


def test_a_patch_that_does_not_fit_the_folder_is_refused() -> None:
    diff = patch_for({"app.py": "old\n"}, {"app.py": "new\n"})

    for channel in (FakeChannel({"app.py": "changed\n"}), FakeChannel()):
        result = validate_diff.func(source="local", diff=diff, runtime=runtime(channel))
        assert result["valid"] is False


def test_a_patch_over_a_file_that_may_not_be_read_is_refused() -> None:
    channel = FakeChannel({"app.py": "old\n"})
    channel.refused["app.py"] = "path_excluded"
    diff = patch_for({"app.py": "old\n"}, {"app.py": "new\n"})

    result = validate_diff.func(source="local", diff=diff, runtime=runtime(channel))

    assert result == {"valid": False, "level": "apply", "reason": "does_not_apply"}
