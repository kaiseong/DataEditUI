"""Steps 1-3 of /augment, from the first hint to the dataset export.

 hints on the frame (normalized points, Box, brush radius),
template save, batch preparation, review and approval of each episode, an output
change that revokes an approval and re-renders from the saved masks, the dataset
export, a phone width, and a server without GPU inference.
"""

from __future__ import annotations

import json
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import (
    PNG,
    argument_parser,
    dataset_row,
    frame_svg,
    launch,
    new_context,
    prepare,
    segmentation_page_fixture,
)


def main():
    args = argument_parser(__doc__, "segmentation_workflow").parse_args()
    output = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset_id = "00000000-0000-0000-0000-000000000002"
    key = "observation.images.top"
    stamp = "2026-01-15T00:00:00Z"
    row = dataset_row(dataset_id, "plug-fixture", 2)
    templates, batches, jobs, previews, posts, errors, blocked = [], [], {}, {}, [], [], []
    workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
    state = dict(configured=True, frame_height=480)
    frame_episodes = set()

    def preview_result(identifier):
        return dict(
            preview_id=identifier,
            recipe_hash=identifier + "hash",
            fingerprint="f" * 64,
            frame_count=10,
            model="fixture",
            selection_required=False,
            review_signals=[{"frame_index": 4, "reason": "abrupt_area_change"}],
            review_blocked=False,
            candidates=[],
        )

    def job(identifier, kind, result):
        value = dict(
            id=identifier,
            kind=kind,
            status="succeeded",
            profile_id=owner,
            profile_name="검증 사용자",
            queue_name="gpu",
            payload={},
            result=result,
            progress=None,
            error_code=None,
            error_message=None,
            created_at=stamp,
            enqueued_at=stamp,
            started_at=stamp,
            finished_at=stamp,
            cancellation_requested=False,
            queue_position=None,
        )
        jobs[identifier] = value
        return value

    def preview_job(identifier, spec):
        result = preview_result(identifier)
        previews[identifier] = dict(spec=spec, result=result)
        return job(identifier, "segmentation.preview", result)

    def prepare_batch(data):
        camera = next(t for t in templates if t["id"] == data["template_id"])["cameras"][0]
        items = []
        for episode in data["episode_indices"]:
            spec = {
                **camera,
                "dataset_id": dataset_id,
                "fingerprint": "f" * 64,
                "episode_index": episode,
                "render_mode": "black",
            }
            created = preview_job(f"batch-preview-{episode}", spec)
            items.append(
                dict(
                    id=f"item-{episode}",
                    episode_index=episode,
                    video_key=camera["video_key"],
                    preview_id=created["id"],
                    job_status="succeeded",
                    review_status="pending",
                    result=created["result"],
                    spec=spec,
                    dispatch_error=None,
                )
            )
        batch = dict(
            id="batch-1",
            dataset_id=dataset_id,
            fingerprint="f" * 64,
            template_id=data["template_id"],
            episode_indices=data["episode_indices"],
            video_keys=data["video_keys"],
            same_camera_setup_confirmed=data["same_camera_setup_confirmed"],
            items=items,
            ready_to_export=False,
            created_at=stamp,
        )
        batches.append(batch)
        return job(
            "batch-prepare",
            "segmentation.batch_prepare",
            dict(batch_id=batch["id"], batch_ids=[batch["id"]]),
        )

    def batch_item(path, data):
        batch = batches[0]
        item = next(entry for entry in batch["items"] if entry["id"] == path.split("/")[7])
        result = batch
        if path.endswith("/preview"):
            loaded = previews[data["preview_id"]]
            item.update(
                preview_id=data["preview_id"],
                result=loaded["result"],
                spec=loaded["spec"],
                review_status="pending",
                edited_at=None,
            )
        elif path.endswith("/approve"):
            assert data["recipe_hash"] == item["result"]["recipe_hash"], data
            item.update(review_status="approved", approved_at=stamp, edited_at=None)
            result = {"batch": batch, "approval_token": "token"}
        elif path.endswith("/invalidate"):
            item.update(review_status="pending", edited_at=stamp)
        batch["ready_to_export"] = all(
            entry["review_status"] == "approved" for entry in batch["items"]
        )
        return result

    def frame(route, query):
        frame_episodes.add(int(query["episode_index"][0]))
        height = state["frame_height"]
        route.fulfill(
            content_type="image/svg+xml",
            body=frame_svg(height),
        )

    def route_api(route):
        request = route.request
        url = urlsplit(request.url)
        path, query = url.path, parse_qs(url.query)
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        if data:
            posts.append((path, data))
        if path.endswith("/frame"):
            return frame(route, query)
        if "/previews/" in path and ("/artifacts/" in path or "/candidates/" in path):
            if path.endswith(".json"):
                route.fulfill(
                    content_type="application/json",
                    body=json.dumps(dict(frame_count=10, tracks=[])),
                )
            else:
                route.fulfill(content_type="image/png", body=PNG)
            return
        result = segmentation_page_fixture(path, row)
        if result is not None:
            pass
        elif path == "/api/v1/profiles":
            result = [
                dict(
                    id=owner,
                    name="검증 사용자",
                    created_at=stamp,
                    updated_at=stamp,
                    archived_at=None,
                )
            ]
        elif path == "/api/v1/datasets":
            result = [row]
        elif path.endswith("/capabilities"):
            result = dict(
                configured=state["configured"],
                model="fixture",
                message="SAM 체크포인트 경로 및 SHA256 설정 필요",
            )
        elif path.endswith("/catalog"):
            result = dict(metadata_revision="b" * 64, total_episodes=2, video_keys=[key], fps=10)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset_id,
                episode_index=int(query.get("episode_index", ["0"])[0]),
                video_key=key,
                length=10,
                fps=10,
            )
        elif path.endswith("/workspace/impact"):
            result = dict(approved_previews=0, approved_items=0, batches=0, preview_matches=None)
        elif path.endswith("/workspace"):
            if data:
                workspace.update(revision=workspace["revision"] + 1, objects=data["objects"])
            result = workspace
        elif path == "/api/v1/segmentation/templates" or path.startswith(
            "/api/v1/segmentation/templates/"
        ):
            if data:
                result = {**data, "id": "template-1", "created_at": stamp, "updated_at": stamp}
                templates[:] = [result]
            else:
                result = {"templates": templates}
        elif path == "/api/v1/segmentation/batches/prepare":
            result = prepare_batch(data)
        elif path == "/api/v1/segmentation/batches":
            result = {"batches": batches}
        elif path.startswith("/api/v1/segmentation/batches/") and "/items/" in path:
            result = batch_item(path, data)
        elif path.endswith("/exports") and data:
            assert batches[0]["ready_to_export"]
            result = job("batch-export", "segmentation.batch_export", None)
        elif path.endswith("/exports"):
            result = []
        elif path.startswith("/api/v1/segmentation/batches/"):
            result = batches[0]
        elif path == "/api/v1/segmentation/previews" and data:
            result = preview_job(f"preview-{len(previews) + 1}", data["spec"])
        elif path.endswith("/approval"):
            result = dict(approved=False)
        elif path.startswith("/api/v1/segmentation/previews/"):
            result = previews[path.split("/")[5]]
        elif path == "/api/v1/segmentation/output-name":
            result = dict(name=query["name"][0], available=True)
        elif path.startswith("/api/v1/jobs/"):
            result = jobs[path.split("/")[4]]
        route.fulfill(
            content_type="application/json", body=json.dumps([] if result is None else result)
        )

    with sync_playwright() as playwright:
        browser = launch(playwright)
        context = new_context(browser, args.url, owner, route_api, blocked)
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())
        steps = page.get_by_role("navigation", name="영역 분할 단계")
        step1 = page.get_by_role("region", name="1단계 영역 설정")
        step3 = page.get_by_role("region", name="3단계 검토·출력")

        def assert_overlay_geometry(region, expected_height):
            image = region.locator('img[alt*="plug-fixture Episode"]')
            expect(image).to_have_count(1)
            expect(image).to_be_visible()
            image.evaluate("i => i.scrollIntoView({block: 'center'})")
            page.wait_for_function(
                "i => i.complete && i.naturalWidth > 0", arg=image.element_handle()
            )
            bounds = image.evaluate(
                "i => ({naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight,"
                " image: i.getBoundingClientRect().toJSON(),"
                " overlay: i.parentElement.querySelector(':scope > div.absolute').getBoundingClientRect().toJSON()})"
            )
            assert (bounds["naturalWidth"], bounds["naturalHeight"]) == (
                640,
                expected_height,
            ), bounds
            for dimension in ("x", "y", "width", "height"):
                assert abs(bounds["image"][dimension] - bounds["overlay"][dimension]) <= 0.5, bounds
            return image, bounds["image"]

        try:
            page.goto(args.url + "/augment?dataset=" + dataset_id, wait_until="networkidle")
            expect(page.get_by_role("heading", name="영역 분할", level=1)).to_be_visible()
            assert page.locator('input[type="file"]').count() == 0
            editor = step1.get_by_role("tabpanel", name="top 카메라 설정")
            # Point, Box and brush hints only: an Instruction object is saved
            # after a sample candidate is chosen (segmentation_objects.py).
            editor.get_by_role("tab", name="Labeling", exact=True).click()
            for x, y in [(0.01, 0.01), (0.99, 0.99)]:
                _, bounds = assert_overlay_geometry(editor, 480)
                page.mouse.click(
                    bounds["x"] + bounds["width"] * x, bounds["y"] + bounds["height"] * y
                )
            expect(editor.locator(".segmentation-point")).to_have_count(2)
            editor.get_by_role("button", name="객체 선택 Box 그리기", exact=True).click()
            _, bounds = assert_overlay_geometry(editor, 480)
            page.mouse.move(
                bounds["x"] + bounds["width"] * 0.2, bounds["y"] + bounds["height"] * 0.3
            )
            page.mouse.down()
            page.mouse.move(
                bounds["x"] + bounds["width"] * 0.8, bounds["y"] + bounds["height"] * 0.9, steps=3
            )
            page.mouse.up()
            editor.get_by_role("button", name="포함 힌트 칠하기", exact=True).click()
            image, bounds = assert_overlay_geometry(editor, 480)
            page.mouse.click(
                bounds["x"] + bounds["width"] * 0.5, bounds["y"] + bounds["height"] * 0.5
            )
            brush = image.locator("..").locator("ellipse").first
            expect(brush).to_be_visible()
            # BoundingClientRect includes the decorative SVG stroke, not only
            # the mask radius. Compare the ellipse fill in displayed pixels.
            brush_bounds = brush.evaluate(
                "e => {const svg = e.ownerSVGElement.getBoundingClientRect();"
                " return {width: e.rx.baseVal.value * 2 * svg.width / 100,"
                " height: e.ry.baseVal.value * 2 * svg.height / 100};}"
            )
            assert abs(brush_bounds["width"] - bounds["width"] * 0.05) < 0.5, brush_bounds
            assert abs(brush_bounds["height"] - bounds["width"] * 0.05) < 0.5, brush_bounds
            editor.locator("[data-object-editor]").get_by_role(
                "button", name="저장", exact=True
            ).click()
            expect(
                page.get_by_role("status").get_by_text("객체 설정을 저장했습니다", exact=False)
            ).to_be_visible()
            step1.get_by_role("button", name="카메라 템플릿 저장", exact=True).click()
            expect(step1.get_by_label("저장된 템플릿")).to_have_value("template-1")
            camera = next(data for path, data in posts if path == "/api/v1/segmentation/templates")[
                "cameras"
            ][0]
            prompts = [prompt for prompt in camera["prompts"] if prompt.get("points")]
            assert len(prompts) == 1, camera
            points = prompts[0]["points"]
            assert len(points) == 2, points
            for actual, expected in zip(points, [(0.01, 0.01), (0.99, 0.99)]):
                assert (
                    abs(actual["x"] - expected[0]) < 0.002
                    and abs(actual["y"] - expected[1]) < 0.002
                ), points
            box = prompts[0]["box"]
            assert all(abs(a - b) < 0.002 for a, b in zip(box, [0.2, 0.3, 0.6, 0.6])), box
            assert len(camera["corrections"]) == 1, camera

            # The way on to step 2 sits in the page band only.
            expect(page.get_by_role("button", name="다음: 범위 선택", exact=True)).to_have_count(1)
            page.get_by_role("button", name="다음: 범위 선택", exact=True).click()
            step2 = page.get_by_role("region", name="2단계 범위 선택")
            step2.get_by_label(
                "같은 설치·화각: 점·박스·브러시 좌표도 재사용 (끄면 텍스트로 다시 탐지)"
            ).check()
            step2.get_by_role("button", name="마스크 2개 생성", exact=True).click()
            expect(step3.get_by_text("0 / 2 승인", exact=True)).to_be_visible()
            prepared = next(data for path, data in posts if path.endswith("/batches/prepare"))
            assert prepared["episode_indices"] == [0, 1] and prepared["video_keys"] == [
                key
            ], prepared
            assert prepared["same_camera_setup_confirmed"] is True, prepared
            export_button = step3.get_by_role("button", name="데이터셋 생성", exact=True)
            expect(export_button).to_be_disabled()
            rows = step3.locator(".segmentation-review-row:not([aria-hidden])")
            expect(rows).to_have_count(2)
            approve = step3.get_by_role("button", name="이 미리보기 승인 (A)", exact=True)
            rows.nth(0).get_by_role("button", name="열어 검토", exact=True).click()
            for index in range(2):
                # "승인 후 다음 영상 열기" (on by default) opens episode 1.
                expect(step3.locator(".segmentation-review-banner strong")).to_have_text(
                    f"검토 중: Episode {index} · top"
                )
                # Frames come through a blob cache: check the alt and the request.
                expect(
                    step3.locator(f'img[alt^="plug-fixture Episode {index} · top "]')
                ).to_be_visible()
                assert index in frame_episodes, frame_episodes
                # The signal box groups by kind; the entry is short, the title holds the sentence.
                signal = step3.get_by_role("button", name="프레임 4", exact=True)
                expect(signal).to_be_visible()
                expect(signal).to_have_attribute("title", "프레임 4 · 면적 급변")
                expect(approve).to_be_enabled()
                if index == 0:
                    expect(export_button).to_be_disabled()
                approve.click()
                expect(step3.get_by_text(f"{index + 1} / 2 승인", exact=True)).to_be_visible()
            expect(export_button).to_be_enabled()
            statistics = step3.get_by_label("분포 통계 재계산", exact=True)
            expect(statistics).not_to_be_checked()
            expect(statistics).to_be_disabled()

            # An output change on an approved video revokes it (confirm accepted).
            background = step3.get_by_role("combobox", name="출력 배경", exact=True)
            background.select_option("image")
            expect(step3.locator('input[type="file"]')).to_be_visible()
            expect(export_button).to_be_disabled()
            background.select_option("black")
            rerender = step3.get_by_role("button", name="저장된 마스크로 다시 렌더링", exact=True)
            rerender.click()
            expect(approve).to_be_enabled()
            approve.click()
            expect(step3.get_by_text("2 / 2 승인", exact=True)).to_be_visible()
            expect(export_button).to_be_enabled()
            export_button.click()
            expect(
                step3.get_by_role("button", name="데이터셋 생성 등록됨", exact=True)
            ).to_be_visible()
            preview_posts = [
                data for path, data in posts if path == "/api/v1/segmentation/previews"
            ]
            assert len(preview_posts) == 1, preview_posts
            assert (
                preview_posts[0]["spec"].get("source_preview_id") == "batch-preview-1"
            ), preview_posts
            assert "background_base64" not in preview_posts[0]["spec"], preview_posts
            assert any(path.endswith("/invalidate") for path, _ in posts), posts
            export_post = next(data for path, data in posts if path.endswith("/exports"))
            assert export_post["recompute_statistics"] is False, export_post
            assert export_post["episodes"] == "processed", export_post
            page.screenshot(path=str(output / "desktop.png"), full_page=True)

            page.set_viewport_size({"width": 390, "height": 844})
            assert_overlay_geometry(step3, 480)
            page.screenshot(path=str(output / "mobile.png"), full_page=True)
            assert page.evaluate(
                "document.documentElement.scrollWidth <= window.innerWidth"
            ), page.evaluate(
                "Array.from(document.querySelectorAll('body *'))"
                ".filter(e => e.getBoundingClientRect().right > window.innerWidth).slice(0, 12)"
                ".map(e => ({tag: e.tagName, class: String(e.className), right: e.getBoundingClientRect().right}))"
            )

            state.update(configured=False, frame_height=360)
            page.reload(wait_until="networkidle")
            steps.get_by_role("button", name=re.compile("^영역 설정")).click()
            assert_overlay_geometry(step1, 360)
            page.set_viewport_size({"width": 1440, "height": 1080})
            assert_overlay_geometry(step1, 360)
            editor = step1.get_by_role("tabpanel", name="top 카메라 설정")
            expect(editor.get_by_text("GPU 추론 설정이 필요합니다", exact=True)).to_be_visible()
            expect(
                editor.get_by_role("button", name="현재 프레임 샘플", exact=True)
            ).to_be_disabled()
            expect(
                step1.get_by_role("button", name="카메라 템플릿 저장", exact=True)
            ).to_be_enabled()
            # Apply stays pressable; without GPU it says why and sends nothing.
            shared = step1.get_by_role("region", name="선택 에피소드 전체 적용")
            shared.get_by_role("button", name="전체 · 카메라 1개", exact=True).click()
            expect(
                shared.get_by_text("SAM 체크포인트 경로 및 SHA256 설정 필요", exact=False)
            ).to_be_visible()
            assert (
                len([path for path, _ in posts if path == "/api/v1/segmentation/previews"]) == 1
            ), posts
            assert not errors, errors
            assert not blocked, blocked
            (output / "report.json").write_text(
                json.dumps(
                    {
                        "passed": True,
                        "page_errors": errors,
                        "preview_requests": len(preview_posts),
                        "exports": 1,
                        "overlay_geometry": {
                            "four_three_desktop_mobile": True,
                            "sixteen_nine_desktop_mobile": True,
                            "normalized_corners": True,
                            "normalized_box": True,
                            "brush_radius_matches_source_pixel_geometry": True,
                        },
                    },
                    indent=2,
                )
            )
            print(
                "PASS: hints saved normalized, batch prepared, both episodes approved, "
                "revoked approval re-rendered, export registered, phone width, GPU-less server"
            )
        except Exception:
            page.screenshot(path=str(output / "failure.png"), full_page=True)
            (output / "failure.html").write_text(page.content())
            raise
        finally:
            browser.close()


if __name__ == "__main__":
    main()
