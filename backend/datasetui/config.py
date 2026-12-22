from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True, slots=True)
class Settings:
    database_path: Path
    redis_url: str
    allowed_origins: tuple[str, ...]
    nas_root: Path
    cache_root: Path
    staging_root: Path
    jobs_root: Path
    hf_read_token: str | None = None
    hf_write_token: str | None = None
    hf_upload_configured: bool = False
    ssh_private_key_path: Path = Path("/data/ssh-private/id_ed25519")
    ssh_known_hosts_path: Path = Path("/data/ssh-known-hosts/known_hosts")
    hf_import_max_bytes: int = 2_000_000_000_000
    dataset_scan_max_depth: int = 6
    job_timeout_seconds: int = 900
    validation_timeout_seconds: int = 3600
    # Export gate checks and delivery preflights hash the whole dataset twice
    # and decode every video frame.
    export_gate_timeout_seconds: int = 86400
    merge_timeout_seconds: int = 86400
    trim_timeout_seconds: int = 86400
    # Curation without trim/relative/annotation (Flag-excluded copies, Train/Eval
    # splits) and v2.1 conversion still read and copy the whole source.
    curation_timeout_seconds: int = 86400
    conversion_timeout_seconds: int = 86400
    # Requests slower than this are logged with thread-pool statistics.
    slow_request_seconds: float = 2.0
    relative_timeout_seconds: int = 86400
    io_job_timeout_seconds: int = 86_400
    job_lease_seconds: int = 120
    job_heartbeat_seconds: int = 20
    # A job whose worker died this many times fails instead of starting over
    # again (worker_lost_repeated); 0 = retry without limit.
    job_max_attempts: int = 3
    sam3_checkpoint: Path | None = None
    sam3_checkpoint_sha256: str = ""
    segmentation_max_frames: int = 3600
    # Starting weights of keep-model training (a YOLO -seg checkpoint); its SHA-256
    # is checked when one is given.
    keep_model_base: Path | None = None
    keep_model_base_sha256: str = ""
    # Robot profile assets (URDF + meshes); None = the package's bundled assets/.
    robot_assets_root: Path | None = None
    credential_redis_url: str | None = None
    credential_ttl_seconds: int = 86400
    # Release name and source commit shown in the workbench (DATASETUI_RELEASE,
    # DATASETUI_COMMIT).
    release: str = ""
    commit: str = ""
    # Jobs that copy a whole dataset into staging_root reserve its size first and
    # fail at once when less than staging_min_free_bytes would stay free.
    staging_space_check: bool = True
    staging_min_free_bytes: int = 2 * 1024**3
    # Verified source file digests persist in cache_root/integrity, so a new
    # worker process (every RQ job) re-reads only files whose identity changed.
    file_digest_cache: bool = True
    # Segmentation exports hash each file while copying it instead of reading
    # the copy again, and processed-only exports copy just the kept episodes.
    segmentation_export_fast_copy: bool = True
    # With the fast copy, a processed-only export decodes its approved cameras
    # from the verified source (whose decoded videos must keep their file
    # identity until the last source check) instead of copying their original
    # videos first; off, they are copied.
    segmentation_export_direct_decode: bool = True
    # An export decodes each approved range from the keyframe before it (when
    # the timestamps number the frames exactly) instead of from frame 0.
    segmentation_export_seek: bool = True
    # Segmentation exports and v2.1 conversions keep the export gate they pass
    # as a validation run of the published dataset (and of a conversion's
    # source), and a conversion reuses its source's recorded passing gate while
    # the source's content manifest matches it. Off: nothing is recorded and a
    # conversion always checks its source again.
    record_job_export_gates: bool = True
    # Publishing a job's output to derived/ hashes each staged file while
    # copying it instead of in a pass before the copy; the NAS copy is still
    # read back and compared.
    publish_hash_while_copy: bool = True
    # The check after a PC transfer reuses the digests taken when the private
    # staging copy was verified, for files whose identity is unchanged.
    pc_copy_recheck_reuse: bool = True
    # A PC transfer sends the dataset's own files, hashing each byte as it is
    # sent, and names the remote folder only when every file matches the
    # verified manifest: no private staging copy. Off: the dataset is
    # copied to staging, verified there and sent from the copy.
    pc_copy_direct: bool = True
    # Merge requests bind and apply the requesting profile's task overrides.
    # Off: merges keep the sources' tasks; leaving flagged episodes out stays
    # available.
    merge_apply_task_overrides: bool = True
    # Per-object SAM tracks kept in cache_root/segmentation-tracks.
    segmentation_track_cache_entries: int = 2000
    # New SAM tracks are keyed by the clip's source video file (sha256, range,
    # fps) instead of the whole dataset's fingerprint (object-track-cache-v3);
    # off, tracks are stored and looked up by the dataset fingerprint only (v2).
    segmentation_track_cache_video_key: bool = True
    # The track caches' and preview folders' size and their disks' free space
    # are logged (at most every 10 minutes); track caches above this are logged
    # as a warning. Nothing is deleted for it; 0 = no warning.
    segmentation_track_cache_warn_bytes: int = 100 * 1024**3
    # The same line is a warning when a disk of the track caches or preview
    # folders has less free space than this; 0 = no warning.
    segmentation_min_free_bytes: int = 50 * 1024**3
    # A preview clip is decoded from the keyframe before the episode's first
    # frame (when the timestamps number the frames exactly) instead of from
    # frame 0, and the manifest's source frame count is read from the container.
    segmentation_clip_seek: bool = True
    # A new preview copies original.mp4 of the last finished preview of the
    # same clip (dataset revision, episode, camera, frame count), hashed while
    # copied against the sha256 that preview recorded, instead of encoding it.
    segmentation_clip_reuse: bool = True
    # Preview files (videos, overlay, candidate images) are sent with their
    # verified sha256 as ETag and "no-cache": a browser that has the same bytes
    # gets 304 after the server checked the file again, instead of no-store.
    segmentation_artifact_etag: bool = True
    # Single-frame sample masks per object are kept in
    # cache_root/segmentation-sample-tracks, keyed by the frame's pixels and
    # the object's prompts: background, margin and render changes skip SAM.
    segmentation_sample_cache: bool = True
    # An episode apply starts each object chosen as text + candidates on one
    # frame from the mask the frame sample shows for it there (computed again
    # with the sample's functions, held in memory as an anchor for the run).
    # Off: such objects re-identify the candidate in the episode.
    segmentation_start_from_sample: bool = True
    # Preview mask passes after SAM run frames on a few threads, protect masks
    # without a manual region are not rewritten, and the published preview's
    # fingerprint reuses the digests its artifact manifest just read.
    segmentation_fast_postprocess: bool = True
    # The robot body detection child process that answered a whole clip serves
    # the next robot track instead of exiting, so a batch starts it (and, with
    # DATASETUI_SAM3_REUSE_PREDICTOR=1, loads its SAM 3 image model) once
    # instead of once per track. A track that stops early, an in-process
    # detector and a CUDA out-of-memory retry stop it. Its model then stays on
    # the GPU next to the video predictor between tracks: turn it on only when
    # the GPU has room for both.
    robot_detect_keep_process: bool = False
    # A new robot-body calibration gives a wrist camera the fine own-gripper
    # lookup (finger fit v4: the bare fingers per 0.01 of opening for every
    # frame, the openings of a short window for a moving gripper, the picture's
    # opening where a held part stops the fingers; no held part in the mask).
    # Off: v3 lookups. Existing calibrations apply as they are either way.
    robot_body_wrist_fine_lut: bool = True
    # A workspace save revokes only the approvals (single previews and batch
    # items of that episode and camera) whose preview was made from other
    # objects than the ones saved; off, every such approval is revoked.
    segmentation_keep_matching_approvals: bool = True
    # A job that verifies a source version (load_source) keeps its per-file
    # sha256 once (segmentation_source_files), so a later change of the
    # version lists the files and the batch videos reading them. Off, a
    # change is still recorded and shown, without files.
    segmentation_source_file_records: bool = True
    # Editor frames (GET .../frame) may be kept by the browser this many
    # seconds: a frame token pins the verified video bytes, so the same address
    # always answers the same picture (or an error). 0 sends no-store.
    segmentation_frame_cache_seconds: int = 86400
    # When only an episode camera's metadata changed (meta/info.json) and its
    # video file, start and frame count are provably the same, saved objects
    # can be kept on the current source (workspace rebind) and candidates
    # picked before the change stay valid. Off: any metadata change requires
    # clearing the objects and detecting candidates again.
    segmentation_rebind_same_video: bool = True
    # Curation, merge, v2.1 conversion and segmentation exports register just
    # their published output (one row) instead of rescanning all of derived/;
    # off, they rescan derived/ (and wait for trash moves).
    output_single_registration: bool = True
    # 새로 확인 skips the per-file safety walk of a dataset whose recorded
    # directories (device, inode, mtime) are all unchanged; off, every scan
    # walks every file of every ready dataset.
    scan_reuse_unchanged_trees: bool = True
    # The area walk of 새로 확인 does not list a found dataset's meta, data,
    # videos and images folders (its own check walks them once), so a folder
    # there that cannot be read marks that dataset invalid instead of failing
    # the area's scan, and datasets nested in those folders are not looked
    # for. Off: only meta/ is skipped.
    scan_prune_dataset_folders: bool = True
    # When 새로 확인 walks a v3.0 dataset, it reads meta/episodes (the chunk
    # and file index columns) and the end of each data parquet it points to:
    # the file count warning then names episodes meta/episodes lacks, data
    # and video files it points to that are missing, and data files cut
    # short. Off: v3.0 only expects one data file and one file per camera.
    # A warning only either way; readiness does not change.
    scan_v30_episode_files: bool = True
    # When 새로 확인 or an output registration walks a dataset (new, or its
    # folders changed), it reads the ends of every .mp4 (top-level boxes and
    # a moov) and .parquet (PAR1 and the footer length): a dataset with a
    # file cut short (a copy, an upload or a recording not finished) is
    # "incomplete" instead of ready. Off: file contents are not read and
    # readiness ignores them.
    scan_file_ends: bool = True
    # A trash move opens on the NAS only the registered datasets that the
    # scan-recorded folder identity cannot rule out; off, it opens every
    # registered dataset of the area.
    trash_identity_prefilter: bool = True
    # Seconds the Hugging Face dataset list is reused per search; import
    # status is always read from the registry. 0 asks Hugging Face every time.
    hf_list_cache_seconds: int = 60
    # Registered dataset files are sent with an ETag (inode, size, mtime,
    # ctime) and "no-cache": the browser revalidates and gets 304 for an
    # unchanged file. Off sends no-store.
    dataset_file_etag: bool = True
    # A browser's <video> element (a request with "Sec-Fetch-Dest: video") is
    # answered with at most this many bytes of an .mp4 range that starts at a
    # position ("bytes=N-", or "bytes=N-M" as Chrome's HTTP cache rewrites
    # it): a 206 may carry less than was asked (RFC 9110 15.3.7) and the
    # player asks for the next part when it needs it. A paused or full player
    # then parks at most this much on the shared HTTP/2 connection instead of
    # megabytes that make every other response wait. Other clients (curl,
    # wget, ffmpeg, parquet readers) get the whole range they ask for.
    # 0 (or false, no, off) sends everything asked for to every client; a
    # value that is not a whole number keeps this default.
    dataset_video_range_bytes: int = 1024 * 1024
    # The viewer's frame overview gets first/last frames of registered
    # datasets as small JPEGs decoded here (two at a time), with an ETag of the
    # file identity, instead of opening a <video> per thumbnail. Off answers
    # 404 and the overview opens the videos.
    frame_thumbnails: bool = True
    # 휴지통 비우기 checks that the job still holds its lease before every
    # folder it opens and, between folders, at most this often (seconds)
    # before a file instead of before every file; capped at the heartbeat
    # interval. 0 checks before every file.
    trash_purge_lease_check_seconds: float = 1.0
    # A Hugging Face import downloads into one folder per repository revision
    # (staging/hf-imports/<name>-<commit>) and keeps it when the import fails
    # for a reason a retry can fix, so the next try of the same revision
    # resumes it; it is deleted when the import succeeds or the download
    # itself is rejected. Off: a new folder per try, always deleted.
    hf_import_resume: bool = True
    # Before a newly downloaded Hugging Face revision is copied to the NAS,
    # every .parquet file must end in an intact footer (its metadata reads);
    # off skips the check.
    hf_import_parquet_check: bool = True

    @classmethod
    def from_env(cls) -> "Settings":
        host = os.environ.get("DATASETUI_HOST", "localhost")
        configured_origins = os.environ.get("DATASETUI_ALLOWED_ORIGINS")
        allowed_origins = tuple(
            origin.strip()
            for origin in (configured_origins or f"https://{host}").split(",")
            if origin.strip()
        )
        return cls(
            database_path=Path(
                os.environ.get(
                    "DATASETUI_DB_PATH",
                    "/data/registry/datasetui.sqlite3",
                )
            ),
            redis_url=os.environ.get("REDIS_URL", "redis://redis:6379/0"),
            allowed_origins=allowed_origins,
            nas_root=Path(
                os.environ.get(
                    "DATASETUI_NAS_ROOT",
                    "/mnt/datasetui-nas/DatasetUI",
                )
            ),
            cache_root=Path(os.environ.get("DATASETUI_CACHE_ROOT", "/data/cache")),
            staging_root=Path(
                os.environ.get("DATASETUI_STAGING_ROOT", "/data/staging")
            ),
            jobs_root=Path(os.environ.get("DATASETUI_JOBS_ROOT", "/data/jobs")),
            credential_redis_url=os.environ.get("DATASETUI_CREDENTIAL_REDIS_URL")
            or None,
            credential_ttl_seconds=max(
                1,
                min(
                    86400,
                    int(os.environ.get("DATASETUI_CREDENTIAL_TTL_SECONDS", "86400")),
                ),
            ),
            hf_read_token=os.environ.get("HF_READ_TOKEN") or None,
            hf_write_token=os.environ.get("HF_WRITE_TOKEN") or None,
            hf_upload_configured=os.environ.get("DATASETUI_HF_UPLOAD_CONFIGURED", "")
            .strip()
            .lower()
            in {"1", "true", "yes", "on"},
            ssh_private_key_path=Path(
                os.environ.get(
                    "DATASETUI_SSH_PRIVATE_KEY", "/data/ssh-private/id_ed25519"
                )
            ),
            ssh_known_hosts_path=Path(
                os.environ.get(
                    "DATASETUI_SSH_KNOWN_HOSTS",
                    "/data/ssh-known-hosts/known_hosts",
                )
            ),
            hf_import_max_bytes=int(
                os.environ.get("DATASETUI_HF_IMPORT_MAX_BYTES", "2000000000000")
            ),
            dataset_scan_max_depth=int(os.environ.get("DATASETUI_SCAN_MAX_DEPTH", "6")),
            job_timeout_seconds=int(
                os.environ.get("DATASETUI_JOB_TIMEOUT_SECONDS", "900")
            ),
            validation_timeout_seconds=max(
                1, int(os.environ.get("DATASETUI_VALIDATION_TIMEOUT_SECONDS", "3600"))
            ),
            export_gate_timeout_seconds=max(
                1,
                int(os.environ.get("DATASETUI_EXPORT_GATE_TIMEOUT_SECONDS", "86400")),
            ),
            merge_timeout_seconds=max(
                1, int(os.environ.get("DATASETUI_MERGE_TIMEOUT_SECONDS", "86400"))
            ),
            trim_timeout_seconds=max(
                1, int(os.environ.get("DATASETUI_TRIM_TIMEOUT_SECONDS", "86400"))
            ),
            curation_timeout_seconds=max(
                1, int(os.environ.get("DATASETUI_CURATION_TIMEOUT_SECONDS", "86400"))
            ),
            conversion_timeout_seconds=max(
                1,
                int(os.environ.get("DATASETUI_CONVERSION_TIMEOUT_SECONDS", "86400")),
            ),
            slow_request_seconds=max(
                0.1, float(os.environ.get("DATASETUI_SLOW_REQUEST_SECONDS", "2"))
            ),
            relative_timeout_seconds=max(
                1, int(os.environ.get("DATASETUI_RELATIVE_TIMEOUT_SECONDS", "86400"))
            ),
            io_job_timeout_seconds=int(
                os.environ.get("DATASETUI_IO_JOB_TIMEOUT_SECONDS", "86400")
            ),
            job_lease_seconds=int(os.environ.get("DATASETUI_JOB_LEASE_SECONDS", "120")),
            job_heartbeat_seconds=int(
                os.environ.get("DATASETUI_JOB_HEARTBEAT_SECONDS", "20")
            ),
            job_max_attempts=max(
                0, int(os.environ.get("DATASETUI_JOB_MAX_ATTEMPTS", "3"))
            ),
            sam3_checkpoint=(
                Path(os.environ["DATASETUI_SAM3_CHECKPOINT"])
                if os.environ.get("DATASETUI_SAM3_CHECKPOINT")
                else None
            ),
            sam3_checkpoint_sha256=os.environ.get("DATASETUI_SAM3_SHA256", ""),
            segmentation_max_frames=int(
                os.environ.get("DATASETUI_SEGMENTATION_MAX_FRAMES", "3600")
            ),
            keep_model_base=(
                Path(os.environ["DATASETUI_KEEP_MODEL_BASE"])
                if os.environ.get("DATASETUI_KEEP_MODEL_BASE")
                else None
            ),
            keep_model_base_sha256=os.environ.get("DATASETUI_KEEP_MODEL_BASE_SHA256", "").strip(),
            robot_assets_root=(
                Path(os.environ["DATASETUI_ROBOT_ASSETS_ROOT"])
                if os.environ.get("DATASETUI_ROBOT_ASSETS_ROOT")
                else None
            ),
            release=os.environ.get("DATASETUI_RELEASE", "").strip(),
            commit=os.environ.get("DATASETUI_COMMIT", "").strip(),
            staging_space_check=_enabled("DATASETUI_STAGING_SPACE_CHECK"),
            staging_min_free_bytes=int(
                max(0.0, float(os.environ.get("DATASETUI_STAGING_MIN_FREE_GIB", "2")))
                * 1024**3
            ),
            file_digest_cache=_enabled("DATASETUI_FILE_DIGEST_CACHE"),
            record_job_export_gates=_enabled("DATASETUI_RECORD_JOB_EXPORT_GATES"),
            publish_hash_while_copy=_enabled("DATASETUI_PUBLISH_HASH_WHILE_COPY"),
            pc_copy_recheck_reuse=_enabled("DATASETUI_PC_COPY_RECHECK_REUSE"),
            pc_copy_direct=_enabled("DATASETUI_PC_COPY_DIRECT"),
            merge_apply_task_overrides=_enabled(
                "DATASETUI_MERGE_APPLY_TASK_OVERRIDES"
            ),
            segmentation_export_fast_copy=_enabled(
                "DATASETUI_SEGMENTATION_EXPORT_FAST_COPY"
            ),
            segmentation_export_direct_decode=_enabled(
                "DATASETUI_SEGMENTATION_EXPORT_DIRECT_DECODE"
            ),
            segmentation_export_seek=_enabled("DATASETUI_SEGMENTATION_EXPORT_SEEK"),
            segmentation_track_cache_entries=max(
                1,
                int(
                    os.environ.get("DATASETUI_SEGMENTATION_TRACK_CACHE_ENTRIES", "2000")
                ),
            ),
            segmentation_track_cache_video_key=_enabled(
                "DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY"
            ),
            segmentation_track_cache_warn_bytes=int(
                max(
                    0.0,
                    float(os.environ.get("DATASETUI_SEGMENTATION_TRACK_CACHE_WARN_GIB", "100")),
                )
                * 1024**3
            ),
            segmentation_min_free_bytes=int(
                max(0.0, float(os.environ.get("DATASETUI_SEGMENTATION_MIN_FREE_GIB", "50")))
                * 1024**3
            ),
            segmentation_clip_seek=_enabled("DATASETUI_SEGMENTATION_CLIP_SEEK"),
            segmentation_clip_reuse=_enabled("DATASETUI_SEGMENTATION_CLIP_REUSE"),
            segmentation_artifact_etag=_enabled("DATASETUI_SEGMENTATION_ARTIFACT_ETAG"),
            segmentation_sample_cache=_enabled("DATASETUI_SEGMENTATION_SAMPLE_CACHE"),
            segmentation_start_from_sample=_enabled("DATASETUI_SEGMENTATION_START_FROM_SAMPLE"),
            segmentation_fast_postprocess=_enabled("DATASETUI_SEGMENTATION_FAST_POSTPROCESS"),
            robot_detect_keep_process=os.environ.get(
                "DATASETUI_ROBOT_DETECT_KEEP_PROCESS", ""
            )
            .strip()
            .lower()
            in {"1", "true", "yes", "on"},
            robot_body_wrist_fine_lut=_enabled("DATASETUI_ROBOT_BODY_WRIST_FINE_LUT"),
            segmentation_keep_matching_approvals=_enabled(
                "DATASETUI_SEGMENTATION_KEEP_MATCHING_APPROVALS"
            ),
            segmentation_source_file_records=_enabled(
                "DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS"
            ),
            segmentation_frame_cache_seconds=max(
                0,
                int(
                    os.environ.get(
                        "DATASETUI_SEGMENTATION_FRAME_CACHE_SECONDS", "86400"
                    )
                ),
            ),
            segmentation_rebind_same_video=_enabled(
                "DATASETUI_SEGMENTATION_REBIND_SAME_VIDEO"
            ),
            output_single_registration=_enabled(
                "DATASETUI_OUTPUT_SINGLE_REGISTRATION"
            ),
            scan_reuse_unchanged_trees=_enabled(
                "DATASETUI_SCAN_REUSE_UNCHANGED_TREES"
            ),
            scan_prune_dataset_folders=_enabled(
                "DATASETUI_SCAN_PRUNE_DATASET_FOLDERS"
            ),
            scan_v30_episode_files=_enabled("DATASETUI_SCAN_V30_EPISODE_FILES"),
            scan_file_ends=_enabled("DATASETUI_SCAN_FILE_ENDS"),
            trash_identity_prefilter=_enabled("DATASETUI_TRASH_IDENTITY_PREFILTER"),
            hf_list_cache_seconds=max(
                0, int(os.environ.get("DATASETUI_HF_LIST_CACHE_SECONDS", "60"))
            ),
            dataset_file_etag=_enabled("DATASETUI_DATASET_FILE_ETAG"),
            dataset_video_range_bytes=_byte_count(
                "DATASETUI_DATASET_VIDEO_RANGE_BYTES", 1024 * 1024
            ),
            frame_thumbnails=_enabled("DATASETUI_FRAME_THUMBNAILS"),
            trash_purge_lease_check_seconds=max(
                0.0,
                float(
                    os.environ.get("DATASETUI_TRASH_PURGE_LEASE_CHECK_SECONDS", "1")
                ),
            ),
            hf_import_resume=_enabled("DATASETUI_HF_IMPORT_RESUME"),
            hf_import_parquet_check=_enabled("DATASETUI_HF_IMPORT_PARQUET_CHECK"),
        )


def _enabled(name: str) -> bool:
    """An on-by-default switch: 0, false, no or off turn it off."""
    return os.environ.get(name, "1").strip().lower() not in {"0", "false", "no", "off"}


def _byte_count(name: str, default: int) -> int:
    """A size in bytes that 0, false, no or off (as for _enabled) turns off.
    Unset or empty keeps ``default``; a negative number is 0. Any other value
    that is not a whole number keeps ``default`` with a warning instead of
    stopping the start: compose.yaml passes the variable to every backend
    container, and every worker reads the settings for each job."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    if raw.lower() in {"false", "no", "off"}:
        return 0
    try:
        return max(0, int(raw))
    except ValueError:
        logging.getLogger("datasetui.config").warning(
            "%s=%r is not a whole number of bytes; using %d", name, raw, default
        )
        return default
