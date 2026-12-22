"""Run every browser check, one after another, and list the results."""

import argparse
import os
import subprocess
import sys
from pathlib import Path

from common import ARTIFACTS, DEFAULT_URL

FOLDER = Path(__file__).resolve().parent
BACKEND = FOLDER.parents[1] / "backend"
CHECKS = [
    "library_jobs_delivery",
    "curate_statistics",
    "segmentation_workflow",
    "segmentation_objects",
    "segmentation_candidates",
    "segmentation_cameras",
    "segmentation_anchor",
    "segmentation_sample_fill",
    "segmentation_playback",
    "segmentation_robot_body",
    "segmentation_share",
    "segmentation_job_panel",
]
MERGE_CHECK = "merge_preserves_videos"
TIMEOUT_SECONDS = 300


def run(python: str, name: str, *arguments: str, env=None) -> bool:
    print(f"== {name}", flush=True)
    try:
        code = subprocess.run(
            [python, "-B", str(FOLDER / f"{name}.py"), *arguments],
            env=env,
            timeout=TIMEOUT_SECONDS,
        ).returncode
    except subprocess.TimeoutExpired:
        print(f"no result after {TIMEOUT_SECONDS} s")
        return False
    return code == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--url", default=DEFAULT_URL, help="web app to check (default: %(default)s)"
    )
    parser.add_argument(
        "--artifacts",
        default=str(ARTIFACTS),
        help="folder for screenshots and reports, one subfolder per check (default: %(default)s)",
    )
    parser.add_argument(
        "--backend-python",
        help=f"Python with the backend's requirements; runs {MERGE_CHECK} too",
    )
    args = parser.parse_args()
    results = {}
    for name in CHECKS:
        passed = run(
            sys.executable, name, "--url", args.url, "--artifacts", str(Path(args.artifacts) / name)
        )
        results[name] = "PASS" if passed else "FAIL"
    if args.backend_python:
        env = {**os.environ, "PYTHONPATH": str(BACKEND)}
        results[MERGE_CHECK] = "PASS" if run(args.backend_python, MERGE_CHECK, env=env) else "FAIL"
    else:
        results[MERGE_CHECK] = "SKIP (no --backend-python)"
    print()
    for name, result in results.items():
        print(f"{name}: {result}")
    raise SystemExit("FAIL" in results.values())


if __name__ == "__main__":
    main()
