"""Compact job results for list polling.

Finished merge/curation jobs store per-episode lists in ``result_json`` (hundreds
of kilobytes each); the workbench polls the job list every few seconds and only
needs the identity fields that build result links. ``summarize_result`` keeps
scalars, the registered-output identity and any container that stays small,
and drops the rest.
"""

from __future__ import annotations

import json
from typing import Any, Final

SUMMARY_CONTAINER_LIMIT_BYTES: Final = 2048
IDENTITY_KEYS: Final = frozenset(
    {"dataset_id", "dataset_fingerprint", "name", "relative_path", "role", "repo_id"}
)
# Output counts the job pages show ("에피소드 N개"); kept only when a number,
# since some results store the episode list itself under the same key.
COUNT_KEYS: Final = frozenset({"episodes"})
ALWAYS_KEPT_KEYS: Final = frozenset({"registered_outputs"})
OUTPUT_KEYS: Final = frozenset({"output", "outputs"})


def _identity_only(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: item
            for key, item in value.items()
            if key in IDENTITY_KEYS
            or (
                key in COUNT_KEYS
                and isinstance(item, (int, float))
                and not isinstance(item, bool)
            )
        }
    if isinstance(value, list):
        return [_identity_only(item) for item in value if isinstance(item, dict)]
    return value


def _is_small(value: Any) -> bool:
    try:
        return len(json.dumps(value, ensure_ascii=False)) <= SUMMARY_CONTAINER_LIMIT_BYTES
    except (TypeError, ValueError):
        return False


def summarize_result(result: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return a copy of ``result`` without large per-item lists.

    Scalars and ``registered_outputs`` are always kept. ``output``/``outputs`` are
    reduced to their identity fields and episode count. Every other list or dict is kept only while
    its JSON form is at most ``SUMMARY_CONTAINER_LIMIT_BYTES``.
    """
    if result is None:
        return None
    summary: dict[str, Any] = {}
    for key, value in result.items():
        if key in ALWAYS_KEPT_KEYS or not isinstance(value, (dict, list)):
            summary[key] = value
        elif key in OUTPUT_KEYS:
            summary[key] = _identity_only(value)
        elif _is_small(value):
            summary[key] = value
    return summary
