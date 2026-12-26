"""Errors the search endpoint returns."""

from __future__ import annotations

from fastapi import status

from auth.errors import AuthError


class SearchError(AuthError):
    """A search failure with a stable code.

    ``reason`` and ``rule_id`` go to the logs only, so a caller probing the
    validation never learns which rule matched.
    """

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int,
        reason: str,
        rule_id: str | None = None,
    ) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=status_code,
            event="search",
            reason=reason,
        )
        self.rule_id = rule_id


def invalid_query(reason: str, message: str) -> SearchError:
    return SearchError(
        code="search_query_invalid",
        message=message,
        status_code=status.HTTP_400_BAD_REQUEST,
        reason=reason,
    )


def rejected_query(reason: str, rule_id: str | None = None) -> SearchError:
    return SearchError(
        code="search_query_rejected",
        message="This search contains characters or patterns that are not allowed.",
        status_code=status.HTTP_400_BAD_REQUEST,
        reason=reason,
        rule_id=rule_id,
    )


def unavailable(code: str, reason: str) -> SearchError:
    return SearchError(
        code=code,
        message="Search is temporarily unavailable. Please try again.",
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        reason=reason,
    )


def internal(code: str, reason: str) -> SearchError:
    return SearchError(
        code=code,
        message="Search failed.",
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        reason=reason,
    )
