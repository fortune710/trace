"""In local development only, OpenAI agents are served by DeepSeek."""

import pytest

from agents.execution.agent import Agent


def _openai_model():  # type: ignore[no-untyped-def]
    return Agent(provider="openai", model="gpt-6.1-sol", api_key="test-key")._model()


def test_development_sends_openai_agents_to_deepseek(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AUTH_ENVIRONMENT", "development")

    model = _openai_model()

    assert model.model_name == "deepseek-v4-pro"
    assert model.openai_api_base == "https://api.deepseek.com"
    assert model.extra_body == {"thinking": {"type": "disabled"}}
    assert model.use_responses_api is False


@pytest.mark.parametrize("environment", [None, "", "test", "production"])
def test_every_other_environment_keeps_openai(
    monkeypatch: pytest.MonkeyPatch, environment: str | None
) -> None:
    if environment is None:
        monkeypatch.delenv("AUTH_ENVIRONMENT", raising=False)
    else:
        monkeypatch.setenv("AUTH_ENVIRONMENT", environment)

    model = _openai_model()

    assert model.model_name == "gpt-6.1-sol"
    assert model.openai_api_base != "https://api.deepseek.com"
