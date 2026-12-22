from __future__ import annotations

import pytest
from test_curation_api import _profile, _register


def _create(client, dataset, profile, *, indices, selection="all"):
    return client.post(
        f"/api/v1/datasets/{dataset['id']}/recipes",
        json={
            "profile_id": profile["id"],
            "name": "Explicit split",
            "selection_mode": selection,
            "operation": "train_eval_split",
            "split_config": {
                "method": "explicit",
                "eval_episode_indices": indices,
            },
        },
    )


def _snapshot(client, recipe, profile):
    return client.post(
        f"/api/v1/recipes/{recipe['id']}/snapshots",
        json={"profile_id": profile["id"]},
    )


def _flags(client, dataset, profile, revision, changes):
    response = client.patch(
        f"/api/v1/datasets/{dataset['id']}/flags",
        json={
            "profile_id": profile["id"],
            "expected_revision": revision,
            "changes": [
                {"episode_index": index, "flagged": flagged}
                for index, flagged in changes
            ],
        },
    )
    assert response.status_code == 200


def test_explicit_membership_is_independent_of_flags_and_frozen(client, database):
    dataset = _register(database)
    profile = _profile(client, "Explicit splitter")
    created = _create(client, dataset, profile, indices=[3, 1])
    assert created.status_code == 201
    recipe = created.json()
    assert recipe["split_config"]["eval_episode_indices"] == [3, 1]
    first = _snapshot(client, recipe, profile)
    assert first.status_code == 201
    _flags(client, dataset, profile, 0, [(1, True), (4, True)])
    second = _snapshot(client, recipe, profile)
    assert second.status_code == 201
    assert first.json()["eval_episode_indices"] == [3, 1]
    assert second.json()["eval_episode_indices"] == [3, 1]
    assert second.json()["selected_episode_indices"] == list(range(5))
    assert second.json()["flagged_episode_indices"] == [1, 4]
    patched = client.patch(
        f"/api/v1/recipes/{recipe['id']}",
        json={
            "profile_id": profile["id"],
            "split_config": {"method": "explicit", "eval_episode_indices": [2]},
        },
    )
    assert patched.status_code == 200
    assert database.get_curation_snapshot(first.json()["id"])[
        "eval_episode_indices"
    ] == [3, 1]
    assert database.get_curation_snapshot(first.json()["id"])["split_config"][
        "eval_episode_indices"
    ] == [3, 1]


@pytest.mark.parametrize(
    "indices", [[], [1, 1], [-1], [5], [True], [1.0], ["1"], [0, 1, 2, 3, 4]]
)
def test_explicit_invalid_membership_is_rejected_on_create(client, database, indices):
    dataset = _register(database)
    profile = _profile(client, "Invalid splitter")
    response = _create(client, dataset, profile, indices=indices)
    assert response.status_code == 422
    assert response.json()["detail"]
    assert (
        database.list_curation_recipes(
            dataset_id=dataset["id"], profile_id=profile["id"]
        )
        == []
    )


def test_explicit_scope_changes_reject_without_intersection_and_allow_archive(
    client, database
):
    dataset = _register(database)
    profile = _profile(client, "Scoped splitter")
    _flags(client, dataset, profile, 0, [(1, True), (3, True)])
    assert (
        _create(client, dataset, profile, indices=[2], selection="flagged").status_code
        == 422
    )
    response = _create(client, dataset, profile, indices=[1], selection="flagged")
    assert response.status_code == 201
    recipe = response.json()
    first = _snapshot(client, recipe, profile)
    assert first.status_code == 201
    assert first.json()["selected_episode_indices"] == [1, 3]
    _flags(client, dataset, profile, 1, [(1, False), (4, True)])
    assert _snapshot(client, recipe, profile).status_code == 422
    run = client.post(
        f"/api/v1/recipes/{recipe['id']}/runs",
        json={
            "profile_id": profile["id"],
            "output_name": "invalid",
            "idempotency_key": "invalid-explicit",
        },
    )
    assert run.status_code == 422
    assert database.get_job_for_idempotency(profile["id"], "invalid-explicit") is None
    archived = client.patch(
        f"/api/v1/recipes/{recipe['id']}",
        json={"profile_id": profile["id"], "archived": True},
    )
    assert archived.status_code == 200
    assert database.get_curation_snapshot(first.json()["id"])[
        "eval_episode_indices"
    ] == [1]


def test_explicit_update_rejects_invalid_scope_and_stale_revision(client, database):
    dataset = _register(database)
    profile = _profile(client, "Revision splitter")
    recipe = _create(client, dataset, profile, indices=[1]).json()
    patch = client.patch(
        f"/api/v1/recipes/{recipe['id']}",
        json={"profile_id": profile["id"], "selection_mode": "flagged"},
    )
    assert patch.status_code == 422
    assert (
        database.get_curation_recipe(recipe["id"], profile_id=profile["id"])[
            "selection_mode"
        ]
        == "all"
    )
    _register(database, fingerprint="source-revision-b")
    assert _snapshot(client, recipe, profile).status_code == 409
    assert (
        client.post(
            f"/api/v1/recipes/{recipe['id']}/runs",
            json={
                "profile_id": profile["id"],
                "output_name": "stale",
                "idempotency_key": "stale-explicit",
            },
        ).status_code
        == 409
    )


def test_legacy_flagged_split_still_ignores_selection_and_tracks_flags(
    client, database
):
    dataset = _register(database)
    profile = _profile(client, "Legacy splitter")
    _flags(client, dataset, profile, 0, [(1, True)])
    created = client.post(
        f"/api/v1/datasets/{dataset['id']}/recipes",
        json={
            "profile_id": profile["id"],
            "name": "Legacy",
            "selection_mode": "unflagged",
            "operation": "train_eval_split",
            "split_config": {"method": "flagged"},
        },
    )
    assert created.status_code == 201
    recipe = created.json()
    assert recipe["split_config"] == {
        "method": "flagged",
        "eval_percent": 20.0,
        "seed": 0,
    }
    first = _snapshot(client, recipe, profile)
    assert first.status_code == 201
    assert first.json()["selected_episode_indices"] == list(range(5))
    assert first.json()["eval_episode_indices"] == [1]
    _flags(client, dataset, profile, 1, [(1, False), (4, True)])
    second = _snapshot(client, recipe, profile)
    assert second.status_code == 201
    assert second.json()["eval_episode_indices"] == [4]
    assert database.get_curation_snapshot(first.json()["id"])[
        "eval_episode_indices"
    ] == [1]


def test_new_split_default_does_not_use_review_flags(client, database):
    dataset = _register(database)
    profile = _profile(client, "Default splitter")
    _flags(client, dataset, profile, 0, [(0, True), (1, True), (2, True), (3, True)])
    created = client.post(
        f"/api/v1/datasets/{dataset['id']}/recipes",
        json={
            "profile_id": profile["id"],
            "name": "New default",
            "selection_mode": "all",
            "operation": "train_eval_split",
        },
    )
    assert created.status_code == 201
    recipe = created.json()
    assert recipe["split_config"]["method"] == "random"
    snapshot = _snapshot(client, recipe, profile)
    assert snapshot.status_code == 201
    assert len(snapshot.json()["eval_episode_indices"]) == 1
    _flags(client, dataset, profile, 1, [(4, True)])
    again = _snapshot(client, recipe, profile)
    assert again.status_code == 201
    assert (
        again.json()["eval_episode_indices"] == snapshot.json()["eval_episode_indices"]
    )
