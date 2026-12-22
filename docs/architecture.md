# 구조

DatasetUI가 어떤 서비스로 이루어지고 데이터와 작업이 어떻게 흐르는지, 코드가 어떻게 나뉘어 있는지 설명한다.
설치는 [installation.md](installation.md), 개발 환경은 [development.md](development.md)에 있다.

## 한눈에 보기

```text
브라우저
   │ HTTPS (443)
   ▼
caddy ── /api/health, /api/v1/* ──▶ api (FastAPI) ──── 작업 ID ────▶ redis
   │                                 │                                 │
   └──── 나머지 주소 ─▶ web (Next.js)  │                                 ▼
                                     │                      worker-io, worker-cpu,
                                     │                      worker-converter-v21, worker-gpu
                                     │                                 │
                   ┌─────────────────┴─────────────────────────────────┤
                   ▼                                                   ▼
     DATASETUI_DATA_ROOT (로컬 디스크)                    DATASETUI_NAS_ROOT (NAS)
     registry/  레지스트리(SQLite), 작업 상태              raw/        원본 데이터셋
     staging/   만드는 중인 결과                          derived/    작업으로 만든 데이터셋
     jobs/      미리보기, 모델, 상태 파일                  exports/    NAS로 내보낸 사본
     cache/     파일 해시, 마스크 캐시                     manifests/  실행 기록
```

- 브라우저는 데이터셋 파일도 `api`에서 받는다. NAS를 직접 열지 않는다.
- 오래 걸리는 일은 모두 작업(job)이 된다. `api`는 작업을 등록하고 바로 응답하며, 작업자(worker)가 실행한다.
- 작업의 상태는 레지스트리에 있다. Redis에는 어떤 작업을 실행할지 알리는 ID만 들어간다.

## 서비스

[`compose.yaml`](../compose.yaml)이 기본 구성이다.

| 서비스                 | 하는 일                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `caddy`                | 80·443 포트를 연다. HTTP를 HTTPS로 보내고, 내부 인증서로 HTTPS 연결을 받아 `api`와 `web`으로 나눠 보낸다. `DATASETUI_HOST`에 적은 이름으로만 응답한다.             |
| `web`                  | Next.js 웹 앱이다. 화면을 그리고, Hugging Face 비공개 데이터셋의 영상을 중계하는 주소(`/api/proxy`)를 갖는다.                                                      |
| `api`                  | FastAPI 서버다. 요청을 검사하고, 레지스트리를 읽고 쓰고, 작업을 대기열에 넣고, 데이터셋 파일을 보낸다. 작업자가 멈춰 끊긴 작업은 다시 대기열에 넣는다.             |
| `redis`                | RQ 대기열이다. 디스크에 기록(AOF)하므로 다시 시작해도 대기 중인 작업이 남는다.                                                                                     |
| `credential-store`     | 학습 PC로 복사할 때 입력한 비밀번호만 담는 별도 Redis다. 디스크에 쓰지 않고, `DATASETUI_CREDENTIAL_TTL_SECONDS`가 지나면 지운다. 작업자가 꺼내 쓰면 바로 사라진다. |
| `worker-io`            | 라이브러리 확인, Hugging Face 가져오기·업로드, 내보내기, 학습 PC 복사, 영역 분할 결과 만들기를 실행한다.                                                           |
| `worker-cpu`           | 선별·가공, 합치기, 검증을 실행한다. 고정된 버전의 LeRobot과 CPU용 PyTorch가 들어 있다.                                                                             |
| `worker-converter-v21` | v2.1 변환만 실행한다. Python 3.10으로 따로 둔다.                                                                                                                   |
| `worker-gpu`           | SAM 3.1과 YOLO를 쓰는 작업을 실행한다. 프로세스 하나가 계속 살아 있으면서 SAM 모델을 GPU에 올려 둔다. `segmentation` profile을 켤 때만 실행된다.                   |
| `gpu-monitor`          | 5초마다 `nvidia-smi`를 읽어 `jobs/gpu-status.json`에 쓴다. `api`가 이 파일을 읽어 화면에 GPU 상태를 보인다. `segmentation` profile을 켤 때만 실행된다.             |

`worker-cpu`, `worker-converter-v21`, `worker-gpu`는 `raw/`를 읽기 전용으로 연결한다.
Hugging Face 쓰기 토큰과 SSH 키는 입출력 작업자(`worker-io`, `compose.server.yaml`을 더하면 `worker-io-rerender`와 `worker-io-light`도)에만 연결한다. `api`는 쓰기 토큰이 설정되어 있는지만 안다.

### 코어가 많은 서버

`.env`에 `COMPOSE_FILE=compose.yaml:compose.server.yaml`을 적으면
[`compose.server.yaml`](../compose.server.yaml)이 작업자 구성을 바꾼다.

- 입출력 대기열마다 작업자를 따로 둔다. 짧은 일이 긴 내보내기 뒤에서 기다리지 않는다.
- `worker-cpu`가 adaptive pool이 되어 CPU 작업을 최대 4개까지 동시에 실행한다.
- `worker-gpu`를 뺀 작업자마다 CPU와 메모리 한도를 둔다. 합하면 CPU 28개, 메모리 112 GiB다.

adaptive pool(`backend/datasetui/adaptive_pool.py`)은 새 작업을 시작해도 되는지 5초마다 판단한다.

1. 실행 중인 작업과 새 작업의 몫(작업마다 CPU 4개, 메모리 8 GiB)을 뺀 뒤에도 서버의 CPU와 메모리가 각각 30% 이상 남아야 시작한다.
2. 실행 중인 작업이 있으면 I/O 대기가 10%를 넘지 않는지도 본다. 여유가 두 번 이어서 확인되고 앞 작업을 시작한 지 10초가 지나야 다음 작업을 시작한다. 실행 중인 작업이 없으면 이 조건은 건너뛴다.
3. 한 번에 작업 하나를 별도 프로세스로 시작한다.

작업 하나의 몫과 남겨 둘 비율은 `compose.server.yaml`에서 바꾼다. 이미 실행 중인 작업은 여유가 줄어도 멈추지 않는다.
판단 결과는 `jobs/adaptive-pool.json`에 쓰고 「작업 기록」 화면이 보여 준다.

## 대기열과 작업 종류

작업 종류마다 대기열이 정해져 있다. 정하는 곳은 `backend/datasetui/queueing.py`의 `JOB_QUEUES` 하나다.

| 대기열            | 작업 종류                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cpu`             | `curation.materialize`, `datasets.merge`, `datasets.validate`, `datasets.delivery_preflight`, `phase2.smoke`(대기열과 작업자가 도는지 확인하는 빈 작업)                                                                                                         |
| `converter-v21`   | `datasets.convert_v21`                                                                                                                                                                                                                                          |
| `io-light`        | `datasets.scan`, `hf.delete`, 프롬프트가 없는 `segmentation.sample`                                                                                                                                                                                             |
| `io-rerender`     | 저장된 마스크로 다시 그리는 `segmentation.preview`                                                                                                                                                                                                              |
| `io`              | `hf.import`, `datasets.empty_trash`, `datasets.export_nas`, `datasets.upload_hf`, `datasets.copy_pc_key`, `datasets.copy_pc_password`, `segmentation.batch_prepare`, `segmentation.export`, `segmentation.batch_export`, 프롬프트가 없는 `segmentation.preview` |
| `gpu-interactive` | 프롬프트가 있는 `segmentation.sample`                                                                                                                                                                                                                           |
| `gpu`             | 프롬프트가 있는 `segmentation.preview`, `robot_body.calibrate`, `keep_model.train`                                                                                                                                                                              |

작업자는 적힌 순서대로 대기열을 비운다.

| 대기열                   | `compose.yaml`                                       | `compose.server.yaml`을 더했을 때 |
| ------------------------ | ---------------------------------------------------- | --------------------------------- |
| `io-light`               | `worker-io` (`io-light` → `io-rerender` → `io` 순서) | `worker-io-light`                 |
| `io-rerender`            | `worker-io`                                          | `worker-io-rerender`              |
| `io`                     | `worker-io`                                          | `worker-io`                       |
| `cpu`                    | `worker-cpu` (한 번에 하나)                          | `worker-cpu` (adaptive pool)      |
| `converter-v21`          | `worker-converter-v21`                               | `worker-converter-v21`            |
| `gpu-interactive`, `gpu` | `worker-gpu` (`gpu-interactive` 먼저)                | `worker-gpu`                      |

## 데이터가 있는 곳

### 로컬 디스크 (`DATASETUI_DATA_ROOT`)

| 폴더                               | 내용                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry/datasetui.sqlite3`       | 레지스트리. 데이터셋 목록, 사용자, 작업과 진행 이력, Flag, 언어 주석, 선별·가공 Recipe, 검증 결과, 영역 분할 상태가 들어 있다. WAL 모드로 연다.      |
| `redis/`                           | 대기열의 AOF 기록                                                                                                                                    |
| `staging/`                         | 만드는 중인 결과. 다 만들고 검사한 뒤 NAS로 옮긴다.                                                                                                  |
| `jobs/`                            | 영역 분할의 샘플과 미리보기, 로봇 몸체 캘리브레이션, 학습한 YOLO 모델, 상태 파일(`gpu-status.json`, `adaptive-pool.json`, `maintenance-notice.json`) |
| `cache/`                           | Hugging Face 캐시, 영역 분할 마스크 캐시, 파일 해시(`integrity/file-digests.sqlite3`)                                                                |
| `ssh-private/`, `ssh-known-hosts/` | 학습 PC로 복사할 때 쓰는 SSH 키와 호스트 키                                                                                                          |
| `caddy/`, `caddy-config/`          | 인증서와 Caddy 상태                                                                                                                                  |

데이터셋을 통째로 `staging/`에 만드는 작업은 먼저 필요한 용량을 예약한다(`staging_space.py`).
남는 공간이 `DATASETUI_STAGING_MIN_FREE_GIB`(기본 2 GiB)보다 적어지면 시작하지 않고 실패한다.

### NAS (`DATASETUI_NAS_ROOT`)

| 폴더         | 내용                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `raw/`       | 원본 데이터셋. Hugging Face에서 가져온 것은 `raw/hf/<조직>/<이름>/revisions/<커밋>`에 revision마다 새 폴더로 둔다.                          |
| `derived/`   | 선별·가공, 합치기, 변환, 영역 분할로 만든 데이터셋                                                                                          |
| `exports/`   | 「전달」에서 NAS로 내보낸 사본                                                                                                              |
| `manifests/` | 작업이 남긴 기록(JSON). `curation/`, `merge/`, `conversion/`, `segmentation/`, `delivery/`에는 작업 ID로, `hf/`에는 커밋으로 이름을 붙인다. |

휴지통은 같은 저장 영역 안의 `.datasetui-trash/<데이터셋 ID>`다.
휴지통으로 옮기기와 복구는 폴더 이름만 바꾸므로 파일을 복사하지 않는다. 휴지통 비우기만 파일을 지운다.

## 작업이 처리되는 순서

```text
요청 ─▶ 검사 ─▶ 레지스트리에 등록(queued) ─▶ Redis에 작업 ID ─▶ 작업자가 가져감(running)
                                                                     │ heartbeat, 진행률
                     succeeded / failed / cancelled / interrupted ◀──┘
```

1. **요청**: route가 내용을 검사하고 `create_job`으로 레지스트리에 등록한다.
   요청에는 idempotency key가 있다. 같은 사용자가 같은 key로 같은 내용을 다시 보내면 이미 있는 작업을 돌려준다.
   내용이 다르면 409로 거절한다. 그래서 연결이 끊겨 다시 보내도 작업이 두 개 생기지 않는다.
2. **대기열**: `dispatch_registered_job`이 작업 ID만 Redis에 넣는다. Redis가 잠시 응답하지 않아도 작업은 `queued`로 남고 서버가 다시 넣는다.
3. **lease와 heartbeat**: 작업자의 `run_job`이 작업을 가져가면 120초(`DATASETUI_JOB_LEASE_SECONDS`)짜리 lease(임대)를 얻고
   20초(`DATASETUI_JOB_HEARTBEAT_SECONDS`)마다 늘린다. 진행률과 결과는 lease를 가진 작업자만 쓸 수 있다.
4. **진행률**: `JobProgressReporter`가 단계, 처리한 수와 전체 수, 걸린 시간을 `jobs.progress_json`에 쓴다. 보통 1초에 한 번을 넘지 않는다.
   여러 단계인 작업은 `WeightedProgress`가 단계별 몫을 합쳐 전체 진행률을 낸다. 전체 양을 알 수 없는 구간에는 퍼센트를 표시하지 않는다.
5. **마무리**: 결과를 공개하기 직전에 `begin_job_finalization`을 부른다. 이때부터는 취소할 수 없다.
6. **결과**: 성공하면 `result_json`과 만든 데이터셋을 기록한다. 실패하면 오류 코드와 화면에 보일 문장을 기록한다.

### 작업자가 멈췄을 때

`api`는 5초마다 `recover_workflows`를 실행한다. 브라우저가 닫혀 있어도 동작한다.
lease가 끝난 작업은 상태에 따라 다르게 처리한다.

| 상황                                                                         | 처리                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 보통의 작업                                                                  | 대기열에 다시 넣어 처음부터 실행한다.                        |
| `DATASETUI_JOB_MAX_ATTEMPTS`(기본 3)번 실행하는 동안 매번 작업자가 멈춘 작업 | `worker_lost_repeated`로 실패한다.                           |
| `datasets.validate`                                                          | 다시 시작하지 않고 `validation_interrupted`로 실패한다.      |
| 취소를 요청한 작업                                                           | `cancelled`가 된다.                                          |
| 결과를 공개하던 작업                                                         | `interrupted`가 된다. 결과를 사람이 확인한 뒤 다시 요청한다. |

### 취소

작업을 만든 사용자만 취소할 수 있다(`POST /api/v1/jobs/{id}/cancel`).
대기 중이면 바로 `cancelled`가 되고 대기열에서 빠진다.
실행 중이면 요청을 기록하고, 작업자 안의 `cancellation_monitor`가 이를 읽어 작업을 멈추고 자식 프로세스를 끝낸다.
결과를 공개하는 단계에 들어갔으면 409로 거절한다.

### 전달

전달 작업(`datasets.export_nas`, `datasets.upload_hf`, `datasets.copy_pc_key`, `datasets.copy_pc_password`)은
`datasets.delivery_preflight` 작업과 함께 만들어지고, 검사가 통과해야 대기열에 들어간다.

## 데이터셋의 식별과 보호

원본 데이터셋은 고치지 않는다. 모든 처리는 원본을 읽고 `derived/`에 새 데이터셋을 만든다. 이를 지키는 장치는 다음과 같다.

- **등록**: 「새로 확인」이 `raw/`와 `derived/`를 훑어 `meta/info.json`이 있는 폴더를 등록한다. 작업이 만든 데이터셋과 Hugging Face에서 가져온 데이터셋은 그 작업이 끝날 때 바로 등록한다(`register_published_outputs`, `Database.register_dataset`). 심볼릭 링크가 섞인 폴더는 쓸 수 없는 데이터셋으로 표시한다.
- **fingerprint**(화면의 「메타데이터 지문」): 레지스트리의 fingerprint는 `meta/info.json` 내용의 SHA-256이다. 작업은 요청할 때의 fingerprint를 함께 저장한다. 실행할 때 값이 다르면 `source_revision_changed`로 실패한다.
- **content manifest**: 모든 파일의 SHA-256과 이를 합친 tree SHA-256이다(`content_integrity.dataset_content_manifest`). 내보내기 검사는 결과를 이 manifest와 검사 규칙 버전(`VALIDATOR_POLICY`)에 묶는다. 전달 직전에 다시 비교하므로, 검사한 뒤 파일이 바뀌면 전달하지 않는다.
- **작업 중 변경 감지**: 가공 작업은 시작할 때 파일 목록·크기·수정 시각을 기억하고 끝날 때 비교한다(`source_tree_identity`, `assert_source_unchanged`).
- **공개**: `publish_outputs`는 결과를 `derived/` 안의 임시 이름으로 복사하고, 다시 읽어 해시를 비교한 뒤 최종 이름으로 바꾼다. 같은 이름에 다른 내용이 있으면 덮어쓰지 않고 실패한다.
- **파일 전송**: `GET /api/v1/datasets/{id}/files/{path}`는 등록된 데이터셋 폴더 안의 일반 파일만 연다. 심볼릭 링크를 따라가지 않고, ETag와 Range를 지원한다.

`<video>`가 mp4를 요청하면 한 번에 최대 1 MiB(`DATASETUI_DATASET_VIDEO_RANGE_BYTES`)만 보낸다.
멈춰 있는 플레이어의 응답이 HTTP/2 연결의 수신 창을 채워 다른 요청을 막지 않게 하기 위해서다.

## 백엔드 패키지

경로는 `backend/datasetui/` 기준이다.

| 패키지          | 맡은 일                                                                                 |
| --------------- | --------------------------------------------------------------------------------------- |
| `api/`          | 모든 HTTP route. 요청 검사와 응답 문장                                                  |
| `database/`     | 레지스트리. schema, migration, 기능별 query                                             |
| `dataset_io/`   | 데이터셋 파일 읽기·쓰기, 영상 처리, 결과 공개                                           |
| `curation/`     | 에피소드 선별, 구간 자르기, 언어 주석 쓰기                                              |
| `merge/`        | 합치기 요청 검사, schema 맞추기, 쓰기                                                   |
| `statistics/`   | 에피소드와 데이터셋 통계 계산                                                           |
| `validation/`   | 구조·영상·통계 검사와 결과 정리                                                         |
| `delivery/`     | NAS·Hugging Face·학습 PC 전달과 전달 흐름                                               |
| `official/`     | 고정한 LeRobot 버전의 편집 기능. `lerobot_source_lock.json`으로 설치된 소스를 확인한다. |
| `relative/`     | relative action 통계                                                                    |
| `segmentation/` | SAM 3.1 영역 분할: 샘플, 미리보기, 검토, 일괄 적용, 내보내기                            |
| `robot_body/`   | 로봇 프로필, 로봇 몸체 마스크, 3D 보기                                                  |
| `keep_model/`   | YOLO 모델 학습과 적용                                                                   |

여러 패키지가 함께 쓰는 것은 최상위 모듈에 있다. 주요 모듈은 다음과 같다.

| 모듈                                                     | 맡은 일                                |
| -------------------------------------------------------- | -------------------------------------- |
| `main.py`, `application.py`, `config.py`                 | 앱 조립, 복구 반복, 환경 변수 읽기     |
| `queueing.py`                                            | 작업 종류별 대기열, RQ에 넣기          |
| `tasks.py`, `jobs.py`                                    | 작업자 진입점, 작업 종류별 실행        |
| `job_progress.py`, `job_cancellation.py`                 | 진행률, 취소                           |
| `adaptive_pool.py`, `resource_admission.py`              | CPU 작업의 동시 실행 판단              |
| `datasets.py`, `dataset_files.py`, `dataset_trash.py`    | 라이브러리 확인, 파일 전송, 휴지통     |
| `content_integrity.py`, `staging_space.py`               | 파일 해시와 manifest, 준비 공간 예약   |
| `huggingface.py`, `conversion.py`, `credential_store.py` | Hugging Face, v2.1 변환, 비밀번호 보관 |

### 계층 규칙

`backend/tests/test_code_structure.py`가 소스를 읽어 다음 네 가지를 검사한다.

1. 레지스트리 SQL은 `database/`에서만 실행한다. 별도 SQLite 파일을 쓰는 `content_integrity.py`만 예외다.
2. HTTP router는 `api/`와 `application.py`에서만 만든다.
3. `database/`는 다른 기능 패키지를 import하지 않는다.
4. 두 패키지가 서로를 import하지 않는다. 예외는 `merge`–`official`, `keep_model`–`segmentation`, `robot_body`–`segmentation` 세 쌍이고, 늘리지 않는다. 함께 쓰는 부분은 더 아래 모듈로 옮긴다.

`segmentation/` 안의 순서는 그 패키지의 `__init__.py`에 적혀 있다.

## 웹 앱

```text
src/
├─ app/
│  ├─ (workbench)/               작업 화면 (library, datasets, augment, validate, deliver, merge, jobs, profiles, viewer)
│  ├─ [org]/[dataset]/[episode]/ 에피소드 보기
│  ├─ api/                       웹 서버의 route (Hugging Face 로그인·중계, 실행 중인 웹 버전)
│  └─ globals.css, theme.css     디자인 토큰과 공용 규칙
├─ components/
│  ├─ workbench/                 작업 화면의 구성 요소 (segmentation/, curation/ 포함)
│  ├─ robot-3d/                  로봇 3D 보기
│  └─ *.tsx                      에피소드 보기의 패널
├─ lib/                          API client, 화면 논리, 문구
├─ context/                      에피소드 보기의 공유 상태
├─ utils/                        dataset 읽기, 문자열·숫자 변환
└─ types/                        dataset과 episode의 타입
```

왼쪽 메뉴의 항목과 화면 주소는 `src/lib/workbench-navigation.ts`가 정한다.
백엔드와는 `src/lib/workbench-api.ts`, `segmentation-api.ts`, `keep-model-api.ts`, `robot-view-api.ts`로 통신한다.
주기적으로 다시 읽는 화면은 `src/lib/use-polling.ts`를 쓴다. 탭이 숨겨지면 멈추거나 느려지고, 다시 보이면 바로 읽는다.

### 에피소드 보기가 읽는 데이터셋 형식

`src/app/[org]/[dataset]/[episode]/fetch-data.ts`의 `getEpisodeData`가 `meta/info.json`의 `codebase_version`을 보고 읽는 방법을 고른다.
주소의 `[org]` 자리가 `~nas`이면 라이브러리의 데이터셋을 `api`에서 읽고, 아니면 Hugging Face에서 읽는다.

|                 | v2.0, v2.1                                                  | v3.0                                                                  |
| --------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- |
| 읽는 함수       | `getEpisodeDataV2`                                          | `getEpisodeDataV3`                                                    |
| 데이터 파일     | 에피소드마다 parquet 하나. 경로는 `info.data_path` 틀       | 여러 에피소드가 `data/chunk-000/file-000.parquet` 하나를 나눠 쓴다.   |
| 에피소드의 위치 | 에피소드 번호 ÷ `chunks_size`                               | `meta/episodes/`의 `dataset_from_index`, `dataset_to_index`           |
| 영상            | 에피소드와 카메라마다 mp4 하나. 경로는 `info.video_path` 틀 | 여러 에피소드가 mp4 하나를 나눠 쓴다. 카메라마다 시작·끝 시각이 있다. |
| 작업 문장(task) | `language_instruction`, `task`, `meta/tasks.jsonl` 순서     | 에피소드의 `tasks`, `language_instruction`, `meta/tasks.parquet` 순서 |

- v3.0의 `meta/episodes/`는 여러 파일일 수 있다. `iterateEpisodeMetadataFilesV3`가 모든 chunk를 차례로 읽는다.
- `meta/tasks.parquet`은 행 순서가 아니라 `task_index` 열의 값으로 찾는다.
- parquet의 정수는 BigInt로 온다. 계산하기 전에 `bigIntToNumber`(`src/utils/typeGuards.ts`)로 바꾼다.
- 영상이 없는 데이터셋(`video_path`가 `null`)은 열지 않는다.
