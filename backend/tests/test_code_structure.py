"""The package rules of docs/architecture.md, checked on the source."""

from __future__ import annotations

import ast
import re
from collections import defaultdict
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1] / "datasetui"

# Not the registry: the file digest cache is a SQLite file of its own.
OWN_STORES = {"content_integrity.py"}

# Package pairs that still import each other, always inside the function that
# needs it on one side. Do not add to this list: move the shared piece down.
KNOWN_MUTUAL_IMPORTS = {
    # The official merge runs the merge package's schema normalization.
    ("merge", "official"),
    # A preview asks the engine that owns an object's masks (robot body, keep model).
    ("keep_model", "segmentation"),
    ("robot_body", "segmentation"),
}


def _modules():
    for path in sorted(PACKAGE.rglob("*.py")):
        yield path, path.relative_to(PACKAGE)


def test_only_the_database_package_runs_registry_sql():
    statement = re.compile(r"\.(?:execute|executemany|executescript)\(|\bdatabase\.connect\(\)|\bsqlite3\.connect\(")
    offenders = []
    for path, relative in _modules():
        if relative.parts[0] == "database" or str(relative) in OWN_STORES:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if statement.search(line):
                offenders.append(f"{relative}:{number}: {line.strip()}")
    assert not offenders, "SQL outside datasetui.database:\n" + "\n".join(offenders)


def test_http_routes_live_in_the_api_package():
    offenders = []
    for path, relative in _modules():
        if relative.parts[0] == "api" or str(relative) == "application.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
                if name in {"APIRouter", "FastAPI"}:
                    offenders.append(f"{relative}:{node.lineno}")
    assert not offenders, "routers outside datasetui.api:\n" + "\n".join(offenders)


def test_the_database_package_does_not_import_feature_packages():
    features = {
        path.name for path in PACKAGE.iterdir() if path.is_dir() and path.name not in {"database", "__pycache__"}
    }
    offenders = []
    for path, relative in _modules():
        if relative.parts[0] != "database":
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and node.module and node.module.startswith("datasetui."):
                if node.module.split(".")[1] in features:
                    offenders.append(f"{relative}:{node.lineno}: {node.module}")
    assert not offenders, "datasetui.database imports a feature package:\n" + "\n".join(offenders)


def test_no_new_mutual_package_imports():
    imports: dict[str, set[str]] = defaultdict(set)
    for path, relative in _modules():
        source = relative.parts[0] if len(relative.parts) > 1 else relative.stem
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and node.module and node.module.startswith("datasetui"):
                targets = (
                    [alias.name for alias in node.names]
                    if node.module == "datasetui"
                    else [node.module.split(".")[1]]
                )
            elif isinstance(node, ast.Import):
                targets = [alias.name.split(".")[1] for alias in node.names if alias.name.startswith("datasetui.")]
            else:
                continue
            imports[source].update(target for target in targets if target != source)
    mutual = {
        (first, second)
        for first in imports
        for second in imports[first]
        if first < second and first in imports.get(second, set())
    }
    assert mutual <= KNOWN_MUTUAL_IMPORTS, f"new mutual imports: {sorted(mutual - KNOWN_MUTUAL_IMPORTS)}"
    assert KNOWN_MUTUAL_IMPORTS <= mutual, f"no longer mutual, remove from the list: {sorted(KNOWN_MUTUAL_IMPORTS - mutual)}"
