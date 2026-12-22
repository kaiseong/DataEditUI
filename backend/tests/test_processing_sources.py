import pytest

from datasetui.official.sources import private_sources
from datasetui.transform_errors import CurationTransformError


def test_upstream_only_receives_independent_copies_even_on_failure(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    original = root / "data"
    original.write_bytes(b"original")
    with pytest.raises(RuntimeError):
        with private_sources([root], tmp_path) as copies:
            target = copies[0] / "data"
            assert target.stat().st_ino != original.stat().st_ino
            target.write_bytes(b"upstream mutation")
            raise RuntimeError("upstream failed")
    assert original.read_bytes() == b"original"
    assert list(tmp_path.glob(".official-inputs-*")) == []


def test_private_capture_rejects_root_and_child_symlinks(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    link = tmp_path / "link"
    link.symlink_to(root, target_is_directory=True)
    with pytest.raises(CurationTransformError):
        with private_sources([link], tmp_path):
            pytest.fail("unsafe source accepted")
    (root / "link").symlink_to(tmp_path)
    with pytest.raises(CurationTransformError):
        with private_sources([root], tmp_path):
            pytest.fail("unsafe child accepted")


def test_concurrent_original_change_is_detected_before_publish(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    data = root / "data"
    data.write_bytes(b"original")
    with pytest.raises(CurationTransformError, match="Original source changed"):
        with private_sources([root], tmp_path):
            data.write_bytes(b"concurrent user edit")
    assert data.read_bytes() == b"concurrent user edit"


def _source(tmp_path):
    root = tmp_path / "source"
    (root / "data").mkdir(parents=True)
    (root / "data/a.bin").write_bytes(b"a" * 3000)
    (root / "b.bin").write_bytes(b"b" * 1000)
    return root


def test_stat_check_copies_without_hashing_and_reports_bytes(tmp_path, monkeypatch):
    import datasetui.official.operations as operations

    root = _source(tmp_path)

    def no_hash(*args, **kwargs):
        raise AssertionError("the stat check reads no source file twice")

    monkeypatch.setattr(operations, "inventory", no_hash)
    monkeypatch.delenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", raising=False)
    events = []
    with private_sources([root], tmp_path, on_progress=events.append) as copies:
        assert (copies[0] / "data/a.bin").read_bytes() == b"a" * 3000
    assert {event["unit"] for event in events} == {"bytes"}
    assert events[-1]["completed"] == events[-1]["total"] == 4000


def test_hash_checks_stay_available_and_report_every_pass(tmp_path, monkeypatch):
    root = _source(tmp_path)
    monkeypatch.setenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", "0")
    events = []
    with private_sources([root], tmp_path, on_progress=events.append):
        pass
    labels = {event["current_item"].split(" · ")[0] for event in events}
    assert labels == {"원본 해시 확인", "원본 보호용 복사"}
    assert events[-1]["completed"] == events[-1]["total"] == 3 * 4000


@pytest.mark.parametrize("stat_check", ["0", "1"])
def test_same_size_rewrite_with_restored_mtime_is_detected(
    tmp_path, monkeypatch, stat_check
):
    import os

    root = _source(tmp_path)
    monkeypatch.setenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", stat_check)
    target = root / "b.bin"
    with pytest.raises(CurationTransformError, match="Original source changed"):
        with private_sources([root], tmp_path):
            before = target.stat()
            target.write_bytes(b"c" * 1000)
            os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))


def test_a_recent_rewrite_the_stat_identity_misses_is_hashed_again(
    tmp_path, monkeypatch
):
    import datasetui.official.sources as sources

    root = _source(tmp_path)  # written just now, so inside the recent window
    monkeypatch.delenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", raising=False)
    # A second write within one coarse NAS timestamp tick keeps the identity.
    monkeypatch.setattr(sources, "_tree_identity", lambda root: "unchanged")
    with pytest.raises(CurationTransformError, match="Original source changed"):
        with private_sources([root], tmp_path):
            (root / "b.bin").write_bytes(b"c" * 1000)


def test_files_changed_before_the_recent_window_are_not_hashed_again(
    tmp_path, monkeypatch
):
    import datasetui.content_integrity as content_integrity
    import datasetui.official.sources as sources

    root = _source(tmp_path)
    monkeypatch.delenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", raising=False)
    # As if every file last changed long before the copy started.
    monkeypatch.setattr(sources, "RECENT_CHANGE_NS", -(10**18))
    hashed = []
    monkeypatch.setattr(
        content_integrity, "hash_regular_file", lambda path: hashed.append(path)
    )
    with private_sources([root], tmp_path):
        pass
    assert hashed == []


@pytest.mark.parametrize("stat_check", ["0", "1"])
def test_checks_of_the_private_copy_reuse_the_digests_taken_while_copying(
    tmp_path, monkeypatch, stat_check
):
    """The official operation's before/after inventories of its private
    copy read only files that changed since the copy (stat check on)."""
    import os

    import datasetui.content_integrity as content_integrity
    from datasetui.official.operations import _private_inventory

    root = _source(tmp_path)
    monkeypatch.setenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", stat_check)
    original = content_integrity.hash_regular_file
    hashed = []

    def counting(path):
        hashed.append(path.name)
        return original(path)

    with private_sources([root], tmp_path) as copies:
        monkeypatch.setattr(content_integrity, "hash_regular_file", counting)
        before = _private_inventory(copies[0])
        assert sorted(hashed) == ([] if stat_check == "1" else ["a.bin", "b.bin"])
        hashed.clear()
        # An upstream rewrite (a later timestamp tick than the copy's write).
        rewritten = copies[0] / "b.bin"
        rewritten.write_bytes(b"x" * 1000)
        os.utime(rewritten, ns=(1_000_000_000, 1_000_000_000))
        after = _private_inventory(copies[0])
        assert "b.bin" in hashed
        assert after != before
        monkeypatch.setattr(content_integrity, "hash_regular_file", original)
