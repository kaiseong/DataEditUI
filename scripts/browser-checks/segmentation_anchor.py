"""An object's tracking mode is saved, and a sample's object mask can be confirmed as
the object's anchor on that frame."""

import json
from urllib.parse import urlsplit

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
    args = argument_parser(__doc__, "segmentation_anchor").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    sample_id = "00000000-0000-0000-0000-000000000201"
    key = "observation.images.left"
    digest = "a" * 64
    workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
    saves, anchors, errors, blocked = [], [], [], []
    row = dataset_row(dataset, "sample-fixture", 1)
    sample_job = dict(
        id=sample_id,
        kind="segmentation.sample",
        status="succeeded",
        profile_id=owner,
        result=dict(
            result_type="segmentation.sample",
            sample_id=sample_id,
            frame_count=1,
            source_frame_index=0,
            candidates=[],
            artifacts={},
            omitted_objects=[],
            missing_objects=[],
            object_masks={"1": 120},
        ),
    )

    def route_api(route):
        request = route.request
        url = urlsplit(request.url)
        path = url.path
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        if "/artifacts/" in path:
            route.fulfill(content_type="image/png", body=PNG)
            return
        if path.endswith("/frame"):
            route.fulfill(
                content_type="image/svg+xml",
                body=frame_svg(),
            )
            return
        result = segmentation_page_fixture(path, row)
        if result is not None:
            pass
        elif path == "/api/v1/profiles":
            result = [dict(id=owner, name="테스트 사용자", archived_at=None)]
        elif path == "/api/v1/datasets":
            result = [row]
        elif path.endswith("/capabilities"):
            result = dict(configured=True, model="fixture", message="")
        elif path.endswith("/catalog"):
            result = dict(metadata_revision="b" * 64, total_episodes=1, video_keys=[key], fps=10)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset,
                episode_index=0,
                video_key=key,
                length=10,
                fps=10,
            )
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif path.endswith("/anchors"):
            anchors.append(data)
            result = dict(
                mask_sha256=digest, object_id=data["object_id"], frame_index=0, area_pixels=120
            )
        elif path.endswith("/samples"):
            result = sample_job
        elif path.endswith(f"/jobs/{sample_id}"):
            result = sample_job
        elif path.endswith("/workspace"):
            if data:
                saves.append(data)
                workspace.update(revision=workspace["revision"] + 1, objects=data["objects"])
            result = workspace
        route.fulfill(
            content_type="application/json", body=json.dumps([] if result is None else result)
        )

    with sync_playwright() as p:
        browser = launch(p)
        context = new_context(browser, args.url, owner, route_api, blocked)
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(args.url + "/augment?dataset=" + dataset, wait_until="networkidle")
        editor = page.get_by_role("tabpanel", name="left 카메라 설정")
        editor.get_by_role("tab", name="Labeling", exact=True).click()
        image = editor.locator('img[alt*="sample-fixture Episode"]')
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.3, box["y"] + box["height"] * 0.8)
        # 추적 방식 sits in the object form's folded 고급 (closed by default).
        editor.get_by_text("고급: 추적 방식 · 후보 선택", exact=True).click()
        editor.get_by_label("추적 방식").select_option("fixed")
        save = editor.locator("[data-object-editor]").get_by_role("button", name="저장", exact=True)
        # A fixed object's region is its Box: without one it cannot be saved.
        expect(
            editor.get_by_text("고정 영역은 Labeling의 Box로 정합니다", exact=False)
        ).to_be_visible()
        expect(save).to_be_disabled()
        page.get_by_role("button", name="객체 선택 Box 그리기", exact=True).click()
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.move(box["x"] + box["width"] * 0.1, box["y"] + box["height"] * 0.6)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] * 0.4, box["y"] + box["height"] * 0.95, steps=3)
        page.mouse.up()
        expect(save).to_be_enabled()
        save.click()
        expect(
            page.get_by_role("status").get_by_text("객체 설정을 저장했습니다", exact=False)
        ).to_be_visible()
        [first] = saves
        assert first["objects"][0]["prompts"][0]["tracking"] == "fixed", first
        assert first["objects"][0]["prompts"][0]["box"], first

        editor.get_by_role("button", name="현재 프레임 샘플", exact=True).click()
        group = editor.get_by_role("group", name="이 프레임의 객체 마스크 확정")
        expect(group.get_by_text("객체 1 · 120px")).to_be_visible()
        group.get_by_role("button", name="프레임 0에서 이 마스크로 확정").click()
        page.wait_for_timeout(500)
        assert anchors == [{"profile_id": owner, "object_id": 1}], anchors
        assert len(saves) == 2, saves
        prompts = saves[-1]["objects"][0]["prompts"]
        anchored = [p for p in prompts if p.get("anchor_sha256") == digest]
        assert anchored and anchored[0]["frame_index"] == 0, prompts
        assert all(p.get("tracking") == "fixed" for p in prompts), prompts
        page.screenshot(path=str(out / "desktop.png"), full_page=True)
        assert not errors, errors
        assert not blocked, blocked
        print(
            "PASS: fixed region needs a Box; tracking mode saved; "
            "sample object mask confirmed as anchor"
        )
        browser.close()


if __name__ == "__main__":
    main()
