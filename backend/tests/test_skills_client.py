from __future__ import annotations

import json
from typing import cast

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import Engine

from agents.skills.client import (
    SkillsShAuthError,
    SkillsShClient,
    SkillsShConfigError,
    SkillsShError,
    SkillsShNotFoundError,
    SkillsShRateLimitError,
)
from agents.skills.config import SkillsSettings
from agents.skills.service import AgentSkillService
from auth.errors import SkillUnsupported


def _settings(**overrides: object) -> SkillsSettings:
    values = {
        "base_url": "https://skills.sh",
        "oidc_token": SecretStr("test-oidc-token"),
        "proxy_url": None,
        "proxy_secret": None,
        "timeout_seconds": 5.0,
        "max_skill_md_chars": 200_000,
        "max_files": 32,
        "max_file_chars": 100_000,
    }
    values.update(overrides)
    return SkillsSettings(**values)


def test_get_skill_normalizes_detail_and_sends_bearer_token() -> None:
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["authorization"] = request.headers.get("authorization")
        return httpx.Response(
            200,
            json={
                "id": "vercel-labs/skills/find-skills",
                "source": "vercel-labs/skills",
                "slug": "find-skills",
                "name": "find-skills",
                "sourceType": "github",
                "installs": 10,
                "installUrl": "https://github.com/vercel-labs/skills",
                "url": "https://skills.sh/vercel-labs/skills/find-skills",
                "hash": "abc",
                "files": [
                    {"path": "SKILL.md", "contents": "---\nname: find-skills\n"},
                ],
            },
        )

    client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(handler),
    )
    detail = client.get_skill("vercel-labs/skills/find-skills")

    assert captured["authorization"] == "Bearer test-oidc-token"
    assert "skills.sh/api/v1/skills/vercel-labs/skills/find-skills" in str(
        captured["url"]
    )
    assert detail["skill_md"].startswith("---")
    assert detail["id"] == "vercel-labs/skills/find-skills"


def test_client_maps_auth_and_rate_limit_errors() -> None:
    def unauthorized(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "unauthorized"})

    client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(unauthorized),
    )
    with pytest.raises(SkillsShAuthError):
        client.search_skills(query="react")

    def limited(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            headers={"Retry-After": "12"},
            json={"error": "rate_limited"},
        )

    limited_client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(limited),
    )
    with pytest.raises(SkillsShRateLimitError) as error:
        limited_client.list_skills()
    assert error.value.retry_after == 12


def test_get_skill_detects_catalog_list_shape_from_collapsed_proxy_path() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert "/api/v1/skills/vercel-labs/skills/find-skills" in str(request.url)
        # Mimic a proxy that lost the nested suffix and hit the list endpoint.
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "vercel-labs/skills/find-skills",
                        "slug": "find-skills",
                        "name": "find-skills",
                        "source": "vercel-labs/skills",
                    }
                ],
                "page": 0,
                "perPage": 20,
            },
        )

    client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(SkillsShError) as error:
        client.get_skill("vercel-labs/skills/find-skills")
    assert error.value.code == "skills_proxy_path_mismatch"


def test_client_rejects_missing_skill_md() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "vercel-labs/skills/find-skills",
                "source": "vercel-labs/skills",
                "slug": "find-skills",
                "files": [{"path": "README.md", "contents": "nope"}],
                "url": "https://skills.sh/vercel-labs/skills/find-skills",
            },
        )

    client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(SkillsShError):
        client.get_skill("vercel-labs/skills/find-skills")


def test_proxy_mode_uses_shared_secret_not_oidc_header() -> None:
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["authorization"] = request.headers.get("authorization")
        return httpx.Response(
            200,
            content=json.dumps(
                {
                    "data": [],
                    "query": "react",
                    "searchType": "fuzzy",
                    "count": 0,
                }
            ),
            headers={"content-type": "application/json"},
        )

    client = SkillsShClient(
        _settings(
            oidc_token=None,
            proxy_url="https://traceai.vercel.app/api/skills-sh",
            proxy_secret=SecretStr("proxy-secret"),
        ),
        transport=httpx.MockTransport(handler),
    )
    payload = client.search_skills(query="react")
    assert payload["count"] == 0
    assert captured["authorization"] == "Bearer proxy-secret"
    assert str(captured["url"]).startswith(
        "https://traceai.vercel.app/api/skills-sh/api/v1/skills/search"
    )


def test_not_found_mapping() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"error": "not_found"})

    client = SkillsShClient(
        _settings(),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(SkillsShNotFoundError):
        client.get_skill("vercel-labs/skills/missing")


def test_unconfigured_transport_raises_config_error_without_http() -> None:
    calls = {"count": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["count"] += 1
        return httpx.Response(200, json={"data": []})

    client = SkillsShClient(
        _settings(oidc_token=None, proxy_url=None, proxy_secret=None),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(SkillsShConfigError) as error:
        client.search_skills(query="react")
    assert error.value.code == "skills_transport_unconfigured"
    assert calls["count"] == 0


def test_proxy_url_without_secret_is_misconfigured() -> None:
    client = SkillsShClient(
        _settings(
            oidc_token=None,
            proxy_url="https://traceai.vercel.app/api/skills-sh",
            proxy_secret=None,
        ),
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, json={})),
    )
    with pytest.raises(SkillsShConfigError) as error:
        client.list_skills()
    assert error.value.code == "skills_proxy_secret_missing"


def test_blank_proxy_url_env_is_treated_as_unconfigured() -> None:
    settings = SkillsSettings(
        base_url="https://skills.sh",
        oidc_token=None,
        proxy_url="   ",
        proxy_secret=None,
    )
    assert settings.proxy_url is None
    assert settings.transport_mode() == "unconfigured"


def _detail_client(files: list[dict[str, str]]) -> SkillsShClient:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "vercel-labs/skills/find-skills",
                "source": "vercel-labs/skills",
                "slug": "find-skills",
                "files": files,
                "url": "https://skills.sh/vercel-labs/skills/find-skills",
            },
        )

    return SkillsShClient(_settings(), transport=httpx.MockTransport(handler))


def test_oversized_and_surplus_supporting_files_do_not_reject_a_skill() -> None:
    references = [
        {"path": f"references/{index}.md", "contents": "reference"}
        for index in range(60)
    ]
    detail = _detail_client(
        [
            {"path": "scripts/font-index.json", "contents": "x" * 100_001},
            *references,
            # Listed last, so the file cap cannot be what keeps it.
            {"path": "SKILL.md", "contents": "# Find skills"},
        ]
    ).get_skill("vercel-labs/skills/find-skills")

    assert detail["skill_md"] == "# Find skills"
    assert len(detail["files"]) == 32
    assert detail["files"][0]["path"] == "SKILL.md"
    assert all(len(file["contents"]) <= 100_000 for file in detail["files"])


def test_the_skill_md_nearest_the_root_wins() -> None:
    detail = _detail_client(
        [
            {"path": "SKILL.md", "contents": "root"},
            {"path": "plugin/skills/find-skills/SKILL.md", "contents": "copy"},
        ]
    ).get_skill("vercel-labs/skills/find-skills")

    assert detail["skill_md"] == "root"


def test_client_rejects_an_oversized_skill_md() -> None:
    client = _detail_client([{"path": "SKILL.md", "contents": "x" * 200_001}])

    with pytest.raises(SkillsShError) as error:
        client.get_skill("vercel-labs/skills/find-skills")
    assert error.value.code == "skills_payload_too_large"


@pytest.mark.parametrize(
    ("upstream_code", "api_code"),
    [
        ("skills_missing_skill_md", "skill_missing_instructions"),
        ("skills_payload_too_large", "skill_too_large"),
    ],
)
def test_permanent_skill_failures_are_not_reported_as_temporary(
    upstream_code: str, api_code: str
) -> None:
    service = AgentSkillService(cast(Engine, object()), client=_detail_client([]))

    def fail() -> None:
        raise SkillsShError(upstream_code, status_code=502)

    with pytest.raises(SkillUnsupported) as error:
        service._map_client_errors(fail)
    assert error.value.code == api_code
    assert error.value.status_code == 422
