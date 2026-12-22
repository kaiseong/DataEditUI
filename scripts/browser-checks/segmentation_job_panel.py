"""With an unsaved object edit, the rail's job panel and job notices never open the leave
dialog; their links and the rest of the page do."""

import json
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import argument_parser, frame_svg, launch, new_context, prepare

OWNER = "00000000-0000-0000-0000-000000000001"
OTHER = "00000000-0000-0000-0000-000000000009"
DATASET = "00000000-0000-0000-0000-000000000002"
KEY = "observation.images.top"
# Jobs of the fixture; the first eight characters are what a job card's link shows.
RUNNING = "a1000000-0000-4000-8000-000000000001"  # mine, stays running (cancel control)
ENDS_OK = "b2000000-0000-4000-8000-000000000002"  # mine, running until end() makes it succeed
ENDS_FAILED = "c3000000-0000-4000-8000-000000000003"  # mine, running until end() makes it fail
QUEUED = "d4000000-0000-4000-8000-000000000004"  # someone else's, queued
DONE = "e5000000-0000-4000-8000-000000000005"  # someone else's, finished earlier

# Counts every leave dialog ever put on the page (also one that is gone again).
WATCH_LEAVE_DIALOG = """
window.__leaveDialogs = 0;
new MutationObserver((records) => {
  for (const record of records)
    for (const node of record.addedNodes)
      if (node.nodeType === 1 && (node.matches('dialog.segmentation-leave-dialog')
          || node.querySelector('dialog.segmentation-leave-dialog')))
        window.__leaveDialogs += 1;
}).observe(document, { childList: true, subtree: true });
"""


def iso(moment):
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


class Fixture:
    """One scenario's server: two profiles, one dataset, an empty workspace and a job table."""

    def __init__(self):
        now = datetime.now(timezone.utc)
        self.stamp = iso(now - timedelta(minutes=5))
        self.requests = []  # (method, path, JSON body or None)
        self.unknown = set()
        self.hold_saves = False  # keep an object save unanswered until release_saves()
        self.held_saves = []
        self.workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
        self.dataset = dict(
            id=DATASET,
            storage_area="raw",
            relative_path="sample-fixture",
            name="sample-fixture",
            codebase_version="v3.0",
            readiness="ready",
            robot_type=None,
            total_episodes=2,
            total_frames=20,
            total_tasks=1,
            fps=10,
            fingerprint="a" * 64,
            scan_error=None,
            first_seen_at=self.stamp,
            last_seen_at=self.stamp,
            available=True,
        )
        self.jobs = {}
        progress = dict(stage="write", completed=3, total=10, unit="episodes", elapsed_seconds=40)
        self.job(
            RUNNING,
            "datasets.merge",
            "running",
            OWNER,
            now - timedelta(seconds=50),
            payload=dict(output_name="merged-fixture"),
            progress=progress,
        )
        self.job(
            ENDS_OK,
            "datasets.validate",
            "running",
            OWNER,
            now - timedelta(seconds=40),
            payload=dict(dataset_id=DATASET, mode="quick"),
            dataset_name="sample-fixture",
        )
        self.job(
            ENDS_FAILED,
            "curation.materialize",
            "running",
            OWNER,
            now - timedelta(seconds=30),
            payload=dict(output_name="curated-fixture"),
        )
        self.job(
            QUEUED,
            "datasets.upload_hf",
            "queued",
            OTHER,
            now - timedelta(seconds=20),
            payload=dict(repo_name="upload-fixture"),
            queue_name="io",
            queue_position=1,
        )
        self.job(
            DONE,
            "datasets.scan",
            "succeeded",
            OTHER,
            now - timedelta(minutes=4),
            finished_at=iso(now - timedelta(minutes=3)),
            result={},
        )

    def job(self, identifier, kind, status, profile, created, **more):
        """A row as the server's Job model sends it (src/lib/api-schema.ts)."""
        self.jobs[identifier] = (
            dict(
                id=identifier,
                kind=kind,
                queue_name="cpu",
                status=status,
                profile_id=profile,
                payload={},
                result=None,
                result_detail="summary",
                progress=None,
                error_code=None,
                error_message=None,
                idempotency_key=f"fixture-{identifier}",
                rq_job_id=None,
                created_at=iso(created),
                enqueued_at=iso(created),
                started_at=None if status == "queued" else iso(created),
                finished_at=None,
                cancellation_requested=False,
                cancellation_requested_at=None,
                cancellation_guarded_at=None,
                validation_job_id=None,
                wait_reason=None,
                queue_position=None,
                profile_name="테스트 사용자" if profile == OWNER else "다른 사용자",
                attempt=0 if status == "queued" else 1,
                acknowledged_at=None,
                dataset_name=None,
                batch_summary=None,
                queue_ahead=None,
            )
            | more
        )

    def end(self, identifier, status):
        """The job ends: the next poll lists it as ended."""
        failed = status == "failed"
        self.jobs[identifier].update(
            status=status,
            finished_at=iso(datetime.now(timezone.utc)),
            result=None if failed else dict(passed=True, mode="quick", checked_episodes=2),
            error_code="fixture_failure" if failed else None,
            error_message="fixture failure" if failed else None,
        )

    def list_jobs(self, query):
        rows = sorted(self.jobs.values(), key=lambda row: row["created_at"], reverse=True)

        def first(name):
            return query.get(name, [""])[0]

        if first("active_only") == "true":
            rows = [row for row in rows if row["status"] in ("queued", "running")]
        if first("profile_id"):
            rows = [row for row in rows if row["profile_id"] == first("profile_id")]
        if "kind" in query:
            rows = [row for row in rows if row["kind"] in query["kind"]]
        if "exclude_kind" in query:
            rows = [row for row in rows if row["kind"] not in query["exclude_kind"]]
        if first("status"):
            rows = [row for row in rows if row["status"] == first("status")]
        if first("needs_attention") == "true":
            rows = [
                row
                for row in rows
                if row["status"] in ("failed", "interrupted") and not row["acknowledged_at"]
            ]
        if first("dataset_id"):
            rows = [row for row in rows if row["payload"].get("dataset_id") == first("dataset_id")]
        if first("q"):
            rows = [row for row in rows if first("q") in row["id"]]
        offset = int(first("offset") or 0)
        return rows[offset : offset + int(first("limit") or 100)]

    def save(self, route, data):
        self.workspace.update(revision=self.workspace["revision"] + 1, objects=data["objects"])
        route.fulfill(content_type="application/json", body=json.dumps(self.workspace))

    def release_saves(self):
        self.hold_saves = False
        while self.held_saves:
            self.save(*self.held_saves.pop(0))

    def sent(self, method, suffix):
        return [
            body for verb, path, body in self.requests if verb == method and path.endswith(suffix)
        ]

    def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        path, query = url.path, parse_qs(url.query)
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        self.requests.append((request.method, path, data))
        result = []
        if path == "/api/v1/profiles":
            result = [
                dict(
                    id=identifier,
                    name=name,
                    created_at=self.stamp,
                    updated_at=self.stamp,
                    archived_at=None,
                )
                for identifier, name in ((OWNER, "테스트 사용자"), (OTHER, "다른 사용자"))
            ]
        elif path == "/api/v1/datasets":
            result = [self.dataset]
        elif path == f"/api/v1/datasets/{DATASET}":
            result = self.dataset
        elif path == "/api/v1/system/health":
            result = dict(
                ok=True, service="fixture", database="ok", queue="ok", schema_versions=[1]
            )
        elif path == "/api/v1/system/resources":
            result = dict(
                enabled=True,
                healthy=True,
                sampled_at=self.stamp,
                cpu_available_percent=80.0,
                memory_available_percent=70.0,
                iowait_percent=0.5,
                active_jobs=3,
                max_parallel_jobs=3,
                queued_jobs=1,
                reserved_worker_slots=0,
                managed_running_jobs=3,
                minimum_available_percent=30,
                decision="limit",
                message="fixture",
            )
        elif path == "/api/v1/jobs":
            result = self.list_jobs(query)
        elif path.startswith("/api/v1/jobs/") and path.endswith("/cancel"):
            result = self.jobs[path.split("/")[4]]
            result.update(cancellation_requested=True, cancellation_requested_at=self.stamp)
        elif path.startswith("/api/v1/jobs/") and path.endswith("/events"):
            result = []
        elif path.startswith("/api/v1/jobs/"):
            result = self.jobs[path.split("/")[4]]
        elif path.endswith("/capabilities"):
            result = dict(configured=True, model="fixture", message="")
        elif path.endswith("/catalog"):
            result = dict(metadata_revision="b" * 64, total_episodes=2, video_keys=[KEY], fps=10)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=DATASET,
                episode_index=0,
                video_key=KEY,
                length=10,
                fps=10,
            )
        elif path.endswith("/frame"):
            route.fulfill(content_type="image/svg+xml", body=frame_svg())
            return
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif path.endswith("/coverage"):
            result = dict(dataset_id=DATASET, video_keys={})
        elif path.endswith("/activity"):
            result = dict(profiles=[])
        elif path.endswith("/robot-body/profiles"):
            result = dict(profiles=[])
        elif path.endswith("/workspace/impact"):
            result = dict(approved_previews=0, approved_items=0, batches=0, preview_matches=None)
        elif path.endswith("/workspace") and data:
            if self.hold_saves:
                self.held_saves.append((route, data))
            else:
                self.save(route, data)
            return
        elif path.endswith("/workspace"):
            result = self.workspace
        else:
            self.unknown.add(f"{request.method} {path}")
        route.fulfill(content_type="application/json", body=json.dumps(result))


def main():
    parser = argument_parser(__doc__, "segmentation_job_panel")
    parser.add_argument(
        "--only", default="", help="comma-separated scenario names, e.g. cancel_job,keyboard"
    )
    args = parser.parse_args()
    out = prepare(args)
    start = f"{args.url}/augment?dataset={DATASET}"

    def shot(page, name):
        page.screenshot(path=str(out / f"{name}.png"))

    def summary(page):
        return page.locator(".workbench-job-dock__summary")

    def panel(page):
        return page.locator("#team-job-details")

    def leave(page):
        return page.locator("dialog.segmentation-leave-dialog")

    def card(page, identifier):
        """The panel's card of one job (its record link names the job)."""
        return (
            panel(page)
            .locator("section.generic-job-progress")
            .filter(has=page.locator(f'a[href="/jobs?q={identifier}"]'))
        )

    def leave_dialogs(page):
        return page.evaluate("window.__leaveDialogs")

    def no_leave_dialog(page, before, what):
        """Nothing asked about the edit: no leave dialog now, none since `before`."""
        page.wait_for_timeout(300)
        expect(leave(page), f"{what}: a leave dialog is open").to_have_count(0)
        seen = leave_dialogs(page)
        assert (
            seen == before
        ), f"{what}: a leave dialog opened ({seen - before} since the step began)"

    def asked(page, before, what):
        """The leave dialog is open, once more than `before`, with its three choices."""
        expect(leave(page), f"{what}: the leave dialog did not open").to_be_visible()
        expect(leave(page).get_by_role("heading", name="저장하지 않은 객체 편집")).to_be_visible()
        for name in ("저장하고 계속", "저장하지 않고 계속", "머물기"):
            expect(leave(page).get_by_role("button", name=name, exact=True)).to_be_visible()
        seen = leave_dialogs(page)
        assert seen == before + 1, f"{what}: {seen - before} leave dialogs opened, expected 1"

    def stay(page, url, what):
        leave(page).get_by_role("button", name="머물기", exact=True).click()
        expect(leave(page), f"{what}: the leave dialog stayed after 머물기").to_have_count(0)
        assert page.url == url, f"{what}: the address changed after 머물기: {page.url}"

    def unsaved(page, fixture, what):
        """The edit is still on screen and not saved."""
        expect(
            page.locator("[data-object-editor] .segmentation-point"),
            f"{what}: the unsaved point is gone",
        ).to_have_count(1)
        assert not fixture.sent("PUT", "/workspace"), f"{what}: the object was saved"
        assert page.evaluate(
            "Object.keys(localStorage).some(key => key.startsWith('datasetui.segmentation.edit.'))"
        ), f"{what}: no unsaved edit is kept in this browser"

    def open_editor(page, dirty=True):
        """The segmentation screen with the job summary loaded; `dirty` adds an unsaved point."""
        page.goto(start, wait_until="networkidle")
        editor = page.locator("[data-object-editor]")
        expect(editor, "the object editor did not open").to_have_count(1)
        # The counts are the button's live line; a second line may name the running job.
        expect(
            summary(page).locator('[aria-live="polite"]'), "the rail's job summary"
        ).to_have_text("작업 실행 3 · 대기 1")
        if not dirty:
            return page.url
        editor.get_by_role("tab", name="Labeling", exact=True).click()
        image = editor.locator('img[alt^="sample-fixture Episode 0"]')
        expect(image).to_be_visible()
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.4, box["y"] + box["height"] * 0.5)
        expect(editor.locator(".segmentation-point"), "the unsaved point").to_have_count(1)
        expect(editor.get_by_role("button", name="되돌리기", exact=True)).to_be_enabled()
        # The address settles (step and camera are written to it) before it is compared.
        page.wait_for_timeout(400)
        return page.url

    def panel_opened(page, how):
        """The panel is open, and it was not the leave dialog that came instead."""
        expect(panel(page).or_(leave(page)).first, f"{how} did nothing").to_be_visible()
        assert leave(page).count() == 0, f"{how} opened the leave dialog, not the job panel"
        expect(panel(page), f"{how} did not open the job panel").to_be_visible()

    def open_panel(page):
        summary(page).click()
        panel_opened(page, "the summary button")

    def summary_opens_panel(page, fixture, dialogs):
        """dirty: the summary button opens the panel, no leave dialog"""
        open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        expect(summary(page)).to_have_attribute("aria-expanded", "true")
        expect(card(page, RUNNING).get_by_role("heading", name="데이터셋 합치기")).to_be_visible()
        expect(card(page, QUEUED).get_by_text("사용자: 다른 사용자")).to_be_visible()
        no_leave_dialog(page, before, "opening the job panel")
        shot(page, "summary_opens_panel")
        unsaved(page, fixture, "after opening the job panel")

    def close_panel(page, fixture, dialogs):
        """dirty: the panel's 닫기 (×) and the summary button close it, no leave dialog"""
        open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        panel(page).get_by_role("button", name="닫기", exact=True).click()
        expect(panel(page), "닫기 did not close the panel").to_have_count(0)
        expect(summary(page)).to_be_focused()
        shot(page, "close_panel")
        open_panel(page)
        summary(page).click()
        expect(panel(page), "the summary button did not close the panel").to_have_count(0)
        no_leave_dialog(page, before, "closing the job panel")
        unsaved(page, fixture, "after closing the job panel")

    def cancel_job(page, fixture, dialogs):
        """dirty: a job's cancel control asks its own question, no leave dialog"""
        open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        mine = card(page, RUNNING)
        expect(card(page, QUEUED).get_by_role("button", name=re.compile("취소"))).to_have_count(0)
        mine.get_by_role("button", name="실행 작업 취소", exact=True).click()
        confirm = mine.locator(".job-cancel-control__confirm")
        expect(confirm, "the cancel control did not ask its own question").to_be_visible()
        expect(confirm).to_contain_text("실행 중인 작업에 안전한 중단을 요청할까요?")
        no_leave_dialog(page, before, "pressing 실행 작업 취소")
        confirm.scroll_into_view_if_needed()
        shot(page, "cancel_job-question")
        confirm.get_by_role("button", name="유지", exact=True).click()
        expect(confirm, "유지 did not close the cancel question").to_have_count(0)
        no_leave_dialog(page, before, "pressing 유지")
        assert not fixture.sent("POST", "/cancel"), "유지 sent a cancel request"
        mine.get_by_role("button", name="실행 작업 취소", exact=True).click()
        confirm.get_by_role("button", name="취소하기", exact=True).click()
        expect(mine.get_by_text("취소 요청 중"), "the cancel request did not show").to_be_visible()
        no_leave_dialog(page, before, "pressing 취소하기")
        shot(page, "cancel_job")
        cancels = [
            path
            for verb, path, _ in fixture.requests
            if verb == "POST" and path.endswith("/cancel")
        ]
        assert cancels == [f"/api/v1/jobs/{RUNNING}/cancel"], cancels
        assert fixture.sent("POST", "/cancel") == [dict(profile_id=OWNER)], fixture.sent(
            "POST", "/cancel"
        )
        expect(panel(page)).to_be_visible()
        unsaved(page, fixture, "after cancelling a job")

    def panel_link_stay(page, fixture, dialogs):
        """dirty: a link in the panel asks; 머물기 keeps the address, the open panel and the edit"""
        url = open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        link = card(page, RUNNING).get_by_role("link", name="작업 a1000000 기록 보기")
        expect(link).to_have_attribute("href", f"/jobs?q={RUNNING}")
        link.click()
        asked(page, before, "a job record link in the panel")
        expect(panel(page), "the panel closed while the question is open").to_be_visible()
        assert page.url == url, f"the address changed before the answer: {page.url}"
        shot(page, "panel_link_stay-question")
        stay(page, url, "a job record link in the panel")
        page.wait_for_timeout(300)
        expect(panel(page), "the panel closed after 머물기").to_be_visible()
        shot(page, "panel_link_stay")
        expect(link).to_be_visible()
        unsaved(page, fixture, "after 머물기")
        # Still unsaved for the guard too: a rail link asks again.
        page.get_by_role("link", name="라이브러리").click()
        asked(page, before + 1, "the rail's 라이브러리 link after 머물기")
        stay(page, url, "the rail's 라이브러리 link after 머물기")

    def panel_link_discard(page, fixture, dialogs):
        """dirty: a link in the panel, then 저장하지 않고 계속, goes there in the same page"""
        url = open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        page.evaluate("window.__sameDocument = 'kept'")
        documents = []
        page.on(
            "request",
            lambda request: documents.append(request.url)
            if request.resource_type == "document"
            else None,
        )
        card(page, RUNNING).get_by_role("link", name="작업 a1000000 기록 보기").click()
        asked(page, before, "a job record link in the panel")
        assert page.url == url, f"the address changed before the answer: {page.url}"
        leave(page).get_by_role("button", name="저장하지 않고 계속", exact=True).click()
        expect(page, "저장하지 않고 계속 did not go to the link").to_have_url(
            f"{args.url}/jobs?q={RUNNING}"
        )
        expect(page.get_by_role("heading", name="작업 기록", level=1)).to_be_visible()
        expect(leave(page)).to_have_count(0)
        expect(panel(page), "the panel stayed open on the new page").to_have_count(0)
        assert page.evaluate("window.__sameDocument") == "kept", "the browser loaded a new page"
        assert not documents, f"the browser requested a document: {documents}"
        assert not dialogs, f"the browser asked about leaving the page: {dialogs}"
        assert not fixture.sent("PUT", "/workspace"), "저장하지 않고 계속 saved the object"
        shot(page, "panel_link_discard")
        assert page.evaluate(
            "Object.keys(localStorage).some(key => key.startsWith('datasetui.segmentation.edit.'))"
        ), "the unsaved edit was not kept in this browser"

    def job_notices(page, fixture, dialogs):
        """dirty: a job notice's 알림 닫기 (×) just closes it; its link asks, then goes there"""
        url = open_editor(page)
        before = leave_dialogs(page)
        fixture.end(ENDS_OK, "succeeded")
        fixture.end(ENDS_FAILED, "failed")
        notices = page.locator(".job-notices .job-notice")
        expect(notices, "the notices of the two ended jobs").to_have_count(2, timeout=15000)
        done = notices.filter(has_text="데이터셋 검증 완료")
        failed = notices.filter(has_text="선별·가공 데이터셋 생성 실패")
        expect(done).to_have_count(1)
        expect(failed).to_have_count(1)
        no_leave_dialog(page, before, "a job notice appearing")
        page.screenshot(path=str(out / "job_notices-notices.png"))
        done.get_by_role("button", name="알림 닫기", exact=True).click()
        expect(done, "알림 닫기 did not remove the notice").to_have_count(0)
        expect(notices).to_have_count(1)
        no_leave_dialog(page, before, "pressing 알림 닫기")
        unsaved(page, fixture, "after 알림 닫기")
        link = failed.get_by_role("link", name="작업 기록에서 원인 확인")
        expect(link).to_have_attribute("href", "/jobs?filter=attention")
        link.click()
        asked(page, before, "a job notice's link")
        shot(page, "job_notices-question")
        stay(page, url, "a job notice's link")
        expect(failed, "the notice went away although the user stayed").to_have_count(1)
        unsaved(page, fixture, "after 머물기 on a notice's link")
        page.evaluate("window.__sameDocument = 'kept'")
        link.click()
        asked(page, before + 1, "a job notice's link, second time")
        leave(page).get_by_role("button", name="저장하지 않고 계속", exact=True).click()
        expect(page, "저장하지 않고 계속 did not go to the notice's link").to_have_url(
            f"{args.url}/jobs?filter=attention"
        )
        expect(notices, "the followed notice stayed").to_have_count(0)
        assert page.evaluate("window.__sameDocument") == "kept", "the browser loaded a new page"
        assert not dialogs, f"the browser asked about leaving the page: {dialogs}"
        shot(page, "job_notices")

    def rail_link(page, fixture, dialogs):
        """dirty: a rail navigation link (라이브러리) asks"""
        url = open_editor(page)
        before = leave_dialogs(page)
        page.get_by_role("navigation", name="주 탐색").get_by_role(
            "link", name="라이브러리"
        ).click()
        asked(page, before, "the rail's 라이브러리 link")
        shot(page, "rail_link")
        stay(page, url, "the rail's 라이브러리 link")
        unsaved(page, fixture, "after 머물기")

    def rail_user_button(page, fixture, dialogs):
        """dirty: a button outside the editor and the job parts (the rail's user button) asks"""
        url = open_editor(page)
        before = leave_dialogs(page)
        page.locator("button.profile-trigger").click()
        asked(page, before, "the rail's user button")
        expect(
            page.get_by_role("heading", name="누가 작업하나요?"),
            "the user dialog opened before the answer",
        ).to_be_hidden()
        shot(page, "rail_user_button")
        stay(page, url, "the rail's user button")
        expect(page.get_by_role("heading", name="누가 작업하나요?")).to_be_hidden()
        unsaved(page, fixture, "after 머물기")

    def without_attribute(page, fixture, dialogs):
        """dirty: without the dock's data-keeps-object-edit attribute the summary button asks"""
        url = open_editor(page)
        before = leave_dialogs(page)
        dock = page.locator(".workbench-job-dock")
        expect(dock).to_have_attribute("data-keeps-object-edit", "buttons")
        dock.evaluate("dock => dock.removeAttribute('data-keeps-object-edit')")
        summary(page).click()
        asked(page, before, "the summary button without the attribute")
        expect(panel(page), "the panel opened although the click was held").to_have_count(0)
        shot(page, "without_attribute")
        stay(page, url, "the summary button without the attribute")
        dock.evaluate("dock => dock.setAttribute('data-keeps-object-edit', 'buttons')")
        open_panel(page)
        no_leave_dialog(page, before + 1, "the summary button with the attribute back")

    def keyboard(page, fixture, dialogs):
        """dirty, keyboard: Enter opens the panel, Escape closes it, no leave dialog"""
        open_editor(page)
        before = leave_dialogs(page)
        summary(page).focus()
        expect(summary(page)).to_be_focused()
        page.keyboard.press("Enter")
        panel_opened(page, "Enter on the summary button")
        expect(panel(page).get_by_role("button", name="닫기", exact=True)).to_be_focused()
        no_leave_dialog(page, before, "Enter on the summary button")
        shot(page, "keyboard")
        page.keyboard.press("Escape")
        expect(panel(page), "Escape did not close the panel").to_have_count(0)
        expect(summary(page)).to_be_focused()
        page.keyboard.press("Space")
        panel_opened(page, "Space on the summary button")
        page.keyboard.press("Enter")  # on 닫기, which has the focus
        expect(panel(page), "Enter on 닫기 did not close the panel").to_have_count(0)
        no_leave_dialog(page, before, "the keyboard on the job panel")
        unsaved(page, fixture, "after the keyboard round")

    def nothing_unsaved(page, fixture, dialogs):
        """no unsaved edit: the summary opens the panel and a panel link goes there, nothing asks"""
        open_editor(page, dirty=False)
        before = leave_dialogs(page)
        open_panel(page)
        page.evaluate("window.__sameDocument = 'kept'")
        card(page, RUNNING).get_by_role("link", name="작업 a1000000 기록 보기").click()
        expect(page, "the panel link did not navigate").to_have_url(f"{args.url}/jobs?q={RUNNING}")
        expect(page.get_by_role("heading", name="작업 기록", level=1)).to_be_visible()
        assert page.evaluate("window.__sameDocument") == "kept", "the browser loaded a new page"
        assert leave_dialogs(page) == before, "a leave dialog opened without an unsaved edit"
        expect(leave(page)).to_have_count(0)
        assert not dialogs, f"the browser asked about leaving the page: {dialogs}"
        shot(page, "nothing_unsaved")

    def panel_link_save(page, fixture, dialogs):
        """dirty: a link in the panel, then 저장하고 계속, saves the object and goes there"""
        url = open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        page.evaluate("window.__sameDocument = 'kept'")
        card(page, RUNNING).get_by_role("link", name="작업 a1000000 기록 보기").click()
        asked(page, before, "a job record link in the panel")
        assert page.url == url, f"the address changed before the answer: {page.url}"
        leave(page).get_by_role("button", name="저장하고 계속", exact=True).click()
        expect(page, "저장하고 계속 did not go to the link").to_have_url(
            f"{args.url}/jobs?q={RUNNING}"
        )
        saves = fixture.sent("PUT", "/workspace")
        assert len(saves) == 1 and len(saves[0]["objects"]) == 1, f"object saves: {saves}"
        assert page.evaluate("window.__sameDocument") == "kept", "the browser loaded a new page"
        assert not dialogs, f"the browser asked about leaving the page: {dialogs}"
        shot(page, "panel_link_save")

    def save_running(page, fixture, dialogs):
        """an object save is running: the summary opens the panel; a rail link waits for the save"""
        url = open_editor(page)
        before = leave_dialogs(page)
        editor = page.locator("[data-object-editor]")
        fixture.hold_saves = True
        editor.get_by_role("button", name="저장", exact=True).click()
        for _ in range(100):
            if fixture.held_saves:
                break
            page.wait_for_timeout(50)
        assert fixture.held_saves, "the object save did not reach the server"
        open_panel(page)
        no_leave_dialog(page, before, "opening the job panel while an object save runs")
        shot(page, "save_running")
        # The guard is on meanwhile: a rail link is held until the save is through.
        page.get_by_role("navigation", name="주 탐색").get_by_role(
            "link", name="라이브러리"
        ).click()
        expect(
            leave(page).get_by_role("heading", name="객체 저장 중"),
            "a rail link was not held while the save runs",
        ).to_be_visible()
        leave(page).get_by_role("button", name="머물기", exact=True).click()
        expect(leave(page)).to_have_count(0)
        assert page.url == url, f"the address changed: {page.url}"
        fixture.release_saves()
        expect(
            editor.get_by_role("group", name="저장된 객체 선택")
            .get_by_role("button")
            .filter(has_not_text="+ 객체 추가"),
            "the object was not saved",
        ).to_have_count(1)
        assert fixture.workspace["revision"] == 1, fixture.workspace

    def escape_keeps_panel(page, fixture, dialogs):
        """dirty: Escape answers a panel link's question like 머물기 and leaves the panel open"""
        url = open_editor(page)
        before = leave_dialogs(page)
        open_panel(page)
        link = card(page, RUNNING).get_by_role("link", name="작업 a1000000 기록 보기")
        link.click()
        asked(page, before, "a job record link in the panel")
        page.keyboard.press("Escape")
        expect(leave(page), "Escape did not close the leave dialog").to_have_count(0)
        page.wait_for_timeout(300)
        assert page.url == url, f"the address changed after Escape: {page.url}"
        expect(panel(page), "Escape on the question closed the job panel too").to_be_visible()
        expect(link).to_be_visible()
        shot(page, "escape_keeps_panel")
        unsaved(page, fixture, "after Escape")
        # Escape with only the panel open still closes the panel.
        panel(page).get_by_role("button", name="닫기", exact=True).focus()
        page.keyboard.press("Escape")
        expect(panel(page), "Escape did not close the panel").to_have_count(0)
        no_leave_dialog(page, before + 1, "Escape on the job panel")

    def narrow_window(page, fixture, dialogs):
        """dirty, narrow window: the drawer and its job summary ask nothing; its links ask"""
        url = open_editor(page)
        page.set_viewport_size({"width": 390, "height": 844})
        rail = page.locator("#workbench-rail")
        expect(rail, "the rail is not a closed drawer at 390 px").to_have_attribute(
            "data-open", "false"
        )
        before = leave_dialogs(page)
        topbar = page.locator(".workbench-topbar")
        topbar.get_by_role("button", name="메뉴 열기", exact=True).click()
        page.wait_for_timeout(300)
        assert leave(page).count() == 0, "메뉴 열기 opened the leave dialog, not the drawer"
        expect(rail, "메뉴 열기 did not open the drawer").to_have_attribute("data-open", "true")
        open_panel(page)
        no_leave_dialog(page, before, "메뉴 열기 and the summary button in the drawer")
        shot(page, "narrow_window")
        panel(page).get_by_role("button", name="닫기", exact=True).click()
        expect(panel(page)).to_have_count(0)
        rail.get_by_role("button", name="메뉴 닫기", exact=True).click()
        expect(rail, "the drawer's 메뉴 닫기 did not close it").to_have_attribute(
            "data-open", "false"
        )
        topbar.get_by_role("button", name="메뉴 열기", exact=True).click()
        expect(rail).to_have_attribute("data-open", "true")
        # The part of the backdrop the drawer does not cover: its right edge.
        box = page.locator(".workbench-rail__backdrop").bounding_box()
        page.mouse.click(box["x"] + box["width"] - 5, box["y"] + box["height"] / 2)
        expect(rail, "the backdrop did not close the drawer").to_have_attribute(
            "data-open", "false"
        )
        no_leave_dialog(page, before, "closing the drawer")
        unsaved(page, fixture, "after the drawer round")
        # A link in the drawer still leaves the page: it asks.
        topbar.get_by_role("button", name="메뉴 열기", exact=True).click()
        rail.get_by_role("link", name="라이브러리").click()
        asked(page, before, "the drawer's 라이브러리 link")
        stay(page, url, "the drawer's 라이브러리 link")

    scenarios = [
        summary_opens_panel,
        close_panel,
        cancel_job,
        panel_link_stay,
        panel_link_discard,
        job_notices,
        rail_link,
        rail_user_button,
        without_attribute,
        keyboard,
        nothing_unsaved,
        panel_link_save,
        save_running,
        escape_keeps_panel,
        narrow_window,
    ]
    wanted = {name.strip() for name in args.only.split(",") if name.strip()}
    report = []
    with sync_playwright() as p:
        browser = launch(p)
        for run in scenarios:
            name = run.__name__
            if wanted and name not in wanted:
                continue
            fixture, errors, dialogs = Fixture(), [], []
            blocked = []
            context = new_context(browser, args.url, OWNER, fixture.route, blocked)
            context.add_init_script(WATCH_LEAVE_DIALOG)
            page = context.new_page()
            page.on("pageerror", lambda error, errors=errors: errors.append(str(error)))

            def on_dialog(dialog, dialogs=dialogs):
                # A browser dialog (beforeunload, confirm): recorded, then let through.
                dialogs.append(f"{dialog.type}: {dialog.message}")
                dialog.accept()

            page.on("dialog", on_dialog)
            failure = None
            try:
                run(page, fixture, dialogs)
                assert not errors, f"page errors: {errors}"
                assert not dialogs, f"browser dialogs: {dialogs}"
                assert not blocked, f"requests to other origins: {blocked}"
            except Exception as error:  # every scenario runs; the failures are listed at the end
                failure = str(error).strip().splitlines()[0] if str(error).strip() else repr(error)
                (out / f"{name}-failure.txt").write_text(f"{error}\n\nurl: {page.url}\n")
            try:
                page.screenshot(path=str(out / f"{name}-end.png"))
            except Exception as error:
                failure = failure or f"screenshot failed: {error}"
            report.append(
                dict(
                    id=name,
                    expectation=run.__doc__,
                    passed=failure is None,
                    failure=failure,
                    page_errors=errors,
                    browser_dialogs=dialogs,
                    final_url=page.url,
                    unanswered_requests=sorted(fixture.unknown),
                )
            )
            print(
                f"{'PASS' if failure is None else 'FAIL'} {name}: {run.__doc__}"
                + (f"\n     {failure}" if failure else ""),
                flush=True,
            )
            context.close()
        browser.close()
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    failed = [row["id"] for row in report if not row["passed"]]
    if failed:
        raise SystemExit(f"FAIL: {', '.join(failed)} (see {out})")
    print(
        f"PASS: {len(report)} scenarios: the job panel and job notices never ask about an unsaved "
        "object edit; their links, the rail's links and other buttons do"
    )


if __name__ == "__main__":
    main()
