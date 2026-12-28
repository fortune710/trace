"""Messages between a review and the desktop that holds a local folder.

The server asks for one thing at a time and the desktop answers. Both sides
check every message, and neither accepts a field or an action it does not know.
The shared examples are in ``fixtures/contract.json``.
"""

from __future__ import annotations

import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

MAX_PATHS = 500
MAX_SEARCH_MATCHES = 100
MAX_CODE_MAP_ENTRIES = 200
MAX_FILE_BYTES = 256_000

Action = Literal["list_paths", "read_file", "search_code", "query_code_map"]
CodeMapKind = Literal[
    "file",
    "route",
    "policy_or_disclosure",
    "integration_reference",
    "import",
    "function",
    "outbound_request",
    "rule_hit",
]


class ProtocolError(ValueError):
    """A message outside the contract. It never carries the message itself."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


Identifier = Annotated[str, Field(min_length=1, max_length=64)]
RelativePath = Annotated[str, Field(min_length=1, max_length=1024)]
Count = Annotated[int, Field(ge=0)]
LineNumber = Annotated[int, Field(ge=1)]


class ListPathsParameters(_Strict):
    path_prefix: RelativePath | None
    max_results: Annotated[int, Field(ge=1, le=MAX_PATHS)]


class ReadFileParameters(_Strict):
    path: RelativePath


class SearchCodeParameters(_Strict):
    query: Annotated[str, Field(min_length=1, max_length=1000)]
    path_prefix: RelativePath | None


class QueryCodeMapParameters(_Strict):
    kind: CodeMapKind | None
    path_prefix: RelativePath | None


class _Call(_Strict):
    type: Literal["tool_call"]
    id: Identifier
    review_id: Identifier


class ListPathsCall(_Call):
    action: Literal["list_paths"]
    parameters: ListPathsParameters


class ReadFileCall(_Call):
    action: Literal["read_file"]
    parameters: ReadFileParameters


class SearchCodeCall(_Call):
    action: Literal["search_code"]
    parameters: SearchCodeParameters


class QueryCodeMapCall(_Call):
    action: Literal["query_code_map"]
    parameters: QueryCodeMapParameters


ToolCall = Annotated[
    ListPathsCall | ReadFileCall | SearchCodeCall | QueryCodeMapCall,
    Field(discriminator="action"),
]


class ReviewClosed(_Strict):
    """The review is over, so the desktop can delete its copy of the folder."""

    type: Literal["review_closed"]
    review_id: Identifier


class Heartbeat(_Strict):
    type: Literal["heartbeat"]


ServerMessage = ToolCall | ReviewClosed | Heartbeat


class ToolError(_Strict):
    # A code, never free text: an error message could name a folder or a file.
    code: Annotated[str, Field(pattern=r"^[a-z0-9_]{1,64}$")]


class ToolSucceeded(_Strict):
    type: Literal["tool_result"]
    id: Identifier
    ok: Literal[True]
    result: dict[str, object]


class ToolFailed(_Strict):
    type: Literal["tool_result"]
    id: Identifier
    ok: Literal[False]
    error: ToolError


DeviceMessage = ToolSucceeded | ToolFailed | Heartbeat


class ListPathsResult(_Strict):
    paths: Annotated[list[RelativePath], Field(max_length=MAX_PATHS)]
    truncated: bool
    skipped: Count


class ReadFileResult(_Strict):
    content: Annotated[str, Field(max_length=MAX_FILE_BYTES)]


class SearchMatch(_Strict):
    path: RelativePath
    line_number: LineNumber
    line: Annotated[str, Field(max_length=MAX_FILE_BYTES)]


class SearchCodeResult(_Strict):
    matches: Annotated[list[SearchMatch], Field(max_length=MAX_SEARCH_MATCHES)]
    truncated: bool
    files_truncated: bool
    skipped_paths: Count
    skipped_files: Count


class CodeMapEntry(_Strict):
    kind: CodeMapKind
    path: RelativePath
    line: LineNumber
    name: Annotated[str, Field(max_length=500)] | None


class QueryCodeMapResult(_Strict):
    entries: Annotated[list[CodeMapEntry], Field(max_length=MAX_CODE_MAP_ENTRIES)]
    truncated: bool


_RESULTS: dict[str, type[_Strict]] = {
    "list_paths": ListPathsResult,
    "read_file": ReadFileResult,
    "search_code": SearchCodeResult,
    "query_code_map": QueryCodeMapResult,
}
_SERVER_MESSAGES: TypeAdapter[ServerMessage] = TypeAdapter(ServerMessage)
_DEVICE_MESSAGES: TypeAdapter[DeviceMessage] = TypeAdapter(DeviceMessage)


def parse_server_message(data: object) -> ServerMessage:
    try:
        return _SERVER_MESSAGES.validate_python(data)
    except ValidationError:
        # The original error repeats the input, which may be file text.
        raise ProtocolError("invalid_server_message") from None


def parse_device_message(text: str) -> DeviceMessage:
    try:
        return _DEVICE_MESSAGES.validate_python(json.loads(text))
    except (json.JSONDecodeError, ValidationError, RecursionError):
        raise ProtocolError("invalid_device_message") from None


def parse_result(action: str, result: object) -> dict[str, object]:
    model = _RESULTS.get(action)
    if model is None:
        raise ProtocolError("unknown_action")
    try:
        return model.model_validate(result).model_dump(mode="json")
    except ValidationError:
        raise ProtocolError("invalid_result") from None
