"""The sample fills over the frame in step 1.

After 「현재 프레임 샘플」 each object the sample found is filled in its kind's colour, the open
object is outlined and named, 「샘플 마스크 겹쳐 보기」 hides it all, and a frame move or a hint
edit drops it. The object masks are synthetic PNGs (a white box on black, the frame's size).
No other picture lies over the frame, and the check box is there only while there is a
fill to switch.
"""

import json
import re
import struct
import zlib
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import (
    argument_parser,
    dataset_row,
    launch,
    new_context,
    prepare,
    segmentation_page_fixture,
)

WIDTH, HEIGHT = 640, 480
# name -> (kind, where its hint point goes, its mask box x0 y0 x1 y1 or None, how its PNG answers)
OBJECTS = {
    "보드": ("protect", (0.4, 0.5), (160, 120, 352, 300), "png"),
    "트레이": ("protect", (0.2, 0.8), None, "png"),  # the sample found no pixel of it
    "나사": ("protect", (0.6, 0.8), (352, 360, 416, 408), "404"),  # its PNG cannot be read
    "케이블": ("replace", (0.95, 0.1), (576, 0, 640, 96), "png"),  # touches the top-right corner
}


def png(boxes):
    """An 8-bit grey PNG of the frame's size: white inside the boxes, black elsewhere."""
    rows = []
    for y in range(HEIGHT):
        row = bytearray(WIDTH)
        for x0, y0, x1, y1 in boxes:
            if y0 <= y < y1:
                row[x0:x1] = b"\xff" * (x1 - x0)
        rows.append(b"\x00" + bytes(row))

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(b"".join(rows)))
        + chunk(b"IEND", b"")
    )


def svg(colour):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}">'
        f'<rect width="{WIDTH}" height="{HEIGHT}" fill="{colour}"/></svg>'
    )


def rgb(value):
    """'#b44bff' as the computed style writes it."""
    value = value.strip().lstrip("#")
    return "rgb(%d, %d, %d)" % tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))


def close(left, right, limit=1.0):
    return abs(left - right) <= limit


def main():
    args = argument_parser(__doc__, "segmentation_sample_fill").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = "00000000-0000-0000-0000-000000000002"
    calls, errors, console, blocked, samples, fetched = [], [], [], [], [], {}
    row = dataset_row(dataset, "sample-fill-fixture", 2)
    workspace = dict(revision=0, metadata_revision="b" * 64, stale=False, objects=[])
    ids = {}  # name -> object id, read from what the page saved
    report = {}
    # A sample without pixels / whose object PNGs all answer 404.
    mode = dict(empty=False, all404=False)
    # Samples that have object PNGs to ask for / 404 answers given.
    counted = dict(with_pixels=0, refused=0)

    def sample_job(frame_index):
        sample_id = "00000000-0000-0000-0000-0000000001%02d" % len(samples)
        masks = {
            str(ids[name]): (
                0 if box is None or mode["empty"] else (box[2] - box[0]) * (box[3] - box[1])
            )
            for name, (_kind, _point, box, _answer) in OBJECTS.items()
        }
        artifacts = {
            name: "a" * 64
            for name in [
                "original.png",
                "mask.png",
                "composite.png",
                *("object-%d.png" % ids[name] for name in OBJECTS),
            ]
        }
        job = dict(
            id=sample_id,
            kind="segmentation.sample",
            status="succeeded",
            result=dict(
                result_type="segmentation.sample",
                sample_id=sample_id,
                frame_count=1,
                source_frame_index=frame_index,
                candidates=[],
                artifacts=artifacts,
                object_masks=masks,
                robot_objects=[],
            ),
        )
        samples.append(job)
        counted["with_pixels"] += 0 if mode["empty"] else 1
        return job

    def route_api(route):
        request = route.request
        path = urlsplit(request.url).path
        calls.append(request.url)
        data = request.post_data_json if request.method in ("POST", "PATCH", "PUT") else None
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
            result = dict(
                metadata_revision="b" * 64,
                total_episodes=2,
                video_keys=["observation.images.top"],
                fps=10,
            )
        elif path.endswith("/selection"):
            result = dict(
                metadata_revision="b" * 64,
                frame_token=dataset,
                episode_index=0,
                video_key="observation.images.top",
                length=10,
                fps=10,
            )
        elif path.endswith("/templates"):
            result = dict(templates=[])
        elif path.endswith("/batches"):
            result = dict(batches=[])
        elif "/artifacts/" in path:
            name = path.rsplit("/", 1)[1]
            fetched[name] = fetched.get(name, 0) + 1
            by_file = {"object-%d.png" % ids[label]: spec for label, spec in OBJECTS.items()}
            if name in by_file:
                _kind, _point, box, answer = by_file[name]
                if answer == "404" or mode["all404"]:
                    counted["refused"] += 1
                    route.fulfill(
                        status=404,
                        content_type="application/json",
                        body=json.dumps({"detail": "Not Found"}),
                    )
                else:
                    route.fulfill(content_type="image/png", body=png([box] if box else []))
            elif name == "mask.png":
                route.fulfill(content_type="image/png", body=png([OBJECTS["보드"][2]]))
            else:
                route.fulfill(
                    content_type="image/svg+xml",
                    body=svg("#243142"),
                )
            return
        elif path.endswith("/frame"):
            route.fulfill(
                content_type="image/svg+xml",
                body=svg("#8c9aa8"),
            )
            return
        elif path.endswith("/workspace"):
            if data:
                assert data["expected_revision"] == workspace["revision"]
                workspace.update(revision=workspace["revision"] + 1, objects=data["objects"])
            result = workspace
        elif path.endswith("/samples"):
            result = sample_job(data["spec"]["frame_index"])
        elif path.startswith("/api/v1/jobs/"):
            result = next((job for job in samples if job["id"] == path.rsplit("/", 1)[1]), None)
        route.fulfill(
            content_type="application/json", body=json.dumps([] if result is None else result)
        )

    with sync_playwright() as p:
        browser = launch(p)
        context = new_context(browser, args.url, owner, route_api, blocked)
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda dialog: dialog.accept())  # 'discard this edit?' on 취소
        page.on(
            "console",
            lambda m: console.append([m.text, (m.location or {}).get("url", "")])
            if m.type == "error"
            else None,
        )
        page.goto(args.url + "/augment?dataset=" + dataset, wait_until="networkidle")
        editor = page.locator("[data-object-editor]")
        image = page.locator('img[alt*="sample-fill-fixture Episode"]')
        chips = (
            editor.get_by_role("group", name="저장된 객체 선택")
            .get_by_role("button")
            .filter(has_not_text="+ 객체 추가")
        )
        expect(image).to_be_visible()
        expect(editor.get_by_text("객체 설정 불러오는 중…")).to_have_count(0)

        def frame_box():
            image.evaluate("i=>{i.scrollIntoView({block:'start'});window.scrollBy(0,-180)}")
            return image.bounding_box()

        def chip(name):
            return editor.get_by_role("group", name="저장된 객체 선택").get_by_role(
                "button", name=re.compile("^" + name + " ")
            )

        # Four saved objects, made on the page: three to keep, one to remove.
        for count, (name, (kind, point, _box, _answer)) in enumerate(OBJECTS.items(), start=1):
            page.get_by_role("tab", name="Labeling", exact=True).click()
            if kind == "replace":
                page.get_by_role("button", name="제거할 객체", exact=True).click()
            editor.get_by_label("객체 이름").fill(name)
            box = frame_box()
            page.mouse.click(
                box["x"] + box["width"] * point[0], box["y"] + box["height"] * point[1]
            )
            editor.get_by_role("button", name="저장", exact=True).click()
            expect(chips).to_have_count(count)
        page.reload(wait_until="networkidle")
        expect(chips).to_have_count(len(OBJECTS))
        ids.update({item["name"]: item["object_id"] for item in workspace["objects"]})
        assert {
            name: item["target"] for item in workspace["objects"] for name in [item["name"]]
        } == {name: spec[0] for name, spec in OBJECTS.items()}, workspace["objects"]
        # The frame says when no object is open. After a reload a new, empty one may be open.
        closed_hint = page.get_by_text("편집할 객체 칩을 누르거나", exact=False)

        def close_object():
            if not closed_hint.is_visible():
                editor.get_by_role("button", name="취소", exact=True).click()
            expect(closed_hint).to_be_visible()

        close_object()

        fills = page.locator("[data-sample-fill]")
        outline = page.locator("[data-sample-outline]")
        label = page.locator(".segmentation-canvas-fill-label > span")
        cover = image.locator("xpath=following-sibling::img")  # a second picture over the frame
        expect(fills).to_have_count(0)

        def take_sample():
            page.get_by_role("button", name="현재 프레임 샘플", exact=True).click()
            expect(
                page.get_by_role("img", name="현재 프레임 분할 샘플", exact=True)
            ).to_be_visible()
            expect(fills).to_have_count(2)

        def tokens():
            return page.evaluate("""() => {
                const s = getComputedStyle(document.documentElement);
                return {
                    protect: s.getPropertyValue('--seg-protect'),
                    replace: s.getPropertyValue('--seg-replace'),
                };
            }""")

        def fill_styles():
            return fills.evaluate_all("""els => els.map(e => {
                const p = getComputedStyle(e.querySelector('path'));
                return [
                    e.dataset.sampleFill, e.dataset.kind, p.fill, p.fillOpacity,
                    getComputedStyle(e).pointerEvents,
                ];
            })""")

        def geometry(object_id):
            return page.evaluate(
                """id => {
                    const r = e => {
                        const b = e.getBoundingClientRect();
                        return [b.left, b.top, b.width, b.height];
                    };
                    const img = document.querySelector('img[alt*="sample-fill-fixture Episode"]');
                    const svg = document.querySelector(`[data-sample-fill="${id}"]`);
                    return {img: r(img), svg: r(svg), path: r(svg.querySelector('path'))};
                }""",
                object_id,
            )

        tools = page.locator(".segmentation-canvas-tools")
        overlay_box = tools.get_by_role("checkbox", name="샘플 마스크 겹쳐 보기", exact=True)
        zoom = tools.locator("output")
        results = {}

        def alerts():
            """The alerts on the page, without Next's own route announcer."""
            return page.locator('[role="alert"]').evaluate_all(
                """els => els.filter(e => e.id !== '__next-route-announcer__')
                    .map(e => e.textContent.trim().slice(0, 120))"""
            )

        def object_fetches():
            return {name: count for name, count in fetched.items() if name.startswith("object-")}

        def mask_file(name):
            return "object-%d.png" % ids[name]

        def ready():
            """No object open, zoom 100 %, the check box on, a sample on the frame."""
            close_object()
            if zoom.inner_text() != "100%":
                tools.get_by_role("button", name="맞춤", exact=True).click()
            if overlay_box.count() and not overlay_box.is_checked():
                overlay_box.check()
            if fills.count() != 2:
                take_sample()

        def scenario(name, body):
            try:
                ready()
                body()
                expect(cover).to_have_count(0)
                results[name] = "pass"
            except Exception as exc:  # the other scenarios still run; the script fails at the end
                results[name] = "FAIL: " + " ".join(str(exc).split())[:400]

        alerts_before = alerts()

        def fills_by_kind():
            """One fill per object with pixels, in its kind's colour, between frame and hints."""
            expect(cover).to_have_count(0)
            token = tokens()
            expected = [
                [str(ids["보드"]), "protect", rgb(token["protect"]), "0.36", "none"],
                [str(ids["케이블"]), "replace", rgb(token["replace"]), "0.36", "none"],
            ]
            assert fill_styles() == expected, (fill_styles(), expected)
            layer = page.evaluate("""() => {
                const l = document.querySelector('.segmentation-canvas-fills');
                const pictures = [...l.parentElement.querySelectorAll(':scope > img')];
                const hints = l.parentElement.querySelector(':scope > div.touch-none');
                const focusable = 'a,button,input,select,textarea,[tabindex]';
                return {
                    hidden: l.getAttribute('aria-hidden'),
                    focusable: l.querySelectorAll(focusable).length,
                    pictures: pictures.length,
                    afterFrame: !!(pictures[0].compareDocumentPosition(l) & 4),
                    beforeHints: !!(l.compareDocumentPosition(hints) & 4),
                    blended: [...l.parentElement.children]
                        .filter(e => getComputedStyle(e).mixBlendMode !== 'normal').length,
                };
            }""")
            # The frame's box holds one picture (the frame itself), then the fills, then the
            # hints; nothing in it blends.
            assert layer == dict(
                hidden="true", focusable=0, pictures=1, afterFrame=True, beforeHints=True, blended=0
            ), layer

        def unreadable_mask():
            """A mask that answers 404 gives no fill and no alert; an empty one is not asked for."""
            want = {mask_file(name): len(samples) for name in ("보드", "나사", "케이블")}
            assert object_fetches() == want, (object_fetches(), want)
            expect(page.locator('[data-sample-fill="%d"]' % ids["나사"])).to_have_count(0)
            expect(page.locator('[data-sample-fill="%d"]' % ids["트레이"])).to_have_count(0)
            assert alerts() == alerts_before, (alerts(), alerts_before)

        def zoom_steps():
            """The fill follows the frame at every zoom step (100 → 150 → 225 %)."""
            x0, y0, x1, y1 = OBJECTS["보드"][2]
            report["zoom"] = {}
            for step in ("100%", "150%", "225%"):
                expect(zoom).to_have_text(step)
                g = geometry(ids["보드"])
                want = [
                    g["img"][0] + x0 / WIDTH * g["img"][2],
                    g["img"][1] + y0 / HEIGHT * g["img"][3],
                    (x1 - x0) / WIDTH * g["img"][2],
                    (y1 - y0) / HEIGHT * g["img"][3],
                ]
                worst = max(
                    [abs(a - b) for a, b in zip(g["svg"], g["img"])]
                    + [abs(a - b) for a, b in zip(g["path"], want)]
                )
                report["zoom"][step] = dict(
                    frame_width_px=round(g["img"][2], 2), worst_px=round(worst, 3)
                )
                assert worst <= 1, (step, g, want)
                if step != "225%":
                    tools.get_by_role("button", name="확대", exact=True).click()
            tools.get_by_role("button", name="맞춤", exact=True).click()
            expect(fills).to_have_count(2)

        def outline_and_name():
            """The open object is outlined and named; closing it removes both."""
            token = tokens()
            chip("보드").click()
            expect(editor.get_by_label("객체 이름")).to_have_value("보드")
            expect(outline).to_have_count(1)
            expect(label).to_have_text("보드")
            expect(fills).to_have_count(2)
            expect(outline).to_have_attribute("data-sample-outline", str(ids["보드"]))
            strokes = outline.locator("path").evaluate_all(
                """els => els.map(e => {
                    const p = getComputedStyle(e);
                    return [p.stroke, p.strokeWidth, p.fill, e.getAttribute('vector-effect')];
                })"""
            )
            # A wider dark halo, then the line in the kind's colour.
            assert [stroke[1:] for stroke in strokes] == [
                ["5px", "none", "non-scaling-stroke"],
                ["2px", "none", "non-scaling-stroke"],
            ], strokes
            assert strokes[1][0] == rgb(token["protect"]) != strokes[0][0], strokes
            frame_box()
            g = geometry(ids["보드"])
            chip_box = label.bounding_box()
            report["label"] = dict(
                gap_px=round(g["path"][1] - (chip_box["y"] + chip_box["height"]), 2),
                left_offset_px=round(chip_box["x"] - g["path"][0], 2),
                height_px=chip_box["height"],
            )
            assert (
                close(report["label"]["gap_px"], 6)
                and close(report["label"]["left_offset_px"], 0)
                and close(chip_box["height"], 20, 0.5)
            ), report["label"]
            close_object()
            expect(outline).to_have_count(0)
            expect(label).to_have_count(0)
            expect(fills).to_have_count(2)

        def name_inside_frame():
            """The name stays inside the frame when the mask touches the top-right corner."""
            chip("케이블").click()
            expect(label).to_have_text("케이블")
            expect(outline).to_have_attribute("data-kind", "replace")
            frame_box()
            g = geometry(ids["케이블"])
            chip_box = label.bounding_box()
            report["label_clamped"] = dict(
                top_inside_px=round(chip_box["y"] - g["img"][1], 2),
                right_inside_px=round(
                    g["img"][0] + g["img"][2] - (chip_box["x"] + chip_box["width"]), 2
                ),
            )
            assert (
                report["label_clamped"]["top_inside_px"] >= -0.5
                and report["label_clamped"]["right_inside_px"] >= -0.5
            ), report["label_clamped"]

        def check_box():
            """The check box hides fills, outline and name; showing them downloads nothing."""
            chip("보드").click()
            expect(outline).to_have_count(1)
            expect(overlay_box).to_have_count(1)
            title = tools.locator("label.segmentation-canvas-tools__mask").get_attribute("title")
            assert title == "마지막 샘플이 찾은 객체를 남길 색·제거할 색으로 칠합니다.", title
            before = object_fetches()
            overlay_box.uncheck()
            for part in (cover, fills, outline, label):
                expect(part).to_have_count(0)
            expect(overlay_box).to_have_count(1)  # still there to switch them back on
            overlay_box.check()
            expect(cover).to_have_count(0)
            expect(fills).to_have_count(2)
            expect(outline).to_have_count(1)
            expect(label).to_have_text("보드")
            assert object_fetches() == before, (object_fetches(), before)

        def themes():
            """The colours are the theme's tokens; globals.css holds the dark ones."""
            declared = dict(
                re.findall(
                    r"(--seg-(?:protect|replace)):\s*(#[0-9a-fA-F]{6})",
                    (Path(__file__).resolve().parents[2] / "src/app/globals.css").read_text(
                        encoding="utf-8"
                    ),
                )
            )
            original_theme = page.evaluate("document.documentElement.getAttribute('data-theme')")
            report["theme"] = {}
            try:
                for theme in ("light", "dark"):
                    page.evaluate(
                        "t => document.documentElement.setAttribute('data-theme', t)", theme
                    )
                    token = tokens()
                    styles = fill_styles()
                    report["theme"][theme] = [styles[0][2], styles[1][2]]
                    assert [styles[0][2], styles[1][2]] == [
                        rgb(token["protect"]),
                        rgb(token["replace"]),
                    ], (theme, styles, token)
                    if theme == "dark":
                        assert [styles[0][2], styles[1][2]] == [
                            rgb(declared["--seg-protect"]),
                            rgb(declared["--seg-replace"]),
                        ], (styles, declared)
            finally:
                page.evaluate(
                    """t => t
                        ? document.documentElement.setAttribute('data-theme', t)
                        : document.documentElement.removeAttribute('data-theme')""",
                    original_theme,
                )
            page.screenshot(path=str(out / "fills.png"))

        def point_click():
            """In point mode a click on a filled region adds a point, which drops the sample."""
            chip("보드").click()
            page.get_by_role("tab", name="Labeling", exact=True).click()
            page.get_by_role("button", name="포함점 찍기 (+)", exact=True).click()
            expect(outline).to_have_count(1)
            points = page.locator(".segmentation-point")
            before = points.count()
            box = frame_box()
            page.mouse.click(box["x"] + box["width"] * 0.3, box["y"] + box["height"] * 0.3)
            expect(points).to_have_count(before + 1)
            # No fill left: no check box either.
            for part in (cover, fills, outline, label, overlay_box):
                expect(part).to_have_count(0)

        def frame_move():
            """Moving one frame removes all of it, the check box too."""
            expect(overlay_box).to_have_count(1)
            page.locator(".segmentation-canvas-scroll").focus()
            page.keyboard.press("ArrowRight")
            expect(image).to_have_attribute("alt", re.compile("프레임 1$"))
            for part in (cover, fills, outline, label, overlay_box):
                expect(part).to_have_count(0)

        def nothing_to_fill():
            """A sample with nothing to fill: no check box, nothing on the frame, but its result.

            First no object has pixels (no object PNG is asked for), then every object PNG
            answers 404."""
            expect(overlay_box).to_have_count(1)
            report["no_fill"] = {}
            for key in ("empty", "all404"):
                mode[key] = True
                try:
                    taken, before = len(samples), object_fetches()
                    page.get_by_role("button", name="현재 프레임 샘플", exact=True).click()
                    want = (
                        before
                        if key == "empty"
                        else {
                            **before,
                            **{
                                mask_file(name): before.get(mask_file(name), 0) + 1
                                for name in ("보드", "나사", "케이블")
                            },
                        }
                    )
                    for _ in range(100):
                        if len(samples) > taken and object_fetches() == want:
                            break
                        page.wait_for_timeout(100)
                    assert len(samples) == taken + 1, (key, len(samples), taken)
                    page.wait_for_timeout(1000)
                    assert object_fetches() == want, (key, object_fetches(), want)
                    for part in (cover, fills, outline, label, overlay_box):
                        expect(part).to_have_count(0)
                    expect(
                        page.get_by_role("img", name="현재 프레임 분할 샘플", exact=True)
                    ).to_be_visible()
                    report["no_fill"][key] = dict(
                        check_box=overlay_box.count(), fills=fills.count(), cover=cover.count()
                    )
                finally:
                    mode[key] = False
            assert alerts() == alerts_before, (alerts(), alerts_before)

        take_sample()
        for name, body in (
            ("fills by kind", fills_by_kind),
            ("unreadable mask", unreadable_mask),
            ("zoom", zoom_steps),
            ("outline and name", outline_and_name),
            ("name kept inside", name_inside_frame),
            ("check box", check_box),
            ("themes", themes),
            ("point click", point_click),
            ("frame move", frame_move),
            ("nothing to fill", nothing_to_fill),
        ):
            scenario(name, body)

        unreadable = mask_file("나사")
        mask_lines = [
            line
            for line in console
            if "404" in line[0] and (not line[1] or "/artifacts/object-" in line[1])
        ]
        report.update(
            scenarios=results,
            samples=len(samples),
            fetched=fetched,
            console_errors=console,
            page_errors=errors,
            alerts_before=alerts_before,
            alerts_after=alerts(),
        )
        (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        failed = {name: result for name, result in results.items() if result != "pass"}
        assert not failed, failed
        assert not errors, errors
        assert not blocked, blocked
        # One download of the unreadable mask per sample that has object pixels, and no more
        # browser lines than 404 answers.
        assert (
            fetched[unreadable] == counted["with_pixels"] and len(mask_lines) <= counted["refused"]
        ), (fetched, counted, console)
        assert alerts() == alerts_before, (alerts(), alerts_before)
        print(
            "PASS: %d scenarios: fills by kind, outline and name, check box, frame move, "
            "point click, unreadable mask, zoom, themes, nothing to fill" % len(results)
        )
        browser.close()


if __name__ == "__main__":
    main()
