"""Result videos show the episode frame and jump the editor to it; review signals name
objects SAM could not follow."""

import io
import json
import re
from urllib.parse import urlsplit

import av
import numpy as np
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

FRAMES, FPS = 10, 10


def _webm() -> bytes:
    # Headless Chromium has no H.264; the player only needs a 10-frame video.
    buffer = io.BytesIO()
    with av.open(buffer, mode="w", format="webm") as output:
        stream = output.add_stream("libvpx-vp9", rate=FPS)
        stream.width, stream.height, stream.pix_fmt = 64, 48, "yuv420p"
        for index in range(FRAMES):
            image = np.full((48, 64, 3), index * 25, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(image, format="rgb24")
            frame.pts = index
            for packet in stream.encode(frame):
                output.mux(packet)
        for packet in stream.encode():
            output.mux(packet)
    return buffer.getvalue()


def main():
    args = argument_parser(__doc__, "segmentation_playback").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    preview_id = "00000000-0000-0000-0000-000000000101"
    key = "observation.images.right"
    video = _webm()
    workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
    errors, blocked = [], []
    row = dataset_row(dataset, "sample-fixture", 1)

    def route_api(route):
        request = route.request
        url = urlsplit(request.url)
        path = url.path
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
        if path.endswith("/artifacts/overlay.json"):
            boxes = [None] * FRAMES
            boxes[7] = [0.2, 0.2, 0.5, 0.5]
            scores = [None] * FRAMES
            scores[7] = 0.82
            route.fulfill(
                content_type="application/json",
                body=json.dumps(
                    {
                        "frame_count": FRAMES,
                        "tracks": [
                            {
                                "candidate_id": "1-0",
                                "object_id": 1,
                                "target": "protect",
                                "boxes": boxes,
                                "scores": scores,
                            }
                        ],
                    }
                ),
            )
            return
        if "/artifacts/" in path:
            # Byte ranges, as the real artifact endpoint serves them: seeking needs it.
            wanted = request.headers.get("range")
            if wanted:
                start, _, end = wanted.removeprefix("bytes=").partition("-")
                start, end = int(start), int(end) if end else len(video) - 1
                route.fulfill(
                    status=206,
                    body=video[start : end + 1],
                    headers={
                        "Content-Type": "video/webm",
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes {start}-{end}/{len(video)}",
                    },
                )
            else:
                route.fulfill(
                    body=video, headers={"Content-Type": "video/webm", "Accept-Ranges": "bytes"}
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
            result = dict(metadata_revision="b" * 64, total_episodes=1, video_keys=[key], fps=FPS)
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset,
                episode_index=0,
                video_key=key,
                length=FRAMES,
                fps=FPS,
            )
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif path.endswith("/previews"):
            result = dict(
                id=preview_id,
                kind="segmentation.preview",
                status="succeeded",
                result=dict(
                    preview_id=preview_id,
                    recipe_hash="c" * 64,
                    fingerprint="d" * 64,
                    frame_count=FRAMES,
                    model="fixture",
                    selection_required=False,
                    candidates=[],
                    review_signals=[
                        dict(frame_index=3, reason="candidate_fallback", object_id=5),
                        dict(frame_index=0, reason="object_not_found", object_id=6),
                    ],
                ),
            )
        elif path.endswith("/frame"):
            route.fulfill(
                content_type="image/svg+xml",
                body=frame_svg(),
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
        right = page.get_by_role("tabpanel", name="right 카메라 설정")
        right.get_by_role("tab", name="Labeling", exact=True).click()
        image = right.locator('img[alt*="sample-fixture Episode"]')
        image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
        box = image.bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.5, box["y"] + box["height"] * 0.5)
        right.locator("[data-object-editor]").get_by_role("button", name="저장", exact=True).click()

        shared = page.get_by_role("region", name="선택 에피소드 전체 적용", exact=True)
        shared.get_by_role("button", name=re.compile("^전체 · 카메라")).click()
        result = shared.get_by_role("region", name=re.compile(" 적용 결과$"))
        # Signal entries are short; the title holds the whole sentence.
        fallback = result.get_by_role("button", name="프레임 3 · 객체 5", exact=True)
        expect(fallback).to_be_visible()
        expect(fallback).to_have_attribute(
            "title", re.compile("객체 5 · 고른 후보를 다시 찾지 못해 후보 영역에서 추적 시작$")
        )
        missing = result.get_by_role("button", name="프레임 0 · 객체 6", exact=True)
        expect(missing).to_be_visible()
        expect(missing).to_have_attribute(
            "title", re.compile("객체 6 · 어느 프레임에서도 찾지 못함$")
        )

        # The result (작업 영역) video and its own frame-step group, found by the figure's
        # caption and the group's class, not by where the group sits in the DOM.
        composite_figure = result.get_by_role("figure", name=re.compile("^작업 영역 · "))
        composite = composite_figure.locator("video")
        expect(result.get_by_text("프레임 0 / 9").first).to_be_visible()
        composite.evaluate(
            "v => new Promise(r => { v.addEventListener('seeked', r, {once: true}); v.currentTime = 0.75; })"
        )
        counter = composite_figure.locator(".segmentation-video-steps")
        expect(counter.get_by_text("프레임 7 / 9")).to_be_visible()
        drawn = """c => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; }"""
        overlay = result.locator("canvas[data-review-overlay]").nth(1)
        expect(overlay).to_be_attached()
        page.wait_for_function(
            f"() => ({drawn})(document.querySelectorAll('canvas[data-review-overlay]')[1]) > 0"
        )
        result.get_by_label("객체 Box·SAM 신뢰도 표시", exact=False).uncheck()
        expect(result.locator("canvas[data-review-overlay]")).to_have_count(0)
        result.get_by_label("객체 Box·SAM 신뢰도 표시", exact=False).check()
        counter.get_by_role("button", name="이 프레임에서 객체 수정").click()
        expect(right.locator('input[type="number"]').first).to_have_value("7")
        page.screenshot(path=str(out / "desktop.png"), full_page=True)
        assert not errors, errors
        assert not blocked, blocked
        print(
            "PASS: live frame number, review overlay, jump to frame, fallback and not-found signals"
        )
        browser.close()


if __name__ == "__main__":
    main()
