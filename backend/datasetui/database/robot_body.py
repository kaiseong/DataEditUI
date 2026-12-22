"""Robot body calibrations."""

from __future__ import annotations

import sqlite3
from typing import Any

from datasetui.database.schema import utc_now


class RobotBodyMixin:
    """robot_body_calibrations (created by ensure_robot_body_tables)."""

    def list_robot_body_calibrations(
        self,
        *,
        profile_id: str,
        dataset_id: str | None = None,
        robot_profile_id: str | None = None,
    ) -> list[sqlite3.Row]:
        """Calibrations of one profile, newest first, with the job's state and
        the dataset's name; optionally of one dataset or robot profile."""
        clauses, params = ["c.profile_id = ?"], [profile_id]
        if dataset_id:
            clauses.append("c.dataset_id = ?")
            params.append(dataset_id)
        if robot_profile_id:
            clauses.append("c.robot_profile_id = ?")
            params.append(robot_profile_id)
        with self.connect() as connection:
            return connection.execute(
                f"""
                SELECT c.*, j.status AS job_status, j.progress_json, j.error_message,
                       (SELECT name FROM datasets WHERE datasets.id = c.dataset_id) AS dataset_name
                FROM robot_body_calibrations c JOIN jobs j ON j.id = c.id
                WHERE {' AND '.join(clauses)}
                ORDER BY c.created_at DESC
                """,
                params,
            ).fetchall()

    def latest_succeeded_robot_body_calibration(self, dataset_id: str) -> sqlite3.Row | None:
        """The newest finished calibration of one dataset, whoever ran it (the 3D view only reads its cameras)."""
        with self.connect() as connection:
            return connection.execute(
                """
                SELECT c.*, (SELECT name FROM datasets WHERE datasets.id = c.dataset_id) AS dataset_name
                FROM robot_body_calibrations c
                WHERE c.dataset_id = ? AND c.status = 'succeeded' AND c.record_sha256 IS NOT NULL
                ORDER BY COALESCE(c.finished_at, c.created_at) DESC
                LIMIT 1
                """,
                (dataset_id,),
            ).fetchone()

    def get_robot_body_calibration(self, calibration_id: str) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM robot_body_calibrations WHERE id = ?", (calibration_id,)
            ).fetchone()

    def update_robot_body_calibration(
        self, calibration_id: str, fields: dict[str, Any]
    ) -> None:
        """Set the named columns of one row; the names are written by the
        calibration job's code, never taken from a request."""
        assignments = ", ".join(f"{name} = ?" for name in fields)
        with self.connect() as connection:
            connection.execute(
                f"UPDATE robot_body_calibrations SET {assignments} WHERE id = ?",
                (*fields.values(), calibration_id),
            )

    def start_robot_body_calibration(
        self,
        *,
        calibration_id: str,
        profile_id: str,
        dataset_id: str,
        dataset_fingerprint: str | None,
        robot_profile_id: str,
        angles_json: str,
        cameras_json: str,
    ) -> None:
        """The running row of a calibration job; a row left by an earlier
        attempt of the same job is replaced."""
        with self.connect() as connection:
            connection.execute(
                """
                INSERT OR REPLACE INTO robot_body_calibrations(
                    id, profile_id, dataset_id, dataset_fingerprint, robot_profile_id, angles_json, cameras_json,
                    status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
                """,
                (
                    calibration_id,
                    profile_id,
                    dataset_id,
                    dataset_fingerprint,
                    robot_profile_id,
                    angles_json,
                    cameras_json,
                    utc_now(),
                ),
            )
