"""A cheaper stand-in for OpenAI while developing on this computer.

With ``AUTH_ENVIRONMENT=development``, agents set to OpenAI are served by
DeepSeek, so ``AGENT_OPENAI_API_KEY`` holds a DeepSeek key. Anything else,
including an unset variable, leaves OpenAI alone.
"""

from __future__ import annotations

import os
from typing import Any

from pydantic import SecretStr

BASE_URL = "https://api.deepseek.com"
MODEL = "deepseek-v4-pro"


def is_enabled() -> bool:
    return os.environ.get("AUTH_ENVIRONMENT") == "development"


def chat_model(api_key: SecretStr) -> Any:
    from langchain_openai import ChatOpenAI

    return ChatOpenAI(
        model=MODEL,
        api_key=api_key,
        base_url=BASE_URL,
        # DeepSeek speaks Chat Completions. With thinking on it expects its
        # reasoning sent back on every turn, which this client does not do.
        use_responses_api=False,
        extra_body={"thinking": {"type": "disabled"}},
    )
