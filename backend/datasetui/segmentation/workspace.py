"""Per-video confirmed objects (editing state, never an approval)."""

from __future__ import annotations

import json
from uuid import UUID

from pydantic import Field, model_validator

from datasetui.segmentation.catalog import dataset_catalog
from datasetui.segmentation.contract import (
    Correction,
    FrameIndex,
    RegionPrompt,
    StrictModel,
    seed_brush_objects,
)


# Per episode camera, all objects together (the editor shows the same limits).
MAX_WORKSPACE_PROMPTS = 32
MAX_WORKSPACE_CORRECTIONS = 100
MAX_WORKSPACE_BYTES = 1024 * 1024


class WorkspaceScope(StrictModel):
    profile_id: UUID
    dataset_id: UUID
    episode_index: FrameIndex
    video_key: str = Field(min_length=1, max_length=240, pattern=r"^[A-Za-z0-9_.-]+$")


class ConfirmedObject(StrictModel):
    object_id: int = Field(ge=1, le=32)
    name: str = Field(min_length=1, max_length=120)
    target: str = Field(pattern=r"^(protect|replace)$")
    prompts: list[RegionPrompt] = Field(default_factory=list, max_length=32)
    corrections: list[Correction] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def valid_object(self):
        from types import SimpleNamespace

        from datasetui.segmentation.contract import (
            seed_brush_objects,
            validate_initial_guidance,
        )
        self.name = self.name.strip()
        if not self.name or not (self.prompts or self.corrections):
            raise ValueError("객체 이름과 지시가 필요합니다.")
        if any(item.object_id != self.object_id or item.target != self.target
               for item in [*self.prompts, *self.corrections]):
            raise ValueError("객체 번호와 남김/제거 설정이 일치하지 않습니다.")
        robot = [p for p in self.prompts if p.is_engine]
        if robot:
            # A state-driven or model-driven object is exactly its engine prompt: no SAM hints, no brushes.
            if len(robot) > 1 or len(robot) != len(self.prompts) or self.corrections:
                raise ValueError("로봇 몸체·YOLO 보존 모델 객체에는 다른 지시나 보정을 함께 쓸 수 없습니다.")
            return self
        semantic = [p for p in self.prompts if p.text]
        if len({p.text for p in semantic}) > 1:
            raise ValueError("동일 객체 그룹에는 하나의 Instruction을 사용하세요.")
        refs = [r.candidate_id for p in semantic for r in p.selected_candidates]
        if len(refs) != len(set(refs)):
            raise ValueError("동일 후보가 중복 선택되었습니다.")
        # Text without chosen candidates is valid: candidates are then chosen
        # (or auto-selected when unambiguous) on the episode preview.
        if any(item.member_candidate_id and item.member_candidate_id not in refs for item in [*self.prompts, *self.corrections]):
            raise ValueError("선택하지 않은 후보의 보정이 남아 있습니다. 해당 보정을 지우세요.")
        if refs:
            geometry = [p for p in self.prompts if p.points or p.box is not None]
            for item in [*geometry, *self.corrections]:
                if item.member_candidate_id is None:
                    if len(refs) != 1:
                        raise ValueError("보정할 그룹 내 후보를 선택한 뒤 확인하세요.")
                    # Singleton binding is resolved at inference; keep the
                    # semantic prompt separate from member-specific UI hints.
        self.prompts.sort(key=lambda p: not bool(p.text))
        prompts = seed_brush_objects(self.prompts, self.corrections)
        validate_initial_guidance(SimpleNamespace(mode="object_selection", prompts=prompts))
        return self


def _mebibytes_over(size: int) -> str:
    """A size over the limit in MiB with two decimals, rounded up: never "1.00"."""
    hundredths = -(-size * 100 // MAX_WORKSPACE_BYTES)
    return f"{hundredths / 100:.2f}"


class WorkspaceSave(WorkspaceScope):
    expected_revision: int = Field(ge=0, strict=True)
    metadata_revision: str = Field(pattern=r"^[a-f0-9]{64}$")
    objects: list[ConfirmedObject] = Field(max_length=32)

    @model_validator(mode="after")
    def unique_objects(self):
        if len({o.object_id for o in self.objects}) != len(self.objects):
            raise ValueError("객체 번호가 중복되었습니다.")
        prompts = sum(len(o.prompts) for o in self.objects)
        corrections = sum(len(o.corrections) for o in self.objects)
        if prompts > MAX_WORKSPACE_PROMPTS or corrections > MAX_WORKSPACE_CORRECTIONS:
            raise ValueError(
                "지시 개수가 처리 한도를 넘었습니다: "
                f"지시 {prompts}/{MAX_WORKSPACE_PROMPTS}개 · 보정 {corrections}/{MAX_WORKSPACE_CORRECTIONS}개 "
                "(이 에피소드·카메라의 모든 객체 합계). 필요 없는 프레임의 점·Box나 브러시를 지운 뒤 저장하세요.")
        size = len(self.model_dump_json().encode())
        if size > MAX_WORKSPACE_BYTES:
            raise ValueError(
                f"객체 설정은 1 MiB 이하여야 합니다 (지금 {_mebibytes_over(size)} MiB). "
                "긴 브러시 획을 줄이세요.")
        return self


class WorkspaceImpact(WorkspaceSave):
    # The preview on screen: the answer says whether it was made from these objects.
    preview_id: UUID | None = None


class WorkspaceRebind(WorkspaceScope):
    expected_revision: int = Field(ge=0, strict=True)
    # False only answers whether the saved objects can be kept.
    apply: bool = False


def initialize(database):
    database.ensure_segmentation_workspace_table()


def _scope(database, settings, payload):
    database.get_profile(str(payload.profile_id))
    catalog = dataset_catalog(database, settings, str(payload.dataset_id))
    if payload.video_key not in catalog["video_keys"] or payload.episode_index >= catalog["total_episodes"]:
        raise ValueError("원본에 없는 에피소드·카메라입니다.")
    return catalog, (str(payload.profile_id), str(payload.dataset_id), payload.episode_index, payload.video_key)


def read_workspace(database, settings, payload):
    catalog, key = _scope(database, settings, payload)
    row = database.get_segmentation_workspace(*key)
    return {"revision": row["revision"] if row else 0,
            "metadata_revision": catalog["metadata_revision"],
            "stale": bool(row and row["metadata_revision"] != catalog["metadata_revision"]),
            "objects": json.loads(row["objects_json"]) if row else []}


def saved_object_names(database, profile_id: str, dataset_id: str, episode_index: int, video_key: str) -> dict[int, str]:
    """The names the profile gave the objects saved for one episode camera
    (display only: no source check, empty when nothing is saved)."""
    row = database.get_segmentation_workspace_objects(
        profile_id, dataset_id, episode_index, video_key
    )
    if row is None:
        return {}
    return {int(item["object_id"]): str(item.get("name") or "").strip()
            for item in json.loads(row["objects_json"]) if item.get("object_id") is not None}


def _canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _mask_key(prompts, corrections) -> str | None:
    """What masks are made from: the hints as validated now, in any order and
    without object names, with the point an object-selection spec adds for a
    brush-only object (a preview's stored spec has it, saved objects do not;
    seeding a spec that has it adds nothing). None when a stored hint no
    longer validates."""
    try:
        corrections = [Correction.model_validate(item) for item in corrections]
        prompts = seed_brush_objects(
            [RegionPrompt.model_validate(item) for item in prompts], corrections
        )
        return _canonical([
            sorted(_canonical(item.model_dump(mode="json")) for item in prompts),
            sorted(_canonical(item.model_dump(mode="json")) for item in corrections),
        ])
    except (ValueError, TypeError, AttributeError):
        return None


def _objects_key(objects: list[dict]) -> str | None:
    return _mask_key(
        [item for obj in objects for item in obj.get("prompts", [])],
        [item for obj in objects for item in obj.get("corrections", [])],
    )


def _preview_key(payload_json: str | None) -> str | None:
    """The mask key of a preview job's request."""
    try:
        spec = json.loads(payload_json)["spec"]
        return _mask_key(spec.get("prompts") or [], spec.get("corrections") or [])
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def _revocations(approvals, items, objects_key: str | None, keep_matching: bool):
    """Of the approvals of this profile's previews and batch items of the
    episode and camera, those that a save of objects with ``objects_key``
    revokes: those whose preview was made from other objects (all of them
    without ``keep_matching``)."""

    def matches(row) -> bool:
        return keep_matching and objects_key is not None and _preview_key(row["payload_json"]) == objects_key

    return (
        [row for row in approvals if not matches(row)],
        [row for row in items if not matches(row)],
    )


def workspace_impact(database, settings, payload):
    """What save_workspace would revoke for these objects, without saving."""
    catalog, key = _scope(database, settings, payload)
    if catalog["metadata_revision"] != payload.metadata_revision:
        raise ValueError("원본 메타정보가 변경되었습니다. 다시 불러오세요.")
    keep = settings.segmentation_keep_matching_approvals
    objects_key = _objects_key([o.model_dump(mode="json") for o in payload.objects])
    approvals, items, row = database.segmentation_workspace_approvals(
        *key, preview_id=None if payload.preview_id is None else str(payload.preview_id)
    )
    approvals, items = _revocations(approvals, items, objects_key, keep)
    preview_matches = None
    if payload.preview_id is not None:
        preview_matches = bool(
            keep and row is not None and objects_key is not None
            and _preview_key(row["payload_json"]) == objects_key
        )
    return {
        "approved_previews": len(approvals),
        "approved_items": len(items),
        "batches": len({row["batch_id"] for row in items}),
        "preview_matches": preview_matches,
    }


def save_workspace(database, settings, payload):
    catalog, key = _scope(database, settings, payload)
    if catalog["metadata_revision"] != payload.metadata_revision:
        raise ValueError("원본 메타정보가 변경되었습니다. 다시 불러오세요.")
    from types import SimpleNamespace

    from datasetui.segmentation.anchors import validate_anchor_references
    from datasetui.segmentation.candidates import validate_candidate_references
    scope = SimpleNamespace(
        dataset_id=payload.dataset_id, episode_index=payload.episode_index,
        video_key=payload.video_key, prompts=[p for o in payload.objects for p in o.prompts])
    validate_candidate_references(database, settings, scope, str(payload.profile_id))
    validate_anchor_references(settings, scope)
    encoded = json.dumps([o.model_dump(mode="json") for o in payload.objects], ensure_ascii=False)
    objects_key = _objects_key(json.loads(encoded))
    revision = payload.expected_revision + 1

    def check_saved(row):
        if (row["revision"] if row else 0) != payload.expected_revision:
            raise ValueError("다른 화면에서 객체가 변경되었습니다. 초안을 보존한 채 다시 불러오세요.")

    def revoke(approvals, items):
        # An approval stays while its preview was made from the objects saved
        # now (renaming an object revokes nothing); the others are revoked and
        # their item is marked edited until a new preview is bound.
        approvals, items = _revocations(
            approvals, items, objects_key, settings.segmentation_keep_matching_approvals
        )
        revoked = [
            {"kind": "preview_approval", "preview_id": item["preview_id"],
             "recipe_hash": item["recipe_hash"], "artifact_fingerprint": item["artifact_fingerprint"],
             "token_hash": item["token_hash"]}
            for item in approvals
        ] + [
            {"kind": "batch_item", "item_id": item["id"], "batch_id": item["batch_id"],
             "preview_id": item["preview_id"], "approved_recipe_hash": item["approved_recipe_hash"],
             "approved_artifact_fingerprint": item["approved_artifact_fingerprint"],
             "approved_token_hash": item["approved_token_hash"], "approved_at": item["approved_at"]}
            for item in items
        ]
        return approvals, items, revoked

    # One transaction: the saved revision is checked, the approvals made from
    # other objects are revoked, and the replaced objects go to the history.
    approvals, items = database.save_segmentation_workspace(
        *key, revision=revision, metadata_revision=payload.metadata_revision,
        objects_json=encoded, check_saved=check_saved, revoke=revoke,
    )
    return {"revision": revision, "metadata_revision": payload.metadata_revision,
            "stale": False, "objects": json.loads(encoded),
            "revoked": {"approvals": len(approvals), "batch_items": len(items)}}


def rebind_workspace(database, settings, payload):
    """Keep a stale workspace's objects on the current source.

    Only when the episode camera's video is provably the one the objects were
    saved on (the selection recorded under the saved metadata revision names
    the same file, start, frame count and sha256 as now), and only by saving
    the same objects again under the current metadata revision through
    save_workspace (the replaced row goes to the history). ``apply`` False
    just answers whether that is possible and why not.
    """
    from datasetui.segmentation.catalog import (
        episode_video_change,
        recorded_reference,
        selection_reference,
    )

    if not settings.segmentation_rebind_same_video:
        raise ValueError("이 서버에서는 저장된 객체를 현재 원본에 다시 묶을 수 없습니다.")
    catalog, key = _scope(database, settings, payload)
    row = database.get_segmentation_workspace(*key)
    objects = json.loads(row["objects_json"]) if row else []
    if not objects:
        raise ValueError("현재 원본에 다시 묶을 저장된 객체가 없습니다.")
    if row["revision"] != payload.expected_revision:
        raise ValueError("다른 화면에서 객체가 변경되었습니다. 초안을 보존한 채 다시 불러오세요.")
    if row["metadata_revision"] == catalog["metadata_revision"]:
        return {"compatible": True, "reason": None,
                "workspace": read_workspace(database, settings, payload)}
    old = recorded_reference(
        database, key[1], payload.episode_index, payload.video_key, row["metadata_revision"]
    )
    revision, current, _ = selection_reference(
        database, settings, key[1], payload.episode_index, payload.video_key
    )
    reason = (
        "저장 당시 이 에피소드·카메라 영상의 기록이 없어 같은 영상인지 확인할 수 없습니다."
        if old is None
        else episode_video_change(old, current)
    )
    if reason is not None or not payload.apply:
        return {"compatible": reason is None, "reason": reason, "workspace": None}
    saved = save_workspace(database, settings, WorkspaceSave(
        profile_id=payload.profile_id, dataset_id=payload.dataset_id,
        episode_index=payload.episode_index, video_key=payload.video_key,
        expected_revision=row["revision"], metadata_revision=revision,
        objects=objects))
    return {"compatible": True, "reason": None, "workspace": saved}
