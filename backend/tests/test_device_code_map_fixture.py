"""The examples the desktop's copy of the scanner is held to."""

import json
from pathlib import Path

from repository_intelligence.scanner import ANALYZER_VERSION, scan_files

FIXTURE = Path(__file__).parents[1] / "device_bridge" / "fixtures" / "code_map.json"


def test_recorded_examples_match_the_scanner() -> None:
    fixture = json.loads(FIXTURE.read_text())

    pack = scan_files(
        source_kind="local",
        source_identifier="example",
        revision="example",
        files={path: text.encode() for path, text in fixture["files"].items()},
    )

    rows = [
        [fact.kind, fact.path, fact.line or 1, fact.symbol or fact.value]
        for fact in pack.facts
    ] + [["rule_hit", hit.path, hit.line, hit.symbol] for hit in pack.rule_hits]
    assert fixture["analyzer_version"] == ANALYZER_VERSION
    assert fixture["expected"] == {
        "entries": sorted(rows, key=json.dumps),
        "frameworks": list(pack.frameworks),
        "skipped": dict(pack.skipped_counts),
    }
