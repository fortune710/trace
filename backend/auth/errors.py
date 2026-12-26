from __future__ import annotations

from collections.abc import Mapping

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from audit.emit import enqueue_audit_off_loop
from audit.outbox import AuditRecorder
from auth.audit import AuditHasher, log_auth_event


class AuthError(Exception):
    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int,
        event: str,
        reason: str,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.status_code = status_code
        self.event = event
        self.reason = reason
        self.headers = dict(headers or {})
        super().__init__(code)


class RateLimitExceeded(AuthError):
    def __init__(self, retry_after_seconds: int, policy: str) -> None:
        super().__init__(
            code="rate_limited",
            message="Too many requests. Please try again later.",
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            event="rate_limit",
            reason="policy_exceeded",
            headers={"Retry-After": str(retry_after_seconds)},
        )
        self.policy = policy


class AuthorizationDenied(AuthError):
    """Generic authorization failure that does not disclose resource ownership."""

    def __init__(self) -> None:
        super().__init__(
            code="authorization_denied",
            message="You are not authorized to access this resource.",
            status_code=status.HTTP_403_FORBIDDEN,
            event="authorization",
            reason="owner_mismatch",
        )


class ResourceNotFound(AuthError):
    """Safe absence response for owner-scoped resources."""

    def __init__(self) -> None:
        super().__init__(
            code="resource_not_found",
            message="The requested resource was not found.",
            status_code=status.HTTP_404_NOT_FOUND,
            event="resource",
            reason="not_found",
        )


class PromptRenderFailed(AuthError):
    """Safe absence response for malformed persisted prompt material."""

    def __init__(self) -> None:
        super().__init__(
            code="resource_not_found",
            message="The requested resource was not found.",
            status_code=status.HTTP_404_NOT_FOUND,
            event="remediation_prompt",
            reason="render_failed",
        )


class ResourceConflict(AuthError):
    """Safe response for a valid request that conflicts with resource state."""

    def __init__(self, reason: str = "state_conflict") -> None:
        super().__init__(
            code="resource_conflict",
            message="The requested resource operation conflicts with its current state.",
            status_code=status.HTTP_409_CONFLICT,
            event="resource",
            reason=reason,
        )


class ResourceUnavailable(AuthError):
    """Safe response when a required downstream resource is unavailable."""

    def __init__(self) -> None:
        super().__init__(
            code="resource_unavailable",
            message="The resource operation is temporarily unavailable.",
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            event="resource",
            reason="dependency_unavailable",
        )


class SkillUnsupported(AuthError):
    """A catalog skill that cannot be attached, however often it is retried."""

    def __init__(self, *, code: str, message: str) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            event="resource",
            reason="unsupported_skill",
        )


class GithubAuthorizationRequired(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="github_authorization_required",
            message="GitHub authorization is required for this operation.",
            status_code=status.HTTP_403_FORBIDDEN,
            event="provider",
            reason="authorization_required",
        )


class IssueProviderAuthorizationRequired(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="issue_provider_authorization_required",
            message="Issue-tracker authorization is required for this operation.",
            status_code=status.HTTP_403_FORBIDDEN,
            event="provider",
            reason="issue_authorization_required",
        )


class IssueDestinationNotConfigured(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="issue_destination_not_configured",
            message="Configure an issue-tracking destination for this project first.",
            status_code=status.HTTP_409_CONFLICT,
            event="provider",
            reason="destination_not_configured",
        )


class IssueDestinationAccessDenied(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="issue_destination_access_denied",
            message="You do not have access to the configured issue destination.",
            status_code=status.HTTP_403_FORBIDDEN,
            event="provider",
            reason="destination_access_denied",
        )


class IssueDestinationNotFound(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="issue_destination_not_found",
            message="The configured issue destination is no longer available.",
            status_code=status.HTTP_404_NOT_FOUND,
            event="provider",
            reason="destination_not_found",
        )


class IssueProviderValidationError(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="issue_provider_validation_failed",
            message="The issue destination or content was rejected by the provider.",
            status_code=status.HTTP_400_BAD_REQUEST,
            event="provider",
            reason="issue_validation_failed",
        )


class RepositoryNotFound(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="repository_not_found",
            message="The requested repository was not found.",
            status_code=status.HTTP_404_NOT_FOUND,
            event="provider",
            reason="repository_not_found",
        )


class BranchNotFound(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="branch_not_found",
            message="The requested branch was not found.",
            status_code=status.HTTP_404_NOT_FOUND,
            event="provider",
            reason="branch_not_found",
        )


class UnsupportedSource(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="unsupported_source",
            message="The requested repository source is not supported.",
            status_code=status.HTTP_400_BAD_REQUEST,
            event="request",
            reason="unsupported_source",
        )


class RepositoryInvalidRequest(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="invalid_request",
            message="The request could not be processed.",
            status_code=status.HTTP_400_BAD_REQUEST,
            event="request",
            reason="invalid_input",
        )


class ReviewRequestInvalid(AuthError):
    """Safe validation response for headers required by review submission."""

    def __init__(self) -> None:
        super().__init__(
            code="invalid_request",
            message="The request could not be processed.",
            status_code=status.HTTP_400_BAD_REQUEST,
            event="request",
            reason="review_submission_invalid",
        )


class BranchConflict(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="branch_conflict",
            message="The requested branch already exists or conflicts with repository state.",
            status_code=status.HTTP_409_CONFLICT,
            event="provider",
            reason="branch_conflict",
        )


class ProviderRateLimited(AuthError):
    def __init__(self, retry_after_seconds: int | None = None) -> None:
        headers = (
            {"Retry-After": str(retry_after_seconds)}
            if retry_after_seconds is not None and retry_after_seconds > 0
            else {}
        )
        super().__init__(
            code="provider_rate_limited",
            message="The repository provider rate limit was exceeded.",
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            event="provider",
            reason="rate_limited",
            headers=headers,
        )


class ProviderUnavailable(AuthError):
    def __init__(self) -> None:
        super().__init__(
            code="provider_unavailable",
            message="The repository provider is temporarily unavailable.",
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            event="provider",
            reason="provider_unavailable",
        )


def _request_id(request: Request) -> str:
    return getattr(request.state, "request_id", "unavailable")


def _is_review_submission(request: Request) -> bool:
    return request.method == "POST" and request.url.path.endswith("/reviews")


def _error_response(
    *,
    code: str,
    message: str,
    request_id: str,
    status_code: int,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"error": {"code": code, "message": message, "request_id": request_id}},
        headers=headers,
    )


def install_auth_error_handlers(
    app: FastAPI,
    audit_hasher: AuditHasher | None = None,
    audit_recorder: AuditRecorder | None = None,
) -> None:
    @app.exception_handler(AuthError)
    async def auth_error_handler(request: Request, error: AuthError) -> JSONResponse:
        context = (
            {"policy": error.policy} if isinstance(error, RateLimitExceeded) else None
        )
        log_auth_event(
            event=error.event,
            outcome="rejected",
            reason=error.reason,
            request_id=_request_id(request),
            route=request.url.path,
            status_code=error.status_code,
            context=context,
            audit_hasher=audit_hasher,
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
        is_review_submission = _is_review_submission(request)
        await enqueue_audit_off_loop(
            audit_recorder,
            event_type=(
                "review.submission.rejected"
                if is_review_submission
                else f"{error.event}.rejected"
            ),
            request_id=_request_id(request),
            owner_id=getattr(request.state, "principal_user_id", None),
            fields={
                "outcome": "rejected",
                "reason": error.reason,
                "route": request.url.path,
                "status_code": str(error.status_code),
                **({"resource": "review"} if is_review_submission else {}),
            },
        )
        return _error_response(
            code=error.code,
            message=error.message,
            request_id=_request_id(request),
            status_code=error.status_code,
            headers=error.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def request_validation_error_handler(
        request: Request, error: RequestValidationError
    ) -> JSONResponse:
        is_review_submission_body = _is_review_submission(request) and any(
            item.get("loc", [None])[0] == "body" for item in error.errors()
        )
        response_status = (
            status.HTTP_422_UNPROCESSABLE_CONTENT
            if is_review_submission_body
            else status.HTTP_400_BAD_REQUEST
        )
        log_auth_event(
            event="request",
            outcome="rejected",
            reason="invalid_input",
            request_id=_request_id(request),
            route=request.url.path,
            status_code=response_status,
            audit_hasher=audit_hasher,
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
        is_review_submission = _is_review_submission(request)
        await enqueue_audit_off_loop(
            audit_recorder,
            event_type=(
                "review.submission.rejected"
                if is_review_submission
                else "request.rejected"
            ),
            request_id=_request_id(request),
            owner_id=getattr(request.state, "principal_user_id", None),
            fields={
                "outcome": "rejected",
                "reason": "invalid_input",
                "route": request.url.path,
                "status_code": str(response_status),
                **({"resource": "review"} if is_review_submission else {}),
            },
        )
        return _error_response(
            code="invalid_request",
            message="The request could not be processed.",
            request_id=_request_id(request),
            status_code=response_status,
        )
