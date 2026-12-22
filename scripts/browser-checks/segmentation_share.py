"""An object saved while reviewing one batch episode can be shared to the template and
re-applied to the batch's other episodes."""

import json
import re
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
    args = argument_parser(__doc__, "segmentation_share").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    template_id = "00000000-0000-0000-0000-000000000003"
    batch_id = "00000000-0000-0000-0000-000000000004"
    key = "observation.images.left"
    base_spec = dict(
        dataset_id=dataset,
        fingerprint="f" * 64,
        video_key=key,
        mode="object_selection",
        render_mode="black",
        camera_mode="wrist",
        corrections=[],
        manual_regions=[],
        selected_candidate_ids=[],
    )
    old_prompt = dict(
        object_id=1,
        frame_index=0,
        target="protect",
        text="arm",
        confidence_threshold=0.5,
        points=[],
        box=None,
    )
    items = [
        dict(
            id=f"00000000-0000-0000-0000-00000000010{e}",
            episode_index=e,
            video_key=key,
            preview_id=None,
            job_status="succeeded",
            review_status="pending",
            spec={**base_spec, "episode_index": e, "prompts": [dict(old_prompt)]},
            result=dict(preview_id=f"p{e}", frame_count=10, candidates=[]),
        )
        for e in range(3)
    ]
    batch = dict(
        id=batch_id,
        dataset_id=dataset,
        fingerprint="f" * 64,
        template_id=template_id,
        items=items,
        ready_to_export=False,
    )
    template = dict(
        id=template_id,
        profile_id=owner,
        name="작업 영역",
        dataset_id=dataset,
        fingerprint="f" * 64,
        metadata_revision="b" * 64,
        cameras=[
            dict(
                video_key=key,
                camera_mode="wrist",
                mode="object_selection",
                reuse_policy="text_by_default",
                source_episode_index=0,
                prompts=[dict(old_prompt)],
                corrections=[],
                manual_regions=[],
            )
        ],
    )
    workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
    template_saves, previews, attaches, errors, blocked = [], [], [], [], []
    row = dataset_row(dataset, "sample-fixture", 3)
    sample_id = "00000000-0000-0000-0000-000000000301"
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
            result = dict(metadata_revision="b" * 64, total_episodes=3, video_keys=[key], fps=10)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset,
                episode_index=0,
                video_key=key,
                length=10,
                fps=10,
            )
        elif path.endswith(f"/templates/{template_id}") and data:
            template_saves.append(data)
            result = {**template, **data, "id": template_id}
        elif path.endswith("/templates"):
            result = dict(templates=[template])
        elif path.endswith("/batches"):
            result = dict(batches=[batch])
        elif path.endswith(f"/batches/{batch_id}"):
            result = batch
        elif path.endswith("/previews") and data:
            previews.append(data["spec"])
            result = dict(
                id=f"00000000-0000-0000-0000-00000000020{len(previews)}",
                kind="segmentation.preview",
                status="queued",
                profile_id=owner,
                payload={"spec": data["spec"]},
            )
        elif path.endswith("/invalidate"):
            result = batch
        elif path.endswith("/preview") and data:
            attaches.append((path.split("/")[-2], data["preview_id"]))
            result = batch
        elif path.endswith("/anchors"):
            result = dict(
                mask_sha256="a" * 64, object_id=data["object_id"], frame_index=0, area_pixels=120
            )
        elif path.endswith("/samples") or path.endswith(f"/jobs/{sample_id}"):
            result = sample_job
        elif "/artifacts/" in path:
            route.fulfill(
                content_type="image/png",
                body=PNG,
            )
            return
        elif path.endswith("/workspace"):
            if data:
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
        steps = page.get_by_role("navigation", name="영역 분할 단계")
        steps.get_by_role("button", name=re.compile("^검토·출력")).click()
        page.get_by_label("작업 묶음").select_option(batch_id)
        # The list's head row carries the same class; it is aria-hidden.
        rows = page.locator(".segmentation-review-row:not([aria-hidden])")
        expect(rows).to_have_count(3)
        rows.nth(1).get_by_role("button", name="열어 검토").click()
        expect(page.get_by_text("검토 중: Episode 1", exact=False)).to_be_visible()
        page.get_by_role("tab", name="Instruction", exact=True).first.click()
        page.get_by_label("Instruction (SAM 3.1이 찾을 객체 문구)").first.fill("black arm")
        page.get_by_role("button", name="현재 프레임 샘플", exact=True).first.click()
        page.get_by_role("button", name="프레임 0에서 이 마스크로 확정").click()
        banner = page.get_by_text("공통 설정에도 반영할까요?", exact=False)
        expect(banner).to_be_visible()
        share = page.get_by_role("button", name="공통 설정에도 반영", exact=True)
        share.click()
        expect(page.get_by_text("다른 에피소드 2개에 반영했습니다", exact=False)).to_be_visible()
        [saved] = template_saves
        texts = [pr["text"] for pr in saved["cameras"][0]["prompts"] if pr["object_id"] == 1]
        assert texts == ["black arm"], saved
        assert sorted(spec["episode_index"] for spec in previews) == [0, 2], previews
        assert all(
            [pr["text"] for pr in spec["prompts"] if pr["object_id"] == 1] == ["black arm"]
            for spec in previews
        )
        assert sorted(item for item, _ in attaches) == [items[0]["id"], items[2]["id"]], attaches
        page.screenshot(path=str(out / "desktop.png"), full_page=True)
        assert not errors, errors
        assert not blocked, blocked
        print("PASS: saved object shared to template and re-applied to 2 other episodes")
        browser.close()


if __name__ == "__main__":
    main()
