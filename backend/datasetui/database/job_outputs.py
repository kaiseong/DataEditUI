"""Snapshot derived output identities from the registry at job completion."""

from __future__ import annotations

import sqlite3
from typing import Final, TypedDict

JsonValue = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]


class _RegisteredOutputBase(TypedDict):
    dataset_id: str
    dataset_fingerprint: str
    name: str
    relative_path: str


class RegisteredOutput(_RegisteredOutputBase, total=False):
    # total=False instead of typing.NotRequired: the converter image runs Python 3.10.
    role: str


OUTPUT_LOCATIONS: Final = {
    "curation.materialize": "outputs",
    "datasets.merge": "output",
    "datasets.convert_v21": "output",
    "segmentation.export": "",
    "segmentation.batch_export": "",
}


def registered_outputs(
    connection: sqlite3.Connection, kind: str, result: dict[str, JsonValue],
) -> list[RegisteredOutput]:
    """The datasets in derived/ that this job's result names, as the registry has
    them now. Empty for jobs that create no dataset; missing and trashed datasets
    are left out."""
    if kind not in OUTPUT_LOCATIONS:
        return []
    location = OUTPUT_LOCATIONS[kind]
    value = result.get(location) if location else result
    candidates = value if isinstance(value, list) else [value]
    outputs: list[RegisteredOutput] = []
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        relative_path = candidate.get("relative_path")
        if not isinstance(relative_path, str):
            continue
        row = connection.execute(
            """
            SELECT id, fingerprint, name, relative_path
            FROM datasets
            WHERE storage_area = 'derived' AND relative_path = ?
              AND missing_since IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
              )
            """,
            (relative_path,),
        ).fetchone()
        if row is None:
            continue
        output: RegisteredOutput = {
            "dataset_id": row["id"],
            "dataset_fingerprint": row["fingerprint"],
            "name": row["name"],
            "relative_path": row["relative_path"],
        }
        role = candidate.get("role")
        if isinstance(role, str):
            output["role"] = role
        outputs.append(output)
    return outputs
