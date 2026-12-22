"""The robot body switch of a dataset.

Checking "로봇 몸체 마스크 포함" shows the recording pose (the robot profile's default
angles) and the calibration button; "캘리브레이션 실행" posts the pose with a null
fingerprint (the page has none) and polls its job; on success a robot object (source
robot_body, protect, role by camera name) is saved in every camera's workspace
without further clicks; unchecking removes them again.
"""

import json
import re
import time
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import (
    argument_parser,
    dataset_row,
    frame_svg,
    launch,
    new_context,
    prepare,
    segmentation_page_fixture,
)


def main():
    args = argument_parser(__doc__, "segmentation_robot_body").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    calibration_id = "00000000-0000-0000-0000-000000000005"
    keys = ["observation.images.front", "observation.images.left", "observation.images.right"]
    roles = dict(zip(keys, ["head", "left_wrist", "right_wrist"]))
    posts, errors, blocked = [], [], []
    row = dataset_row(dataset, "sample-fixture", 2)
    workspaces = {
        key: dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[]) for key in keys
    }
    calibrations: list[dict] = []
    job_polls = {"count": 0}
    profile = dict(
        id="rby1m-v1.2-high-speed",
        label="RB-Y1 M v1.2 고속 그리퍼",
        state_dim=16,
        roles=["head", "left_wrist", "right_wrist"],
        default_torso_deg=[0, -29.75, 67.57, -15.38, 0, 10],
        default_head_deg=[0, 49],
        role_name_patterns=dict(
            head=["front", "head", "top"], left_wrist=["left"], right_wrist=["right"]
        ),
        role_sizes=dict(head=[640, 480], left_wrist=[480, 640], right_wrist=[480, 640]),
    )

    def calibration_row(status):
        return dict(
            id=calibration_id,
            profile_id=owner,
            dataset_id=dataset,
            dataset_name="sample-fixture",
            dataset_fingerprint="d" * 64,
            robot_profile_id=profile["id"],
            angles=dict(
                torso_deg=profile["default_torso_deg"], head_deg=profile["default_head_deg"]
            ),
            cameras=dict(head=keys[0], left_wrist=keys[1], right_wrist=keys[2]),
            status=status,
            scores=dict(
                head_iou_moved=0.52, left_wrist_iou_other_arm=0.7, right_wrist_iou_other_arm=0.6
            )
            if status == "succeeded"
            else None,
            record_sha256="e" * 64 if status == "succeeded" else None,
            error=None,
            created_at="2026-01-15T04:00:00Z",
            finished_at=None,
            job_status=status,
            progress=None,
        )

    def route_api(route):
        request = route.request
        url = urlsplit(request.url)
        path, query = url.path, parse_qs(url.query)
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        if data:
            posts.append((path, data))
        result = segmentation_page_fixture(path, row, [profile])
        if result is not None:
            pass
        elif path == "/api/v1/profiles":
            result = [dict(id=owner, name="테스트 사용자", archived_at=None)]
        elif path == "/api/v1/datasets":
            result = [row]
        elif path.endswith("/capabilities"):
            result = dict(configured=True, model="fixture", message="")
        elif path.endswith("/catalog"):
            result = dict(metadata_revision="b" * 64, total_episodes=2, video_keys=keys, fps=10)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset,
                episode_index=0,
                video_key=query["video_key"][0],
                length=10,
                fps=10,
            )
        elif path.endswith("/robot-body/profiles"):
            result = dict(profiles=[profile])
        elif path.endswith("/robot-body/calibrations") and data:
            assert data["robot_profile_id"] == profile["id"], data
            assert data["cameras"] == dict(
                head=keys[0], left_wrist=keys[1], right_wrist=keys[2]
            ), data
            assert (
                data["torso_deg"] == profile["default_torso_deg"]
                and data["head_deg"] == profile["default_head_deg"]
            ), data
            assert data["fingerprint"] is None, data  # the page has no fingerprint: null, not ""
            calibrations.append(calibration_row("running"))
            result = dict(
                id=calibration_id,
                kind="robot_body.calibrate",
                queue_name="gpu",
                status="queued",
                profile_id=owner,
                payload=data,
                result=None,
                error_code=None,
                error_message=None,
            )
        elif path.endswith("/robot-body/calibrations"):
            result = dict(
                calibrations=calibrations if "dataset_id" in query or calibrations else []
            )
        elif path.startswith("/api/v1/jobs/"):
            job_polls["count"] += 1
            done = job_polls["count"] >= 2
            if done and calibrations:
                calibrations[0] = calibration_row("succeeded")
            result = dict(
                id=calibration_id,
                kind="robot_body.calibrate",
                queue_name="gpu",
                status="succeeded" if done else "running",
                profile_id=owner,
                payload={},
                result=dict(calibration_id=calibration_id) if done else None,
                progress=dict(stage="lut", completed=3, total=10, unit="frames", elapsed_seconds=5),
                error_code=None,
                error_message=None,
            )
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif path.endswith("/frame"):
            route.fulfill(
                content_type="image/svg+xml",
                body=frame_svg(),
            )
            return
        elif path.endswith("/workspace"):
            key = data["video_key"] if data else query["video_key"][0]
            workspace = workspaces[key]
            if data:
                assert data["expected_revision"] == workspace["revision"], (data, workspace)
                workspace.update(revision=workspace["revision"] + 1, objects=data["objects"])
            result = workspace
        route.fulfill(
            content_type="application/json", body=json.dumps([] if result is None else result)
        )

    def wait_for(predicate, what, timeout=20.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return
            # Not time.sleep: route handlers only run while Playwright waits.
            page.wait_for_timeout(200)
        raise AssertionError(f"timed out waiting for {what}: {workspaces}")

    with sync_playwright() as p:
        browser = launch(p)
        context = new_context(browser, args.url, owner, route_api, blocked)
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda dialog: dialog.accept())
        page.goto(args.url + "/augment?dataset=" + dataset, wait_until="networkidle")
        bar = page.get_by_role("region", name="로봇 몸체 마스크")
        expect(bar).to_be_visible()
        switch = bar.get_by_role("checkbox")
        expect(switch).not_to_be_checked()
        # The switch is the only way to add a robot object.
        expect(page.get_by_role("button", name="+ 로봇 몸체 객체")).to_have_count(0)
        switch.check()
        expect(bar.get_by_label("torso 1")).to_have_value("-29.75")
        expect(bar.get_by_label("head 1")).to_have_value("49")
        # Angles and camera roles sit in the closed "고급" disclosure.
        bar.get_by_text("고급: 관절 각도 · 카메라 역할", exact=True).click()
        expect(bar.get_by_text("front → 머리", exact=False)).to_be_visible()
        run = bar.get_by_role("button", name="캘리브레이션 실행")
        expect(run).to_be_enabled()
        page.screenshot(path=str(out / "robot-bar.png"), full_page=True)
        run.click()
        expect(bar.get_by_text("캘리브레이션 완료", exact=False)).to_be_visible(timeout=20000)
        # The scores are a hint shown on hover or focus.
        bar.get_by_role("button", name="캘리브레이션 점수").focus()
        expect(bar.get_by_role("tooltip")).to_contain_text("IoU 머리 0.52")
        expect(bar.get_by_text("IoU 머리 0.52", exact=False)).to_be_visible()
        # Every camera gets its robot object without any further click
        wait_for(
            lambda: all(len(ws["objects"]) == 1 for ws in workspaces.values()),
            "robot objects in all workspaces",
        )
        for key, workspace in workspaces.items():
            [saved] = workspace["objects"]
            [prompt] = saved["prompts"]
            assert (
                saved["name"] == "로봇 몸체"
                and saved["target"] == "protect"
                and saved["corrections"] == []
            ), saved
            assert (
                prompt["source"] == "robot_body"
                and prompt["target"] == "protect"
                and prompt["text"] == ""
            ), prompt
            assert prompt["robot"] == dict(
                profile_id=profile["id"], role=roles[key], calibration_id=calibration_id
            ), prompt
        for key in keys:
            # One camera at a time: each camera is a tab of step 1.
            label = key.split(".")[-1]
            page.get_by_role("tablist", name="카메라").get_by_role(
                "tab", name=re.compile(f"^{label}")
            ).click()
            editor = page.get_by_role("tabpanel", name=f"{label} 카메라 설정")
            expect(editor.get_by_role("button", name="로봇 몸체 · 상태 기반")).to_be_visible(
                timeout=10000
            )
        page.screenshot(path=str(out / "robot-saved.png"), full_page=True)
        # Unchecking removes them (the confirm dialog is accepted above).
        switch.uncheck()
        wait_for(
            lambda: all(len(ws["objects"]) == 0 for ws in workspaces.values()),
            "robot objects removed",
        )
        for key in keys:
            label = key.split(".")[-1]
            page.get_by_role("tablist", name="카메라").get_by_role(
                "tab", name=re.compile(f"^{label}")
            ).click()
            editor = page.get_by_role("tabpanel", name=f"{label} 카메라 설정")
            expect(editor.get_by_role("button", name="로봇 몸체 · 상태 기반")).to_have_count(
                0, timeout=10000
            )
        assert not errors, errors
        assert not blocked, blocked
        browser.close()
    print(
        "PASS: calibration posted and polled, robot objects saved in every camera and removed again"
    )


if __name__ == "__main__":
    main()
