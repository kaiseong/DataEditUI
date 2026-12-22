"""Every issue code the validator can report has a Korean label on the
validation screen (src/lib/validation-issues.ts), so no raw code is shown."""

from __future__ import annotations

import ast
import re
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[2]
VALIDATION = REPOSITORY / "backend/datasetui/validation"
LABELS = REPOSITORY / "src/lib/validation-issues.ts"


def _strings(node: ast.AST) -> set[str]:
    """String constants an expression can evaluate to (a constant or either
    branch of a conditional)."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return {node.value}
    if isinstance(node, ast.IfExp):
        return _strings(node.body) | _strings(node.orelse)
    return set()


def _emitted_codes() -> set[str]:
    """Codes passed to issue()/_issue() directly, through a variable named
    ``code`` (assigned, or unpacked in a for loop over literal tuples) or
    through a ``mismatch_code`` argument or default."""
    codes: set[str] = set()
    for path in sorted(VALIDATION.glob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call):
                name = getattr(node.func, "id", getattr(node.func, "attr", None))
                if name in {"issue", "_issue"} and len(node.args) >= 2:
                    codes |= _strings(node.args[1])
                codes |= {
                    value
                    for keyword in node.keywords
                    if keyword.arg in {"code", "mismatch_code"}
                    for value in _strings(keyword.value)
                }
            elif isinstance(node, ast.Assign) and any(
                isinstance(target, ast.Name) and target.id == "code"
                for target in node.targets
            ):
                codes |= _strings(node.value)
            elif (
                isinstance(node, ast.For)
                and isinstance(node.target, ast.Tuple)
                and isinstance(node.iter, (ast.Tuple, ast.List))
            ):
                names = [getattr(item, "id", None) for item in node.target.elts]
                if "code" in names:
                    position = names.index("code")
                    for row in node.iter.elts:
                        if isinstance(row, ast.Tuple):
                            codes |= _strings(row.elts[position])
            elif isinstance(node, ast.arguments):
                defaults = node.kwonlyargs, node.kw_defaults
                for argument, default in zip(*defaults):
                    if argument.arg == "mismatch_code" and default is not None:
                        codes |= _strings(default)
                positional = node.args[len(node.args) - len(node.defaults) :]
                for argument, default in zip(positional, node.defaults):
                    if argument.arg == "mismatch_code":
                        codes |= _strings(default)
    return codes


def test_every_emitted_issue_code_has_a_label():
    codes = _emitted_codes()
    # The scan finds codes passed in each way (it must not pass empty).
    assert {
        "metadata_schema_invalid",
        "episode_index_mismatch",
        "global_index_mismatch",
        "stats_value_mismatch",
        "official_visual_stats_difference",
    } <= codes
    labels = set(
        re.findall(r"^  ([a-z0-9_]+): \{", LABELS.read_text(encoding="utf-8"), re.M)
    )
    assert sorted(codes - labels) == []
