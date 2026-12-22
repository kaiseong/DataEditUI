"""Command line, target check, browser context and fixtures shared by the browser checks.

Every check answers /api/v1 inside the browser from its own fixtures. A request the
fixtures miss must not reach a real backend either, so the target has to be a
`next start` build on this computer whose routes-manifest sends /api/v1 nowhere or
to a loopback address.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_URL = "http://127.0.0.1:3105"
# A 1 x 1 picture, for artifacts whose pixels do not matter.
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360f8cfc00000030101006b2d2eb40000000049454e44ae426082"
)
ARTIFACTS = Path(tempfile.gettempdir()) / "datasetui-browser-checks"


def argument_parser(doc: str, name: str) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=doc)
    parser.add_argument(
        "--url", default=DEFAULT_URL, help="web app to check (default: %(default)s)"
    )
    parser.add_argument(
        "--artifacts",
        default=str(ARTIFACTS / name),
        help="folder for screenshots and reports (default: %(default)s)",
    )
    return parser


def prepare(args: argparse.Namespace) -> Path:
    """Check the target and create the folder for screenshots."""
    args.url = args.url.rstrip("/")
    check_target(args.url)
    output = Path(args.artifacts)
    output.mkdir(parents=True, exist_ok=True)
    return output


def _is_loopback(host: str) -> bool:
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _listening_pids(port: int) -> set[int]:
    inodes = set()
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            rows = Path(table).read_text().splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            fields = row.split()
            if fields[3] == "0A" and int(fields[1].rsplit(":", 1)[1], 16) == port:
                inodes.add(fields[9])
    pids = set()
    for fd_dir in Path("/proc").glob("[0-9]*/fd"):
        try:
            for fd in fd_dir.iterdir():
                link = os.readlink(fd)
                if link.startswith("socket:[") and link[8:-1] in inodes:
                    pids.add(int(fd_dir.parent.name))
                    break
        except OSError:
            continue
    return pids


def _api_rewrites(manifest: dict) -> list[dict]:
    rewrites = manifest.get("rewrites", [])
    if isinstance(rewrites, dict):
        rewrites = [rule for group in rewrites.values() for rule in group]
    return [
        rule
        for rule in rewrites
        if re.match(rule.get("regex", "^$"), "/api/v1/datasets")
        or rule.get("source", "").startswith("/api")
    ]


def check_target(url: str) -> None:
    """Exit unless `url` is a loopback build that cannot reach a non-loopback API."""
    parts = urlsplit(url)
    host = parts.hostname or ""
    port = parts.port or (443 if parts.scheme == "https" else 80)
    if parts.scheme not in ("http", "https") or not _is_loopback(host):
        raise SystemExit(f"--url must be http(s) on loopback, got {url}")
    pids = _listening_pids(port)
    if len(pids) != 1:
        raise SystemExit(f"cannot identify one process of this user that listens on port {port}")
    check_app_dir(Path(os.readlink(f"/proc/{pids.pop()}/cwd")))


def check_app_dir(app_dir: Path) -> None:
    """Exit unless the build in `app_dir` proxies /api/v1 nowhere or to loopback."""
    manifest_path = app_dir / ".next" / "routes-manifest.json"
    if not (app_dir / ".next" / "BUILD_ID").is_file() or not manifest_path.is_file():
        raise SystemExit(f"{app_dir} is not a `next start` build, so where /api/v1 goes is unknown")
    for rule in _api_rewrites(json.loads(manifest_path.read_text())):
        destination = rule.get("destination", "")
        target = urlsplit(destination)
        if destination.startswith("/"):
            continue
        if not _is_loopback(target.hostname or ""):
            raise SystemExit(f"{manifest_path} proxies /api/v1 to {destination}")


def launch(playwright):
    """Headless Chromium; PLAYWRIGHT_CHROMIUM names another executable."""
    return playwright.chromium.launch(
        headless=True, executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM") or None
    )


def new_context(browser, url: str, profile_id: str, route_api, blocked: list[str]):
    """A desktop window with `profile_id` as the current user.

    `route_api` answers /api/v1. A request to any other origin is aborted and
    its address is added to `blocked`.
    """
    context = browser.new_context(viewport={"width": 1440, "height": 1080})
    context.add_init_script(
        f"localStorage.setItem('datasetui.v1.profile-id', {json.dumps(profile_id)});"
    )
    origin = urlsplit(url)

    def leaves(request_url: str) -> bool:
        target = urlsplit(request_url)
        if target.scheme in ("data", "blob"):
            return False
        return (target.scheme, target.netloc) != (origin.scheme, origin.netloc)

    def abort(route):
        blocked.append(route.request.url)
        route.abort()

    context.route(leaves, abort)
    context.route("**/api/v1/**", route_api)
    return context


def frame_svg(height: int = 480) -> str:
    """A video frame, 640 pixels wide, with one rectangle on it."""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="{height}">'
        f'<rect width="640" height="{height}" fill="#243142"/>'
        '<rect x="140" y="60" width="340" height="200" fill="#557567"/></svg>'
    )


def dataset_row(identifier: str, name: str, episodes: int, **extra) -> dict:
    """A DatasetSummary (src/lib/workbench-api.ts)."""
    stamp = "2026-01-15T00:00:00Z"
    return dict(
        id=identifier,
        storage_area="raw",
        relative_path=name,
        name=name,
        codebase_version="v3.0",
        readiness="ready",
        robot_type="rby1",
        total_episodes=episodes,
        total_frames=episodes * 10,
        total_tasks=1,
        fps=10,
        fingerprint="f" * 64,
        scan_error=None,
        first_seen_at=stamp,
        last_seen_at=stamp,
        available=True,
        **extra,
    )


def segmentation_page_fixture(path: str, dataset: dict, robot_profiles=()):
    """Answers for the reads every /augment?dataset=… page makes, else None."""
    if path == "/api/v1/datasets/" + dataset["id"]:
        return dataset
    if path == "/api/v1/system/health":
        return dict(ok=True, service="datasetui", database="ok", queue="ok", schema_versions=[])
    if path == "/api/v1/segmentation/activity":
        return {"profiles": []}
    if path == "/api/v1/segmentation/coverage":
        return {"dataset_id": dataset["id"], "video_keys": {}}
    if path == "/api/v1/segmentation/robot-body/profiles":
        return {"profiles": list(robot_profiles)}
    if path.startswith("/api/v1/segmentation/templates/") and path.endswith("/reuse-warnings"):
        return {"warnings": []}
    return None
