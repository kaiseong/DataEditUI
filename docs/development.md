# 개발

웹 앱과 백엔드를 로컬에서 실행하고, 검사하고, 기능을 추가하는 방법을 설명한다.
코드 구성은 [architecture.md](architecture.md), 화면 규칙은 [design-system.md](design-system.md)에 있다.

## 준비물

| 도구                      | 쓰는 곳                                                     |
| ------------------------- | ----------------------------------------------------------- |
| [Bun](https://bun.sh) 1.x | 웹 앱 실행, 빌드, 검사                                      |
| Python 3.12               | 백엔드. v2.1 변환 작업자의 이미지는 Python 3.10이다.        |
| Redis                     | 작업 대기열. 없으면 화면은 열리지만 작업이 실행되지 않는다. |
| Docker, Docker Compose    | 전체 구성을 그대로 띄울 때                                  |

NVIDIA GPU는 SAM 3.1과 YOLO 작업을 실제로 실행할 때만 필요하다. 웹 앱, API, 테스트는 GPU 없이 동작한다.

Linux를 기준으로 한다. 다른 운영체제에서는 라이브러리의 휴지통이 동작하지 않고, 작업을 취소해도 자식 프로세스를 끝내지 못한다.

## 웹 앱 실행

```bash
bun install --frozen-lockfile
DATASETUI_API_ORIGIN=http://127.0.0.1:7861 bun dev -H 127.0.0.1
```

`http://localhost:3000`을 연다. DatasetUI에는 로그인이 없으므로 `-H 127.0.0.1`로 이 PC에서만 열리게 한다.

`DATASETUI_API_ORIGIN`을 적으면 Next.js가 `/api/v1/*` 요청을 그 주소로 넘긴다(`next.config.ts`).
적지 않으면 작업 화면은 데이터를 읽지 못하고, Hugging Face 데이터셋을 여는 에피소드 보기만 쓸 수 있다.
`bun run build`로 만든 앱에서는 빌드할 때의 값이 고정된다. Docker 구성에서는 Caddy가 주소를 나누므로 이 변수를 쓰지 않는다.

패키지 관리와 스크립트 실행에는 항상 `bun`을 쓴다. `npm`이나 `yarn`의 lock 파일을 만들지 않는다.

## 백엔드 실행

Python 3.12가 필요하다. Ubuntu에서는 먼저 `sudo apt install python3-venv`를 실행한다. 데이터는 임시 폴더에 둔다.

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -c constraints/api.txt -r requirements-dev.txt

docker run -d --rm --name datasetui-dev-redis -p 127.0.0.1:6379:6379 redis:7.4-alpine

export SCRATCH=/tmp/datasetui-dev
mkdir -p $SCRATCH/nas/{raw,derived,exports,manifests} $SCRATCH/{cache,staging,jobs}
export DATASETUI_HOST=localhost
export DATASETUI_ALLOWED_ORIGINS=http://localhost:3000
export DATASETUI_DB_PATH=$SCRATCH/datasetui.sqlite3
export DATASETUI_NAS_ROOT=$SCRATCH/nas
export DATASETUI_CACHE_ROOT=$SCRATCH/cache
export DATASETUI_STAGING_ROOT=$SCRATCH/staging
export DATASETUI_JOBS_ROOT=$SCRATCH/jobs
export REDIS_URL=redis://127.0.0.1:6379/0

uvicorn datasetui.main:app --host 127.0.0.1 --port 7861 --reload
```

- 레지스트리 파일과 테이블은 처음 실행할 때 만들어진다.
- `DATASETUI_ALLOWED_ORIGINS`에 없는 Origin에서 온 `/api/v1/*` 요청은 403으로 거절된다. `bun dev`의 주소를 적어야 화면에서 저장과 작업 요청이 된다.
- 상태는 `curl http://127.0.0.1:7861/api/v1/system/health`로 본다. 레지스트리와 Redis가 모두 정상이면 200, 아니면 503이다.

작업을 실행하려면 다른 터미널에서 가상 환경을 켜고 위의 `export` 줄을 다시 넣은 뒤 작업자를 띄운다.

```bash
cd backend && source .venv/bin/activate
rq worker --url $REDIS_URL --serializer rq.serializers.JSONSerializer io-light io-rerender io cpu converter-v21
```

라이브러리는 비어 있다. 작은 LeRobot 데이터셋(`meta/info.json`이 있는 폴더)을 `cp -rL <데이터셋> $SCRATCH/nas/raw/`로 복사하고 「라이브러리」에서 「새로 확인」을 누른다. 심볼릭 링크가 든 폴더는 쓸 수 없다.

이 작업자는 GPU 작업을 뺀 작업을 처리한다. `DATASETUI_PROCESSOR_ENGINE`을 정하지 않았으므로 합치기와 선별·가공은 DatasetUI writer로 실행된다([두 처리 엔진](processing.md#두-처리-엔진)). LeRobot 경로와 Relative Action에는 PyTorch와 고정한 LeRobot이 필요하므로 `backend/Dockerfile.processor`의 이미지에서 확인한다. `meta/episodes_stats.jsonl`이 있는 v2.0·v2.1 데이터셋에서 에피소드만 고르거나 합치는 작업도 통계를 합칠 때 LeRobot을 쓰므로 이 작업자에서는 실패한다. GPU 작업은 `backend/Dockerfile.segmentation`으로 만든 `worker-gpu`에서 실행한다.

환경 변수 전체는 [configuration.md](configuration.md)에 있다.

## 검사

### 웹 앱

```bash
bun run validate                                      # 전체: 타입, lint, 서식, 테스트
bun test src/lib/__tests__/theme-contrast.test.ts     # 파일 하나
bun run format                                        # 서식 고치기
```

| 명령                   | 하는 일                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `bun run type-check`   | 앱과 테스트의 타입 검사                                                |
| `bun run lint`         | ESLint                                                                 |
| `bun run format:check` | Prettier. `src/`와 함께 `docs/`, `backend/`의 문서와 설정 파일도 본다. |
| `bun test`             | `bun:test` 테스트. 대상 코드 옆의 `__tests__/`에 있다.                 |

`next build`는 타입 오류와 lint 오류를 무시한다(`next.config.ts`). 빌드가 되어도 `bun run validate`를 따로 실행한다.

### 백엔드

```bash
cd backend
pip install -r requirements-dev.txt scipy opencv-python-headless
CUDA_VISIBLE_DEVICES= PYTHONPATH=.:tests python -m pytest -q -p no:cacheprovider tests
CUDA_VISIBLE_DEVICES= PYTHONPATH=.:tests python -m pytest -q -p no:cacheprovider tests/test_code_structure.py
```

- `scipy`와 `opencv-python-headless`는 일부 테스트만 쓴다. OpenCV가 없으면 `test_keep_model.py`를 건너뛴다.
- PyTorch, `open3d`, LeRobot이 없으면 그것을 쓰는 테스트를 건너뛴다.
- API 테스트는 `tests/conftest.py`의 `client`, `database`, `dispatcher`를 쓴다. `RecordingDispatcher`가 대기열을 대신하므로 Redis가 없어도 된다.

### 브라우저

실제 브라우저로 화면을 여는 검사는 [`scripts/browser-checks/README.md`](../scripts/browser-checks/README.md)를 따른다.

## API 타입

백엔드의 요청·응답 모델을 바꾸면 TypeScript 타입을 다시 만든다.

```bash
cd backend && PYTHONPATH=.:tests python tests/api_types.py
```

- 결과는 `src/lib/api-schema.ts`다. 이 파일은 손으로 고치지 않는다. 오래된 상태면 `tests/test_api_contract.py`가 실패한다.
- 화면이 쓰는 타입은 `src/lib/workbench-api.ts` 같은 client 파일에 따로 있다. 모델과 이름이 같은 타입은 `src/lib/api-contract.ts`에 한 줄로 등록한다. 필드 이름이 어긋나면 `bun run type-check`가 알려 준다.

## 기능 추가

### API route

1. `backend/datasetui/api/`에서 맡은 영역의 모듈을 찾아 `register(router, ctx)` 안에 route를 넣는다.
2. 새 영역이면 모듈을 만들고 `api/__init__.py`의 `create_router` 목록에 더한다. 영역 분할 쪽은 `create_<이름>_router`를 만들어 `application.py`에서 등록한다.
3. 요청·응답 모델은 `models.py`에, 거절할 때의 문장은 `api/messages.py`에 둔다. 영역 분할은 `segmentation/contract.py`와 `segmentation/workflow_contract.py`(템플릿과 묶음), YOLO 모델은 `keep_model/contract.py`에 둔다.
4. SQL은 `database/`의 메서드로 쓰고 route에서는 그 메서드를 부른다.
5. 웹 client 함수를 더하고 API 타입을 다시 만든다.

NAS를 읽거나 오래 걸리는 일은 route에서 하지 않고 작업으로 만든다.

### 작업 종류

1. `queueing.py`의 `JOB_QUEUES`에 종류와 대기열을 적는다.
2. `jobs.py`의 `validate_job_payload`에 payload 검사를, `run_registered_job`에 실행 분기를 더한다.
3. `tasks.py`의 `run_job` 안에 있는 종류 목록에 더한다. 그래야 실행 함수가 `job_id`와 `worker_id`를 받아 진행률을 쓰고 lease를 확인할 수 있다.
4. route에서 `database.create_job(kind=…, queue_name=job_queue("<종류>"), profile_id=…, payload=…, idempotency_key=…)`로 등록하고 `ctx.dispatch_job(job)`으로 대기열에 넣는다. 영역 분할 쪽 router는 `dispatch_registered_job(database, dispatcher, settings, job)`을 쓴다. `POST /api/v1/jobs`는 `jobs.py`의 `JOB_HANDLERS`에 있는 종류만 받는다.
5. 기본 제한 시간이 맞지 않으면 `delivery/workflow.py`의 `dispatch_registered_job`에서 정한다. 기본값은 CPU 작업이 900초, I/O와 GPU 작업이 86,400초다.
6. 진행률은 `JobProgressReporter`로 쓰고, 여러 단계면 `WeightedProgress`로 묶는다.
7. 새 데이터셋을 만들면 `dataset_io/publish.py`의 `publish_outputs`로 공개하고, 이어서 `register_published_outputs`로 레지스트리에 등록한다. `database/job_outputs.py`의 `OUTPUT_LOCATIONS`에도 종류와, 작업 결과에서 출력이 들어 있는 항목 이름을 적는다(결과 자체가 출력이면 빈 문자열). 적지 않으면 「작업 기록」과 원본의 「개요」에 만든 데이터셋의 링크가 나오지 않는다.
8. 화면에 보일 이름을 `src/lib/job-presentation.ts`의 `LABELS`에 적는다.

`tests/test_job_queue_assignment.py`가 모든 작업 종류에 대기열이 있는지 검사한다. 새 종류의 대기열이 하나로 정해져 있으면 이 파일의 `test_static_queues_are_unchanged`에 있는 목록에 더하고, payload에 따라 달라지면 `_ROUTED_PAYLOADS`에 payload의 예와 대기열을 적는다.
사용자에게 보일 오류 코드를 더했으면 `tests/test_public_failure_codes.py`에도 적는다.

### 레지스트리 변경

1. `database/schema.py`의 `MIGRATIONS` 끝에 `(버전, (SQL, …))`을 더한다. 서버가 시작할 때 빠진 버전을 차례로 적용하고 `schema_migrations`에 기록한다.
2. 이미 있는 항목은 고치지 않는다. 적용이 끝난 레지스트리에는 다시 실행되지 않는다.
3. 영역 분할, 로봇 몸체, YOLO 모델의 테이블은 `database/feature_tables.py`의 `ensure_…` 함수가 API가 시작할 때 만든다(`segmentation_frame_snapshots`만 처음 쓸 때). 영역 분할의 변경은 `SEGMENTATION_SCHEMA_VERSIONS`에 1001부터 이어지는 번호로 적는다.
4. query는 `database/`의 해당 mixin에 메서드로 더한다.
5. `tests/test_database.py`에 이전 버전의 레지스트리를 여는 테스트를 더한다. 이 파일과 `tests/test_jobs_api.py`는 적용된 버전 전체를 `list(range(1, …))`로 비교하므로 끝 번호도 새 버전에 맞게 올린다.

### 로봇 프로필

로봇 프로필은 URDF, state 열의 배치, 카메라 위치를 묶은 것이다. 로봇 몸체 마스크와 에피소드 보기의 3D 보기가 쓴다.

1. `backend/datasetui/robot_body/assets/<이름>/`에 URDF, 메시, `camera_models.json`, 출처와 만든 방법을 적은 `README.md`를 둔다.
2. `robot_body/profiles.py`에 `RobotProfile`을 만들고 `ROBOT_PROFILES`에 등록한다. 기존 `rby1m-v1.2-high-speed`와 `rby1m-v1.3`을 본보기로 쓴다.
3. 주요 필드를 채운다.

| 필드                                                                                                    | 뜻                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `urdf_relpath`, `urdf_sha256`                                                                           | URDF 위치와 해시. 해시가 다르면 캘리브레이션과 마스크 작업이 실패한다. 3D 보기는 해시를 확인하지 않는다.                                              |
| `state_dim`, `arm_joints`, `gripper_columns`                                                            | `observation.state`의 열 수와 각 열의 뜻                                                                                                              |
| `finger_joints`, `finger_scale`, `torso_joints`, `head_joints`, `default_torso_deg`, `default_head_deg` | 손가락, 몸통, 머리의 관절과 기본값. 생략할 수 없다.                                                                                                   |
| `body_joints`                                                                                           | state에 든 몸통과 머리의 열. 없으면 기본 각도로 그린다.                                                                                               |
| `robot_types`, `name_markers`                                                                           | 3D 보기에서 이 프로필을 쓸 `robot_type`. 같은 `robot_type`에 프로필이 여럿이면 `name_markers`의 문자열이 state나 action의 값 이름에 든 프로필을 쓴다. |
| `roles`                                                                                                 | 캘리브레이션과 마스크에 쓰는 카메라: 장착 링크, 내부 파라미터, 자세 맞춤의 시작값. 비워 두면 3D 보기에만 쓰인다.                                      |
| `role_name_patterns`                                                                                    | 카메라 역할을 찾을 영상 이름. 비우면 카메라를 찾지 못한다.                                                                                            |
| `view_cameras`                                                                                          | 3D 보기에만 그리는 카메라의 위치                                                                                                                      |
| `camera_models_relpath`                                                                                 | 3D 보기에 그릴 카메라와 브라켓의 모양 파일(`camera_models.json`)                                                                                      |
| `action_poses`                                                                                          | action이 관절 값이 아니라 손의 pose일 때 읽는 방법                                                                                                    |

4. `tests/test_robot_body_view.py`와 `tests/test_robot_body_kinematics.py`에 새 프로필의 파일, 해시, 배치를 확인하는 테스트를 더한다.

`RobotProfile.link_group`은 링크 이름으로 오른팔, 왼팔, 몸통 위쪽과 머리, 받침(베이스, 바퀴, 몸통 아래쪽)을 나눈다. 링크 이름이 RB-Y1과 다른 로봇이면 이 규칙도 맞춘다. 전체 필드와 뜻은 `profiles.py`의 `RobotProfile`에 적혀 있다.

환경 변수 `DATASETUI_ROBOT_ASSETS_ROOT`로 assets 폴더를 바꿀 수 있다.

## 코드 규칙

- 화면 문구, API가 돌려주는 오류 문장, 문서는 한국어로 쓴다. 코드 주석, docstring, 로그는 영어로 쓴다.
- 원본 데이터셋은 고치지 않는다. 결과는 항상 새 데이터셋으로 만든다.
- HTTP route는 `api/`에만, 레지스트리 SQL은 `database/`에만 둔다. 두 패키지가 서로 import하지 않게 한다. `tests/test_code_structure.py`가 검사한다.
- 무거운 패키지(`torch`, SAM 3, LeRobot, `open3d`, `ultralytics`)는 쓰는 함수 안에서 import한다. 같은 `datasetui` 패키지가 네 개의 이미지에 들어가고, 이 패키지들은 일부 이미지에만 있다.
- v2.1 변환 이미지도 같은 코드를 읽으므로 Python 3.10에서 import할 수 있어야 한다.
- 작업은 중간에 끊기고 다시 시작될 수 있다고 보고 만든다. 만드는 중인 파일은 `staging/`에 두고 완성된 뒤에 공개한다.
- 화면의 색과 크기는 토큰을 쓴다([design-system.md](design-system.md)).
- 주기적으로 읽는 화면은 `src/lib/use-polling.ts`를 쓴다. 숨은 탭이 요청을 계속 보내지 않게 한다.
- 비밀 값, 실제 `.env`, 데이터셋 파일은 커밋하지 않는다. 커밋 하나에는 한 가지 변경만 담고, 보내기 전에 관련 검사를 실행한다.
