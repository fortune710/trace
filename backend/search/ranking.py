"""SQL expressions that rank a record against a search.

Lower tiers are better. A record matches when every word is found somewhere in
it, and takes the tier of its weakest word. A match of the whole text at the
start of a field can only improve on that.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import sqlalchemy as sa

EXACT = 1
PREFIX = 2
SUBSTRING = 3
TYPO = 4
NO_MATCH = 9
MATCH_NAMES = {EXACT: "exact", PREFIX: "prefix", SUBSTRING: "substring", TYPO: "typo"}

# levenshtein raises an error for longer arguments.
_MAX_LEVENSHTEIN_CHARS = 255


@dataclass(frozen=True, slots=True)
class SearchField:
    """One searched column, already lowercased and never null."""

    column: Any
    prefix: bool = True
    substring: bool = True
    typo: bool = False
    min_word_chars: int = 1


def allowed_edits(word: str) -> int:
    if len(word) <= 3:
        return 0
    return 1 if len(word) <= 7 else 2


def _typo_match(field: SearchField, word: str, edits: int) -> Any:
    tokens = (
        sa.func.regexp_split_to_table(field.column, r"\W+")
        .table_valued("token")
        .render_derived()
    )
    distance = sa.func.levenshtein_less_equal(
        sa.func.left(tokens.c.token, _MAX_LEVENSHTEIN_CHARS), word, edits
    )
    return sa.exists(
        sa.select(sa.literal(1)).select_from(tokens).where(distance <= edits)
    )


def _equals(fields: list[SearchField], text: str) -> Any:
    return sa.or_(*(field.column == text for field in fields))


def _starts(fields: list[SearchField], text: str) -> Any:
    return sa.or_(*(sa.func.starts_with(field.column, text) for field in fields))


def _word_tier(fields: tuple[SearchField, ...], word: str) -> Any:
    usable = [field for field in fields if len(word) >= field.min_word_chars]
    cases: list[tuple[Any, int]] = []
    anchored = [field for field in usable if field.prefix]
    if anchored:
        cases.append((_equals(anchored, word), EXACT))
        cases.append((_starts(anchored, word), PREFIX))
    substrings = [field for field in usable if field.substring]
    if substrings:
        contains = sa.or_(
            *(sa.func.strpos(field.column, word) > 0 for field in substrings)
        )
        cases.append((contains, SUBSTRING))
    edits = allowed_edits(word)
    typos = [field for field in usable if field.typo]
    if edits and typos:
        cases.append(
            (sa.or_(*(_typo_match(field, word, edits) for field in typos)), TYPO)
        )
    return sa.case(*cases, else_=NO_MATCH)


def match_tier(
    fields: tuple[SearchField, ...], *, text: str, words: tuple[str, ...]
) -> Any:
    """Return the tier expression for one record, ``NO_MATCH`` when unmatched."""

    word_tiers = [_word_tier(fields, word) for word in words]
    if len(words) == 1:
        return word_tiers[0]
    by_words = sa.func.greatest(*word_tiers)
    phrase = text.lower()
    anchored = [field for field in fields if field.prefix]
    by_phrase = sa.case(
        (_equals(anchored, phrase), EXACT),
        (_starts(anchored, phrase), PREFIX),
        else_=NO_MATCH,
    )
    return sa.func.least(by_phrase, by_words)
