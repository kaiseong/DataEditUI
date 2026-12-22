"""A PC copy sends the dataset's own files and hashes them while it
sends them (DATASETUI_PC_COPY_DIRECT); with the switch off it reads its
private staging copy once to verify it, the transfer size comes from the
verified manifest and the check after the transfer reuses the verified
digests of unchanged files. The PC destination is checked before the dataset
is hashed."""

from __future__ import annotations

import stat
import sys
from dataclasses import replace
from types import SimpleNamespace

import pytest

import datasetui.content_integrity as content_integrity
import datasetui.delivery.transfer as transfer
from test_delivery import _pass_gate, _registered

from datasetui.database import RecipeRevisionMismatchError
from datasetui.delivery.transfer import copy_to_pc_with_key
from datasetui.transform_errors import DeliveryDestinationExistsError


def _pc_job(tmp_path, **switches):
    settings, database, dataset, profile, source = _registered(tmp_path)
    _pass_gate(database, dataset, profile)
    known_hosts = tmp_path / "known_hosts"
    known_hosts.write_text("test host key", encoding="utf-8")
    private_key = tmp_path / "id_ed25519"
    private_key.write_text("test private key", encoding="utf-8")
    settings = replace(
        settings,
        ssh_known_hosts_path=known_hosts,
        ssh_private_key_path=private_key,
        **switches,
    )
    payload = {key: dataset[key] for key in ("fingerprint", "storage_area", "relative_path")}
    payload.update(
        dataset_id=dataset["id"],
        host="192.168.0.51",
        port=22,
        username="researcher",
        destination="~/pick",
    )
    job, _ = database.create_job(
        kind="datasets.copy_pc_key",
        queue_name="io",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="pc-passes",
    )
    database.claim_job(job["id"], worker_id="copy-worker", lease_seconds=120)
    return settings, database, payload, job, source


class FakeSftp:
    """In-memory remote: sent files by remote path, folders, renames."""

    def __init__(self, existing=(), on_put=None):
        self.files: dict[str, bytes] = {}
        self.folders: set[str] = set()
        self.existing = set(existing)
        self.renamed = False
        self.removed: list[str] = []
        self.on_put = on_put
        self.sent: list[str] = []

    def normalize(self, value):
        return "/home/researcher"

    def lstat(self, path):
        if path in self.existing or path in self.folders:
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755)
        raise FileNotFoundError(path)

    def mkdir(self, path):
        self.folders.add(path)

    def put(self, local, remote):
        self.sent.append(local)
        with open(local, "rb") as handle:
            self.files[remote] = handle.read()

    def putfo(self, handle, remote, file_size=0, callback=None):
        if self.on_put is not None:
            self.on_put(remote)
        data = b""
        while block := handle.read(32768):
            data += block
            if callback is not None:
                callback(len(data), file_size)
        self.files[remote] = data
        self.sent.append(remote)

    def rename(self, source, target):
        self.renamed = True

    def listdir_attr(self, path):
        return []

    def rmdir(self, path):
        self.removed.append(path)

    def close(self):
        return None


def _fake_paramiko(monkeypatch, sftp, connections=None):
    class FakeClient:
        def load_host_keys(self, path):
            return None

        def set_missing_host_key_policy(self, policy):
            return None

        def connect(self, **kwargs):
            if connections is not None:
                connections.append(kwargs["hostname"])

        def open_sftp(self):
            return sftp

        def close(self):
            return None

    monkeypatch.setitem(
        sys.modules, "paramiko", SimpleNamespace(SSHClient=FakeClient, RejectPolicy=object)
    )


def _run(settings, database, payload, job):
    return copy_to_pc_with_key(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job["id"],
        worker_id="copy-worker",
    )


@pytest.mark.parametrize("reuse", [True, False])
def test_the_staging_copy_is_read_once_or_twice(tmp_path, monkeypatch, reuse):
    settings, database, payload, job, _ = _pc_job(
        tmp_path, pc_copy_direct=False, pc_copy_recheck_reuse=reuse
    )
    sftp = FakeSftp()
    _fake_paramiko(monkeypatch, sftp)
    original = content_integrity.hash_regular_file
    staged_reads: list[str] = []

    def counting(path):
        if "pc-copies" in str(path):
            staged_reads.append(str(path))
        return original(path)

    monkeypatch.setattr(content_integrity, "hash_regular_file", counting)
    result = _run(settings, database, payload, job)

    assert result["ok"] is True and sftp.renamed
    assert sorted(set(staged_reads)) == sorted(sftp.sent)
    # Verified once; with the reuse switch off, read again after the transfer.
    assert len(staged_reads) == len(sftp.sent) * (1 if reuse else 2)


def test_a_direct_transfer_sends_the_dataset_hashed_once_without_staging(
    tmp_path, monkeypatch
):
    settings, database, payload, job, source = _pc_job(tmp_path)
    sftp = FakeSftp()
    connections: list[str] = []
    _fake_paramiko(monkeypatch, sftp, connections)
    original = content_integrity.hash_regular_file
    hashed: list[str] = []

    def counting(path):
        hashed.append(str(path))
        return original(path)

    monkeypatch.setattr(content_integrity, "hash_regular_file", counting)
    result = _run(settings, database, payload, job)

    assert result["ok"] is True and sftp.renamed
    files = sorted(path for path in source.rglob("*") if path.is_file())
    # Every byte reached the remote folder as it is on the NAS.
    assert sorted(sftp.files.values()) == sorted(path.read_bytes() for path in files)
    assert result["files"] == len(files)
    # No staging copy; the NAS files are hashed for the gate check only (the
    # transfer hashes what it sends itself).
    assert not (settings.staging_root / "pc-copies").exists()
    assert sorted(hashed) == sorted(str(path) for path in files)
    # The destination check and the transfer each connect once.
    assert connections == ["192.168.0.51", "192.168.0.51"]


def test_a_file_changed_during_a_direct_transfer_is_never_named(tmp_path, monkeypatch):
    settings, database, payload, job, source = _pc_job(tmp_path)
    info = source / "meta/info.json"

    def change_info(remote):
        # Changed after the gate check, before it is sent: same length.
        if remote.endswith("/data/chunk-000/episode_000000.parquet"):
            content = info.read_bytes()
            info.write_bytes(content[:-1] + (b" " if content[-1:] != b" " else b"\n"))

    sftp = FakeSftp(on_put=change_info)
    _fake_paramiko(monkeypatch, sftp)
    with pytest.raises(RecipeRevisionMismatchError):
        _run(settings, database, payload, job)
    assert not sftp.renamed
    # The hidden folder of the failed transfer is removed.
    assert len(sftp.removed) == 1 and ".datasetui-incoming-" in sftp.removed[0]


def test_a_file_changing_while_it_is_sent_fails_the_transfer(tmp_path, monkeypatch):
    settings, database, payload, job, source = _pc_job(tmp_path)
    target = next(path for path in sorted(source.rglob("*.parquet")))

    class Changing(FakeSftp):
        def putfo(self, handle, remote, file_size=0, callback=None):
            if remote.endswith(target.name):
                with target.open("ab") as appended:
                    appended.write(b"more rows")
            super().putfo(handle, remote, file_size, callback)

    sftp = Changing()
    _fake_paramiko(monkeypatch, sftp)
    with pytest.raises(RecipeRevisionMismatchError):
        _run(settings, database, payload, job)
    assert not sftp.renamed


def test_an_existing_pc_destination_fails_before_the_dataset_is_hashed(
    tmp_path, monkeypatch
):
    settings, database, payload, job, _ = _pc_job(tmp_path)
    monkeypatch.setattr(
        transfer,
        "gated_source",
        lambda *args, **kwargs: pytest.fail("hashed the dataset for a taken folder"),
    )
    sftp = FakeSftp(existing={"/home/researcher/pick"})
    _fake_paramiko(monkeypatch, sftp)
    with pytest.raises(DeliveryDestinationExistsError):
        _run(settings, database, payload, job)
    # The check creates nothing on the PC.
    assert sftp.folders == set() and sftp.files == {}


def test_a_linked_parent_folder_fails_before_the_dataset_is_hashed(
    tmp_path, monkeypatch
):
    settings, database, payload, job, _ = _pc_job(tmp_path)
    payload = {**payload, "destination": "~/data/pick"}
    monkeypatch.setattr(
        transfer,
        "gated_source",
        lambda *args, **kwargs: pytest.fail("hashed the dataset for an unsafe folder"),
    )

    class Linked(FakeSftp):
        def lstat(self, path):
            if path == "/home/researcher/data":
                return SimpleNamespace(st_mode=stat.S_IFLNK | 0o777)
            if path in {"/home", "/home/researcher"}:
                return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755)
            raise FileNotFoundError(path)

    sftp = Linked()
    _fake_paramiko(monkeypatch, sftp)
    with pytest.raises(transfer.CurationTransformError, match="unsafe"):
        _run(settings, database, payload, job)
    assert sftp.folders == set()


def test_sending_reports_bytes_within_a_large_file(tmp_path, monkeypatch):
    source = tmp_path / "source"
    source.mkdir()
    (source / "large.bin").write_bytes(b"x" * (3 * 1024 * 1024 + 5))
    monkeypatch.setattr(transfer, "_SEND_REPORT_BYTES", 1024 * 1024)
    events: list[dict] = []
    digests: dict = {}
    files, total = transfer._sftp_tree(
        FakeSftp(),
        source,
        "/incoming",
        on_progress=events.append,
        total_bytes=3 * 1024 * 1024 + 5,
        digests=digests,
    )
    assert (files, total) == (1, 3 * 1024 * 1024 + 5)
    completed = [event["completed"] for event in events]
    assert completed == sorted(completed) and len(completed) >= 4
    assert completed[-1] == total
    size, digest = digests["large.bin"]
    assert size == total
    assert digest == content_integrity.hash_regular_file(source / "large.bin")[1]
