"""The message contract shared with the desktop app.

The same examples are read by ``frontend/src/lib/device-tools/protocol.test.ts``
and ``frontend/src-tauri/src/device_protocol.rs``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from device_bridge.protocol import (
    ProtocolError,
    parse_device_message,
    parse_result,
    parse_server_message,
)

_CONTRACT = json.loads(
    (
        Path(__file__).resolve().parents[1]
        / "device_bridge"
        / "fixtures"
        / "contract.json"
    ).read_text()
)


def _cases(section: str, validity: str) -> list[object]:
    return [
        pytest.param(case, id=case["name"]) for case in _CONTRACT[section][validity]
    ]


@pytest.mark.parametrize("case", _cases("to_device", "valid"))
def test_server_messages_round_trip_unchanged(case: dict) -> None:
    parsed = parse_server_message(case["message"])

    assert parsed.model_dump(mode="json") == case["message"]


@pytest.mark.parametrize("case", _cases("to_device", "invalid"))
def test_invalid_server_messages_are_rejected(case: dict) -> None:
    with pytest.raises(ProtocolError):
        parse_server_message(case["message"])


@pytest.mark.parametrize("case", _cases("to_server", "valid"))
def test_device_messages_are_accepted(case: dict) -> None:
    parsed = parse_device_message(json.dumps(case["message"]))

    assert parsed.model_dump(mode="json") == case["message"]


@pytest.mark.parametrize("case", _cases("to_server", "invalid"))
def test_invalid_device_messages_are_rejected(case: dict) -> None:
    with pytest.raises(ProtocolError):
        parse_device_message(json.dumps(case["message"]))


@pytest.mark.parametrize("text", ["", "not json", "[]", "null", "1"])
def test_text_that_is_not_a_message_is_rejected(text: str) -> None:
    with pytest.raises(ProtocolError):
        parse_device_message(text)


@pytest.mark.parametrize("case", _cases("results", "valid"))
def test_action_results_are_accepted(case: dict) -> None:
    assert parse_result(case["action"], case["result"]) == case["result"]


@pytest.mark.parametrize("case", _cases("results", "invalid"))
def test_invalid_action_results_are_rejected(case: dict) -> None:
    with pytest.raises(ProtocolError):
        parse_result(case["action"], case["result"])


def test_a_rejection_never_repeats_what_was_sent() -> None:
    secret = "SECRET-FILE-CONTENT"

    with pytest.raises(ProtocolError) as error:
        parse_result("read_file", {"content": secret, "extra": secret})

    assert secret not in str(error.value)
    assert error.value.__cause__ is None
    assert error.value.__context__ is None or error.value.__suppress_context__
