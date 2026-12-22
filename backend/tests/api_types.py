"""TypeScript types of the backend's request and response models.

The web client's types are kept by hand (src/lib/*-api.ts). This module writes
the models FastAPI publishes in its OpenAPI schema as TypeScript, to
src/lib/api-schema.ts, so the two can be compared by the compiler
(src/lib/api-contract.ts) and a model change shows up as a
changed file in review.

    cd backend && PYTHONPATH=.:tests python tests/api_types.py     # rewrite the file

test_api_contract.py fails when the committed file differs from the models.
"""

from __future__ import annotations

import json
import re
import tempfile
from pathlib import Path
from typing import Any

OUTPUT = Path(__file__).resolve().parents[2] / "src/lib/api-schema.ts"

HEADER = """\
// Generated from the backend's OpenAPI schema by backend/tests/api_types.py.
// Do not edit: change the model in backend/datasetui and regenerate
// (cd backend && PYTHONPATH=.:tests python tests/api_types.py).
//
// A field with a default is optional here even where a response always carries it:
// the schema describes what the backend accepts.
"""

_IDENTIFIER = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")


def openapi_schema() -> dict[str, Any]:
    """The schema of the application as it is served (no registry or queue is used)."""
    from datasetui.application import create_application
    from datasetui.config import Settings
    from datasetui.database import Database
    from datasetui.queueing import RecordingDispatcher

    with tempfile.TemporaryDirectory() as directory:
        database = Database(Path(directory) / "registry.sqlite3")
        database.initialize()
        application = create_application(
            database=database,
            dispatcher=RecordingDispatcher(),
            allowed_origins=("https://datasetui.invalid",),
            settings=Settings.from_env(),
        )
        return application.openapi()


def type_name(schema_name: str) -> str:
    """`TrainEvalSplitConfig-Input` -> `TrainEvalSplitConfigInput`."""
    return re.sub(r"[^A-Za-z0-9_$]", "", schema_name)


def _literal(value: Any) -> str:
    return "null" if value is None else json.dumps(value, ensure_ascii=False)


def _union(parts: list[str]) -> str:
    unique = list(dict.fromkeys(parts))
    return " | ".join(unique) if unique else "never"


def _object(schema: dict[str, Any], indent: str) -> str:
    properties = schema.get("properties") or {}
    additional = schema.get("additionalProperties")
    if not properties:
        if isinstance(additional, dict):
            return f"Record<string, {ts_type(additional, indent)}>"
        return "Record<string, unknown>"
    required = set(schema.get("required") or [])
    inner = indent + "  "
    lines = ["{"]
    for name, value in properties.items():
        key = name if _IDENTIFIER.match(name) else json.dumps(name)
        mark = "" if name in required else "?"
        lines.append(f"{inner}{key}{mark}: {ts_type(value, inner)};")
    if isinstance(additional, dict):
        lines.append(f"{inner}[key: string]: unknown;")
    lines.append(indent + "}")
    return "\n".join(lines)


def ts_type(schema: dict[str, Any], indent: str = "") -> str:
    if "$ref" in schema:
        return type_name(schema["$ref"].rsplit("/", 1)[-1])
    if "const" in schema:
        return _literal(schema["const"])
    if "enum" in schema:
        return _union([_literal(value) for value in schema["enum"]])
    for key in ("anyOf", "oneOf"):
        if key in schema:
            return _union([_wrapped(option, indent) for option in schema[key]])
    kind = schema.get("type")
    if isinstance(kind, list):
        return _union([_wrapped({**schema, "type": one}, indent) for one in kind])
    if kind == "string":
        return "string"
    if kind in ("integer", "number"):
        return "number"
    if kind == "boolean":
        return "boolean"
    if kind == "null":
        return "null"
    if kind == "array":
        if "prefixItems" in schema:
            return "[" + ", ".join(ts_type(item, indent) for item in schema["prefixItems"]) + "]"
        return f"Array<{ts_type(schema.get('items') or {}, indent)}>"
    if kind == "object" or "properties" in schema:
        return _object(schema, indent)
    return "unknown"


def _wrapped(schema: dict[str, Any], indent: str) -> str:
    text = ts_type(schema, indent)
    return f"({text})" if " | " in text and not text.startswith("{") else text


def render(spec: dict[str, Any]) -> str:
    schemas = spec.get("components", {}).get("schemas", {})
    blocks = [HEADER]
    for name in sorted(schemas):
        blocks.append(f"export type {type_name(name)} = {ts_type(schemas[name])};\n")
    return "\n".join(blocks)


if __name__ == "__main__":
    OUTPUT.write_text(render(openapi_schema()), encoding="utf-8")
    print(f"wrote {OUTPUT}")
