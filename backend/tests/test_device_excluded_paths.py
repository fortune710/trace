"""The desktop app refuses the same files the server's review rules leave out."""

import json
from pathlib import Path

from external_repositories import service

RULES = json.loads(
    (
        Path(__file__).parents[1] / "device_bridge" / "fixtures" / "excluded_paths.json"
    ).read_text()
)


def test_shared_rules_match_the_server_rules() -> None:
    assert set(RULES["root_directories"]) == service._REVIEW_EXCLUDED_ROOT_DIRECTORIES
    assert set(RULES["filenames"]) == service._REVIEW_EXCLUDED_FILENAMES
    assert set(RULES["environment_templates"]) == service._REVIEW_ENVIRONMENT_TEMPLATES
    assert set(RULES["suffixes"]) == (
        service._REVIEW_EXCLUDED_SUFFIXES
        | set(service._REVIEW_EXCLUDED_COMPOUND_SUFFIXES)
    )


def test_shared_examples_agree_with_the_server() -> None:
    for path in RULES["examples"]["excluded"]:
        assert service._is_excluded_review_path(path), path
    for path in RULES["examples"]["included"]:
        assert not service._is_excluded_review_path(path), path
