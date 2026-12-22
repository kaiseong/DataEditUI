"""The generated client types follow the backend models (see api_types.py)."""

from __future__ import annotations

import re
from pathlib import Path

import api_types

WEB_LIB = Path(__file__).resolve().parents[2] / "src/lib"
CLIENT_FILES = ("workbench-api.ts", "segmentation-api.ts", "keep-model-api.ts")


def test_generated_client_types_are_current():
    expected = api_types.render(api_types.openapi_schema())
    assert api_types.OUTPUT.read_text(encoding="utf-8") == expected, (
        "src/lib/api-schema.ts is stale: cd backend && PYTHONPATH=.:tests python tests/api_types.py"
    )


def test_client_types_named_like_a_model_are_compared():
    models = {api_types.type_name(name) for name in api_types.openapi_schema()["components"]["schemas"]}
    compared = set(re.findall(r"^  (\w+): Same<", (WEB_LIB / "api-contract.ts").read_text(encoding="utf-8"), re.M))
    for name in CLIENT_FILES:
        exported = set(re.findall(r"^export (?:type|interface) (\w+)", (WEB_LIB / name).read_text(encoding="utf-8"), re.M))
        assert exported & models <= compared, f"{name}: add {sorted(exported & models - compared)} to src/lib/api-contract.ts"


def test_types_are_written_as_typescript():
    schema = {
        "type": "object",
        "required": ["id", "kind"],
        "properties": {
            "id": {"type": "string"},
            "kind": {"enum": ["a", "b"]},
            "note": {"anyOf": [{"type": "string"}, {"type": "null"}]},
            "box": {"type": "array", "prefixItems": [{"type": "number"}, {"type": "number"}]},
            "items": {"type": "array", "items": {"$ref": "#/components/schemas/Split-Input"}},
            "extra": {"type": "object", "additionalProperties": {"type": "integer"}},
            "any-thing": {},
        },
    }
    assert api_types.ts_type(schema) == "\n".join(
        [
            "{",
            "  id: string;",
            '  kind: "a" | "b";',
            "  note?: string | null;",
            "  box?: [number, number];",
            "  items?: Array<SplitInput>;",
            "  extra?: Record<string, number>;",
            '  "any-thing"?: unknown;',
            "}",
        ]
    )
