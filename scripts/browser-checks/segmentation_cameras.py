"""Every camera has its own tab in step 1, ordered front, right, left, and one shared
apply runs every configured camera."""

import json
import re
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
    args = argument_parser(__doc__, "segmentation_cameras").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    # Listed out of order on purpose: the page must show front, right, left.
    keys = ["observation.images.left", "observation.images.front", "observation.images.right"]
    posts, errors, approvals, previews, blocked = [], [], [], {}, []
    row = dataset_row(dataset, "sample-fixture", 2)
    workspaces = {
        key: dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[]) for key in keys
    }

    def route_api(route):
        request = route.request
        url = urlsplit(request.url)
        path, query = url.path, parse_qs(url.query)
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        if data:
            posts.append((path, data))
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
        elif path.endswith("/templates") and data:
            result = dict(
                id="00000000-0000-0000-0000-000000000003",
                profile_id=owner,
                name=data["name"],
                dataset_id=dataset,
                cameras=data["cameras"],
            )
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif path.endswith("/previews"):
            key = data["spec"]["video_key"]
            preview_id = previews.setdefault(
                key, f"00000000-0000-0000-0000-00000000010{len(previews)}"
            )
            result = dict(
                id=preview_id,
                kind="segmentation.preview",
                status="succeeded",
                result=dict(
                    preview_id=preview_id,
                    recipe_hash="c" * 64,
                    fingerprint="d" * 64,
                    frame_count=10,
                    model="fixture",
                    selection_required=False,
                    candidates=[],
                ),
            )
        elif path.endswith("/artifacts/overlay.json"):
            result = dict(frame_count=10, tracks=[])
        elif path.endswith("/approve"):
            approvals.append(path.split("/")[-2])
            result = dict(approval_token="token-" + path.split("/")[-2])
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
                assert data["expected_revision"] == workspace["revision"]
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
        expect(page.get_by_label("설정할 카메라")).to_have_count(0)
        tabs = page.get_by_role("tablist", name="카메라").get_by_role("tab")
        expect(tabs).to_have_count(3)
        assert [text.split()[0] for text in tabs.all_inner_texts()] == ["front", "right", "left"]
        expect(page.locator('[role=tabpanel][aria-label$=" 카메라 설정"]')).to_have_count(3)

        def camera(label):
            tabs.filter(has_text=label).click()
            panel = page.get_by_role("tabpanel", name=f"{label} 카메라 설정")
            expect(panel.locator('img[alt*="sample-fixture Episode"]')).to_be_visible()
            expect(panel.get_by_text("객체 설정 불러오는 중…")).to_have_count(0)
            return panel

        for label in ["front", "right", "left"]:
            camera(label)

        right = camera("right")
        right.get_by_role("tab", name="Labeling", exact=True).click()
        image = right.locator('img[alt*="sample-fixture Episode"]')
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.4, box["y"] + box["height"] * 0.5)
        right.locator("[data-object-editor]").get_by_role("button", name="저장", exact=True).click()
        expect(
            right.get_by_role("group", name="저장된 객체 선택")
            .get_by_role("button")
            .filter(has_not_text="+ 객체 추가")
        ).to_have_count(1)
        assert [len(workspaces[key]["objects"]) for key in keys] == [0, 0, 1]

        front = camera("front")
        front.get_by_role("tab", name="Labeling", exact=True).click()
        image = front.locator('img[alt*="sample-fixture Episode"]')
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.5, box["y"] + box["height"] * 0.5)
        front.locator("[data-object-editor]").get_by_role("button", name="저장", exact=True).click()
        expect(
            front.get_by_role("group", name="저장된 객체 선택")
            .get_by_role("button")
            .filter(has_not_text="+ 객체 추가")
        ).to_have_count(1)

        # One apply section for all cameras, none per camera.
        expect(page.get_by_role("button", name=re.compile("^전체 · 카메라"))).to_have_count(1)
        shared = page.get_by_role("region", name="선택 에피소드 전체 적용", exact=True)
        # The output background is chosen in step 3, not here.
        expect(shared.get_by_label("출력 배경")).to_have_count(0)
        shared.get_by_label("경계 여유 (px)").fill("3")
        shared.get_by_role("button", name="전체 · 카메라 2개", exact=True).click()
        expect(shared.get_by_text("객체가 없는 카메라는 건너뜁니다: left")).to_be_visible()
        results = shared.get_by_role("region", name=re.compile(" 적용 결과$"))
        expect(results).to_have_count(2)
        assert results.locator("h3").all_inner_texts() == ["front", "right"]
        expect(results.get_by_role("region", name="에피소드 영상 결과")).to_have_count(2)
        specs = [data["spec"] for path, data in posts if path.endswith("/previews")]
        assert sorted(spec["video_key"] for spec in specs) == [
            "observation.images.front",
            "observation.images.right",
        ]
        assert all(spec["edge_margin_px"] == 3 for spec in specs)
        expect(page.get_by_role("button", name="이 미리보기 승인")).to_have_count(0)
        shared.get_by_role("button", name="결과 승인 · 카메라 2개", exact=True).click()
        expect(shared.get_by_role("status").filter(has_text="모두 승인됨")).to_be_visible()
        assert sorted(approvals) == sorted(previews.values())

        page.get_by_role("button", name="카메라 템플릿 저장", exact=True).click()
        expect(page.get_by_role("option", name=re.compile("작업 영역$"))).to_have_count(1)
        [template] = [data for path, data in posts if path.endswith("/templates")]
        assert [camera["video_key"] for camera in template["cameras"]] == [
            "observation.images.front",
            "observation.images.right",
        ]
        assert all(camera["edge_margin_px"] == 3 for camera in template["cameras"])

        page.get_by_role("button", name="다음: 범위 선택", exact=True).click()
        choices = page.locator("label.segmentation-camera-choice")
        assert [text.strip() for text in choices.all_inner_texts()] == [
            "observation.images.front",
            "observation.images.right",
            "observation.images.left",
        ]
        expect(choices.first.get_by_role("checkbox")).to_be_checked()
        page.screenshot(path=str(out / "desktop.png"), full_page=True)
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.screenshot(path=str(out / "mobile.png"), full_page=True)
        assert not errors, errors
        assert not blocked, blocked
        print(
            "PASS: camera tabs front, right, left; one shared apply runs the configured cameras "
            "with the shared margin, skips empty ones, approves all"
        )
        browser.close()


if __name__ == "__main__":
    main()
