"""The 분포 통계 재계산 option of a Trim recipe: off by default, saved as chosen, and forced
on by a Relative Action profile."""

import json
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import argument_parser, launch, new_context, prepare


def main():
    args = argument_parser(__doc__, "curate_statistics").parse_args()
    out = prepare(args)
    owner = "00000000-0000-0000-0000-000000000001"
    dataset = dict(
        id=owner,
        name="statistics-fixture",
        available=True,
        storage_area="raw",
        relative_path="fixture",
        readiness="ready",
        codebase_version="v3.0",
        robot_type="rby1",
        total_episodes=2,
        total_frames=20,
        fps=10,
        total_tasks=1,
        fingerprint="a" * 64,
        scan_error=None,
        first_seen_at="2026-01-15T00:00:00Z",
        last_seen_at="2026-01-15T00:00:00Z",
    )
    recipes, posts, errors, blocked = [], [], [], []

    def route_api(route):
        request = route.request
        path = urlsplit(request.url).path
        value = []
        if path.endswith("/profiles"):
            value = [dict(id=owner, name="검증 사용자", archived_at=None)]
        elif path.endswith("/system/health"):
            value = {"ok": True}
        elif path.endswith("/system/resources"):
            value = dict(
                enabled=False,
                healthy=True,
                active_jobs=0,
                max_parallel_jobs=3,
                queued_jobs=0,
            )
        elif path.endswith("/flags"):
            value = dict(
                dataset_id=owner,
                dataset_fingerprint=dataset["fingerprint"],
                profile_id=owner,
                revision=0,
                episode_indices=[0],
                updated_at=None,
            )
        elif path.endswith("/files/meta/info.json"):
            value = dict(
                features={
                    key: dict(dtype="float32", shape=[1], names=["joint"])
                    for key in ["action", "observation.state"]
                }
            )
        elif path.endswith("/recipes"):
            if request.method == "POST":
                payload = request.post_data_json
                posts.append(payload)
                value = dict(
                    **payload,
                    id=str(len(posts)),
                    dataset_id=owner,
                    dataset_fingerprint=dataset["fingerprint"],
                    archived_at=None,
                    revision=1,
                    created_at="2026-01-15T00:00:00Z",
                    updated_at="2026-01-15T00:00:00Z",
                )
                recipes.append(value)
            else:
                value = recipes
        elif path.endswith("/relative-scratch"):
            value = dict(limit_bytes=10 * 2**30, episode_lengths={"0": 10, "1": 10})
        elif path == "/api/v1/datasets/" + owner:
            value = dataset
        elif request.method not in ("GET", "HEAD"):
            raise AssertionError("Unexpected mutation: " + path)
        route.fulfill(status=200, content_type="application/json", body=json.dumps(value))

    with sync_playwright() as p:
        browser = launch(p)
        context = new_context(browser, args.url, owner, route_api, blocked)
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        try:
            page.goto(args.url.rstrip("/") + "/datasets/" + owner + "/curate")
            page.get_by_role("checkbox", name="자동 Trim 사용").check()
            # The statistics option sits in the closed "Trim 고급 설정" disclosure.
            page.get_by_text("Trim 고급 설정", exact=False).click()
            toggle = page.get_by_role("checkbox", name="분포 통계 재계산")
            expect(toggle).not_to_be_checked()
            for enabled in [False, True]:
                toggle.set_checked(enabled)
                page.get_by_role("textbox", name="Recipe 이름").fill("stats-" + str(enabled))
                page.get_by_role("button", name="Recipe 저장").click()
                expect(
                    page.get_by_role("heading", name="stats-" + str(enabled), exact=True)
                ).to_be_visible()
                assert posts[-1]["trim_config"]["recompute_statistics"] is enabled
            toggle.uncheck()
            relative = page.get_by_role("checkbox", name="Relative Action 프로필 포함")
            relative.check()
            expect(toggle).to_be_checked()
            expect(toggle).to_be_disabled()
            relative.uncheck()
            expect(toggle).not_to_be_checked()
            expect(toggle).to_be_enabled()
            toggle.scroll_into_view_if_needed()
            page.screenshot(path=str(out / "statistics-option.png"))
            assert not errors, errors
            assert not blocked, blocked
            print(
                "PASS: statistics option off by default, saved off and on, "
                "forced on by Relative Action"
            )
            (out / "report.json").write_text(
                json.dumps(
                    dict(
                        passed=True,
                        checks=[
                            "default-off",
                            "save-off",
                            "save-on",
                            "relative-required",
                            "restore-selection",
                        ],
                        page_errors=errors,
                    ),
                    indent=2,
                )
            )
        except Exception:
            page.screenshot(path=str(out / "failure.png"))
            raise
        finally:
            browser.close()


if __name__ == "__main__":
    main()
