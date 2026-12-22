"""Maintenance notice shown in every open workbench before the server is updated.

Run it in the api container, before the update restarts the services:

    docker compose exec api python -m datasetui.maintenance on --minutes 20
    docker compose exec api python -m datasetui.maintenance off

``--waiting`` says instead that the update starts when the running jobs end;
``--message`` shows another text. The notice carries its own expiry, so one that
is never turned off does not stay.
"""

from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from datasetui.config import Settings

NOTICE_FILE = "maintenance-notice.json"
MAX_NOTICE_BYTES = 4096
MAX_MESSAGE_CHARACTERS = 300
DEFAULT_MESSAGE = (
    "서버 업데이트로 곧 DatasetUI가 1~2분 동안 응답하지 않습니다. "
    "편집 중인 내용을 저장해 주세요."
)
# --waiting: the update starts once the running jobs have ended.
WAITING_MESSAGE = (
    "실행 중인 작업이 모두 끝나면 서버를 업데이트합니다. 업데이트 중에는 "
    "DatasetUI가 1~2분 동안 응답하지 않습니다. 새로 시작한 작업이 있으면 "
    "업데이트가 그만큼 늦어집니다."
)


def read_notice(jobs_root: Path, *, now: datetime | None = None) -> dict[str, str] | None:
    """The current notice, or None when there is none, it expired or it is unreadable."""
    path = jobs_root / NOTICE_FILE
    try:
        if path.is_symlink() or path.stat().st_size > MAX_NOTICE_BYTES:
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
        message = value["message"]
        until = datetime.fromisoformat(value["until"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(message, str) or not message.strip() or until.tzinfo is None:
        return None
    if until <= (now or datetime.now(timezone.utc)):
        return None
    return {"message": message.strip()[:MAX_MESSAGE_CHARACTERS], "until": until.isoformat()}


def write_notice(
    jobs_root: Path,
    *,
    minutes: float,
    message: str = DEFAULT_MESSAGE,
    now: datetime | None = None,
) -> dict[str, str]:
    if not 0 < minutes <= 24 * 60:
        raise ValueError("notice minutes must be between 0 and 1440")
    text = message.strip()[:MAX_MESSAGE_CHARACTERS]
    if not text:
        raise ValueError("notice message is empty")
    until = (now or datetime.now(timezone.utc)) + timedelta(minutes=minutes)
    notice = {"message": text, "until": until.isoformat()}
    jobs_root.mkdir(parents=True, exist_ok=True)
    temporary = jobs_root / f".{NOTICE_FILE}.{os.getpid()}.tmp"
    temporary.write_text(json.dumps(notice, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, jobs_root / NOTICE_FILE)
    return notice


def clear_notice(jobs_root: Path) -> None:
    (jobs_root / NOTICE_FILE).unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m datasetui.maintenance")
    commands = parser.add_subparsers(dest="command", required=True)
    on = commands.add_parser("on", help="show the notice in every open workbench")
    on.add_argument("--minutes", type=float, default=20.0, help="expires after this long")
    text = on.add_mutually_exclusive_group()
    text.add_argument("--message", default=DEFAULT_MESSAGE)
    text.add_argument(
        "--waiting",
        dest="message",
        action="store_const",
        const=WAITING_MESSAGE,
        default=DEFAULT_MESSAGE,
        help="the update waits for running jobs before the restart",
    )
    commands.add_parser("off", help="remove the notice")
    arguments = parser.parse_args(argv)
    jobs_root = Settings.from_env().jobs_root
    if arguments.command == "on":
        notice = write_notice(jobs_root, minutes=arguments.minutes, message=arguments.message)
        print(f"maintenance notice on until {notice['until']}")
    else:
        clear_notice(jobs_root)
        print("maintenance notice off")


if __name__ == "__main__":
    main()
