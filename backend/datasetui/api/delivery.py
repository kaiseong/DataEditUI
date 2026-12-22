"""Export-gated deliveries: NAS, Hugging Face, PC (key or password)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Response, status

from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    DATASET_NOT_FOUND,
    DATASET_NOT_READY,
    DATASET_OR_PROFILE_NOT_FOUND,
    PROFILE_NOT_FOUND,
    QUEUE_UNAVAILABLE,
    refusal_detail,
)
from datasetui.database import (
    DatasetNotFoundError,
    DatasetNotReadyError,
    DeliveryInProgressError,
    IdempotencyConflictError,
    ProfileNotFoundError,
)
from datasetui.delivery.transfer import nas_export_name_taken
from datasetui.delivery.workflow import create_delivery_workflow
from datasetui.hf_errors import HuggingFaceUnavailableError
from datasetui.huggingface import HF_NAMESPACE, dataset_repo_exists
from datasetui.models import (
    HuggingFaceDeliveryCreate,
    Job,
    NasDeliveryCreate,
    PcKeyDeliveryCreate,
    PcPasswordDeliveryCreate,
)

logger = logging.getLogger("datasetui.api")

# The request-time Hugging Face name check waits at most this long; a slower
# answer leaves the check to the job.
HF_NAME_CHECK_TIMEOUT_SECONDS = 5.0


def _in_progress(exc: DeliveryInProgressError) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "message": "같은 데이터셋을 같은 대상으로 보내는 전달이 이미 대기 중이거나 진행 중입니다.",
            "code": "delivery_in_progress",
            "job": exc.job,
        },
    )


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    dispatcher = ctx.dispatcher
    settings = ctx.settings
    dataset_job_payload = ctx.dataset_job_payload

    def create_delivery_job(
        *,
        dataset_id: str,
        profile_id: str,
        kind: str,
        extra: dict[str, Any],
        idempotency_key: str,
        response: Response,
    ) -> dict[str, Any]:
        internal_payload = {**dataset_job_payload(dataset_id), **extra}
        job, created = create_delivery_workflow(
            database,
            dispatcher,
            settings,
            kind=kind,
            profile_id=profile_id,
            payload=internal_payload,
            idempotency_key=idempotency_key,
        )
        if not created and job["status"] != "queued":
            response.status_code = status.HTTP_200_OK
            return job
        if not created:
            response.status_code = status.HTTP_200_OK
        return job

    @router.post(
        "/datasets/{dataset_id}/deliveries/nas",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_nas_delivery(
        dataset_id: str, payload: NasDeliveryCreate, response: Response
    ) -> dict[str, Any]:
        try:
            if database.get_job_for_idempotency(
                payload.profile_id, payload.idempotency_key
            ) is None and nas_export_name_taken(
                settings, database.get_dataset(dataset_id), payload.output_name
            ):
                # Refused before the preflight and the hashes it would wait
                # for; a replay still answers with its job.
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "message": (
                            f"NAS exports/{payload.output_name}에 이 데이터셋과 파일 "
                            "구성(이름·개수·크기)이 다른 데이터가 이미 있습니다. "
                            "다른 출력 이름을 입력하세요."
                        ),
                        "code": "output_name_exists",
                    },
                )
            return create_delivery_job(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                kind="datasets.export_nas",
                extra={"output_name": payload.output_name},
                idempotency_key=payload.idempotency_key,
                response=response,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except DeliveryInProgressError as exc:
            raise _in_progress(exc) from exc
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("failed to dispatch NAS delivery")
            raise HTTPException(
                status_code=503, detail=QUEUE_UNAVAILABLE
            ) from exc

    @router.post(
        "/datasets/{dataset_id}/deliveries/huggingface",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_hf_delivery(
        dataset_id: str, payload: HuggingFaceDeliveryCreate, response: Response
    ) -> dict[str, Any]:
        if (
            settings.hf_write_token or settings.hf_upload_configured
        ) and database.get_job_for_idempotency(
            payload.profile_id, payload.idempotency_key
        ) is None:
            # A taken name is refused before the job copies and hashes the
            # dataset; the job checks again with the write token.
            try:
                taken = dataset_repo_exists(
                    payload.repo_name,
                    token=settings.hf_read_token or settings.hf_write_token,
                    timeout=HF_NAME_CHECK_TIMEOUT_SECONDS,
                )
            except HuggingFaceUnavailableError:
                logger.warning(
                    "could not check Hugging Face repository %s; the job checks it",
                    payload.repo_name,
                )
                taken = False
            if taken:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "message": (
                            f"Hugging Face에 같은 이름의 저장소({HF_NAMESPACE}/"
                            f"{payload.repo_name})가 이미 있습니다. 다른 이름을 입력하세요."
                        ),
                        "code": "destination_exists",
                    },
                )
        try:
            return create_delivery_job(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                kind="datasets.upload_hf",
                extra={
                    "repo_name": payload.repo_name,
                    "visibility": payload.visibility,
                },
                idempotency_key=payload.idempotency_key,
                response=response,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except DeliveryInProgressError as exc:
            raise _in_progress(exc) from exc
        except Exception as exc:
            logger.exception("failed to dispatch Hugging Face delivery")
            raise HTTPException(
                status_code=503, detail=QUEUE_UNAVAILABLE
            ) from exc

    @router.post(
        "/datasets/{dataset_id}/deliveries/pc/key",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_pc_key_delivery(
        dataset_id: str, payload: PcKeyDeliveryCreate, response: Response
    ) -> dict[str, Any]:
        try:
            return create_delivery_job(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                kind="datasets.copy_pc_key",
                extra={
                    "host": payload.host,
                    "port": payload.port,
                    "username": payload.username,
                    "destination": payload.destination,
                },
                idempotency_key=payload.idempotency_key,
                response=response,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except DeliveryInProgressError as exc:
            raise _in_progress(exc) from exc
        except Exception as exc:
            logger.exception("failed to dispatch PC delivery")
            raise HTTPException(
                status_code=503, detail=QUEUE_UNAVAILABLE
            ) from exc

    @router.post(
        "/datasets/{dataset_id}/deliveries/pc/password",
        response_model=Job,
        status_code=202,
    )
    def create_pc_password_delivery(
        dataset_id: str, payload: PcPasswordDeliveryCreate, response: Response
    ) -> dict[str, Any]:
        from datasetui.credential_store import CredentialUnavailableError

        if not settings.credential_redis_url:
            raise HTTPException(
                status_code=409, detail="임시 비밀번호 저장소를 먼저 설정하세요."
            )
        try:
            job, created = create_delivery_workflow(
                database,
                dispatcher,
                settings,
                kind="datasets.copy_pc_password",
                profile_id=payload.profile_id,
                payload={
                    **dataset_job_payload(dataset_id),
                    "host": payload.host,
                    "port": payload.port,
                    "username": payload.username,
                    "destination": payload.destination,
                },
                idempotency_key=payload.idempotency_key,
                password=payload.password,
            )
            if not created:
                response.status_code = 200
            return job
        except (DatasetNotFoundError, ProfileNotFoundError) as exc:
            raise HTTPException(
                status_code=404, detail=DATASET_OR_PROFILE_NOT_FOUND
            ) from exc
        except DatasetNotReadyError as exc:
            # The error carries only the dataset id.
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except DeliveryInProgressError as exc:
            raise _in_progress(exc) from exc
        except CredentialUnavailableError as exc:
            raise HTTPException(
                status_code=503, detail="임시 비밀번호 저장소 설정을 확인하세요."
            ) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="전송 대기열 또는 임시 비밀번호 저장소에 연결할 수 없습니다.",
            ) from exc
