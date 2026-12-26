"""Parse and validate search requests.

Injection is prevented by how queries are built: every value is a bound
parameter, and the search text never reaches a shell, ``eval`` or a model.
The checks here are a second layer that turns obvious attack strings away and
records that they were tried.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

from search.errors import invalid_query, rejected_query

SEARCH_TYPES = ("projects", "agents", "findings", "skills")
MIN_QUERY_CHARS = 2
MAX_QUERY_CHARS = 100
MAX_QUERY_WORDS = 8
DEFAULT_LIMIT = 5
MAX_LIMIT = 20
# Refused before normalising, so a huge parameter costs nothing to turn away.
_MAX_RAW_CHARS = MAX_QUERY_CHARS * 4
_PARAMETERS = frozenset({"q", "types", "limit"})
_WHITESPACE_CONTROLS = frozenset("\t\n\r")
_FORBIDDEN_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Cn"})

# A rule needs attack syntax, not just a suspicious word: people search their
# findings for "SQL injection", "drop table" and "rm -rf".
_ATTACK_RULES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (rule_id, re.compile(pattern, re.IGNORECASE))
    for rule_id, pattern in (
        (
            "sql_stacked_statement",
            r";\s*(?:drop|delete|insert|update|alter|truncate|create|grant|revoke)\b",
        ),
        ("sql_union_select", r"\bunion\s+(?:all\s+)?select\b"),
        ("sql_tautology", r"""['"]\s*or\s+['"]?\w+['"]?\s*=\s*['"]?\w+"""),
        (
            "sql_server_function",
            r"\b(?:pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir)\s*\(",
        ),
        ("shell_substitution", r"\$\(|`[^`]*`"),
        ("shell_chain", r"(?:;|&&|\|\|?)\s*(?:rm|curl|wget|bash|sh|nc|chmod)\b"),
        ("markup_script", r"<\s*script\b"),
        ("markup_event_handler", r"<[^>]*\son[a-z]+\s*="),
        ("markup_script_url", r"javascript\s*:"),
        ("lookup_jndi", r"\$\{\s*jndi\s*:"),
    )
)


@dataclass(frozen=True, slots=True)
class SearchRequest:
    text: str
    words: tuple[str, ...]
    types: tuple[str, ...]
    limit: int


def normalize_query(raw: str) -> str:
    """Return the query as it is matched, or raise if it must not be run."""

    if len(raw) > _MAX_RAW_CHARS:
        raise invalid_query("query_too_long", "Search text is too long.")
    text = unicodedata.normalize("NFKC", raw)
    if any(
        character not in _WHITESPACE_CONTROLS
        and unicodedata.category(character) in _FORBIDDEN_CATEGORIES
        for character in text
    ):
        raise rejected_query("forbidden_characters")
    text = " ".join(text.split())
    if len(text) < MIN_QUERY_CHARS:
        raise invalid_query(
            "query_too_short",
            f"Search text needs at least {MIN_QUERY_CHARS} characters.",
        )
    if len(text) > MAX_QUERY_CHARS:
        raise invalid_query("query_too_long", "Search text is too long.")
    if len(text.split(" ")) > MAX_QUERY_WORDS:
        raise invalid_query(
            "too_many_words", f"Search for at most {MAX_QUERY_WORDS} words."
        )
    for rule_id, pattern in _ATTACK_RULES:
        if pattern.search(text):
            raise rejected_query("attack_signature", rule_id)
    return text


def parse_search_request(parameters: Iterable[tuple[str, str]]) -> SearchRequest:
    values: dict[str, list[str]] = {}
    for name, value in parameters:
        if name not in _PARAMETERS:
            raise invalid_query("unknown_parameter", "Unknown search parameter.")
        values.setdefault(name, []).append(value)

    queries = values.get("q", [])
    if len(queries) != 1:
        raise invalid_query(
            "query_missing" if not queries else "repeated_parameter",
            "Provide the search text once.",
        )
    text = normalize_query(queries[0])

    requested = values.get("types", [])
    if any(value not in SEARCH_TYPES for value in requested):
        raise invalid_query("invalid_type", "Unknown search type.")
    types = tuple(item for item in SEARCH_TYPES if not requested or item in requested)

    limits = values.get("limit", [])
    if len(limits) > 1:
        raise invalid_query("repeated_parameter", "Provide the limit once.")
    limit = DEFAULT_LIMIT
    if limits:
        raw_limit = limits[0]
        if not (raw_limit.isascii() and raw_limit.isdigit() and len(raw_limit) <= 3):
            raise invalid_query("invalid_limit", "The limit must be a number.")
        limit = int(raw_limit)
        if not 1 <= limit <= MAX_LIMIT:
            raise invalid_query(
                "invalid_limit", f"The limit must be from 1 to {MAX_LIMIT}."
            )

    return SearchRequest(
        text=text,
        words=tuple(text.lower().split(" ")),
        types=types,
        limit=limit,
    )
