# 환경 변수

DatasetUI의 설정은 모두 환경 변수다. 서버를 설치할 때 정해야 하는 값은 [installation.md의 4절](installation.md#4-env-작성)에 있는 몇 개뿐이고, 나머지는 기본값으로 동작한다.

## 값을 바꾸는 방법

변수마다 값을 넣는 곳이 다르다. 아래 표의 「넣는 곳」은 다음 셋 중 하나다.

| 표시   | 뜻                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------- |
| `.env` | `compose.yaml`이 `.env`에서 읽어 컨테이너에 전달한다. `.env`에 적고 `docker compose up -d`를 실행한다 |
| 추가   | 코드가 읽지만 `compose.yaml`이 전달하지 않는다. `.env`에 적어도 효과가 없다. 아래처럼 서비스에 더한다 |
| 고정   | `compose.yaml`, `compose.server.yaml`, Dockerfile이 정한다. 보통 바꾸지 않는다                        |

「추가」 변수는 저장소에 `compose.override.yaml`을 만들어 넣는다. Docker Compose가 `compose.yaml`과 함께 자동으로 읽는다. API와 작업자가 같은 값을 보도록 백엔드 서비스 전체에 넣는다.

```yaml
# compose.override.yaml
x-extra: &extra
  environment:
    DATASETUI_SLOW_REQUEST_SECONDS: "5"
    DATASETUI_STAGING_MIN_FREE_GIB: "20"

services:
  api: *extra
  worker-io: *extra
  worker-cpu: *extra
  worker-converter-v21: *extra
  worker-gpu: *extra
```

`COMPOSE_FILE`로 `compose.server.yaml`을 쓰면 override 파일을 자동으로 읽지 않는다. 목록 끝에 직접 적고, 그 파일에만 있는 작업자 `worker-io-rerender`와 `worker-io-light`도 `services`에 더한다.

```dotenv
COMPOSE_FILE=compose.yaml:compose.server.yaml:compose.override.yaml
```

실제로 들어간 값은 `docker compose config`로 확인한다. 토큰도 함께 출력되므로 결과를 다른 사람에게 보내지 않는다.

켜고 끄는 변수는 `1`이면 켜고 `0`이면 끈다. 다른 표기를 받지 않는 변수도 있으므로 이 두 값만 쓴다.

## 주소와 표시

| 변수                             | 기본값                     | 넣는 곳 | 뜻                                                                                                                                        |
| -------------------------------- | -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_HOST`                 | `localhost`                | `.env`  | 브라우저가 여는 IP나 도메인. Caddy가 이 이름으로 인증서를 만들고 이 이름의 요청에만 답한다                                                |
| `DATASETUI_ALLOWED_ORIGINS`      | `https://<DATASETUI_HOST>` | `.env`  | API가 받아들일 화면의 주소(`Origin`). 쉼표로 구분한다. 적으면 기본값 대신 이 목록만 쓴다                                                  |
| `DATASETUI_TZ`                   | `Asia/Seoul`               | `.env`  | API와 작업자 컨테이너의 시간대. Caddy, 웹, Redis의 로그는 UTC로 남는다                                                                    |
| `DATASETUI_RELEASE`              | 없음                       | `.env`  | 화면과 상태 주소에 보일 버전 이름. 바뀌면 열려 있던 탭이 새로 고침을 권한다. 화면은 빌드할 때 이 값을 담으므로 바꾼 뒤 `--build`를 붙인다 |
| `DATASETUI_COMMIT`               | 없음                       | `.env`  | 버전 이름 옆에 보일 커밋. `DATASETUI_RELEASE`와 같은 방식이다                                                                             |
| `DATASETUI_SLOW_REQUEST_SECONDS` | `2`                        | 추가    | 이 시간(초)보다 오래 걸린 API 요청을 `slow request` 로그로 남긴다. 최소 0.1                                                               |

## 저장 위치와 실행 사용자

| 변수                             | 기본값              | 넣는 곳 | 뜻                                                                                         |
| -------------------------------- | ------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `DATASETUI_DATA_ROOT`            | `./.runtime/data`   | `.env`  | 레지스트리, 작업 파일, 캐시, 준비 공간을 두는 호스트 폴더                                  |
| `DATASETUI_NAS_ROOT`             | `./.runtime/nas`    | `.env`  | 데이터셋을 두는 호스트 폴더. 적으면 `prepare-host.sh`가 NFS나 CIFS인지 확인한다            |
| `DATASETUI_MODEL_ROOT`           | `./.runtime/models` | `.env`  | SAM과 YOLO 가중치를 두는 호스트 폴더. 컨테이너에는 `/data/models`로 읽기 전용으로 연결된다 |
| `DATASETUI_UID`, `DATASETUI_GID` | `1000`              | `.env`  | API, 작업자, Redis를 실행하는 사용자와 그룹의 번호                                         |

`DATASETUI_NAS_ROOT`는 호스트에서만 이 값이고, 컨테이너 안에서는 항상 `/mnt/datasetui-nas/DatasetUI`다.

## 작업 시간과 다시 시도

단위는 모두 초다. 시간 한도를 넘긴 작업은 실패로 끝나고 자동으로 다시 시도하지 않는다.

| 변수                                    | 기본값  | 넣는 곳 | 뜻                                                                                                      |
| --------------------------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `DATASETUI_VALIDATION_TIMEOUT_SECONDS`  | `3600`  | `.env`  | 빠른 검사와 전체 검사의 한도                                                                            |
| `DATASETUI_EXPORT_GATE_TIMEOUT_SECONDS` | `86400` | `.env`  | 내보내기 검사와 전달하기 전 검사의 한도                                                                 |
| `DATASETUI_MERGE_TIMEOUT_SECONDS`       | `86400` | `.env`  | 합치기의 한도                                                                                           |
| `DATASETUI_CURATION_TIMEOUT_SECONDS`    | `86400` | `.env`  | 선별·가공의 한도                                                                                        |
| `DATASETUI_TRIM_TIMEOUT_SECONDS`        | `86400` | 추가    | Trim이나 언어 주석을 넣는 선별·가공의 한도. `DATASETUI_CURATION_TIMEOUT_SECONDS`와 비교해 큰 값을 쓴다  |
| `DATASETUI_RELATIVE_TIMEOUT_SECONDS`    | `86400` | 추가    | Relative Action을 만드는 선별·가공의 한도. 마찬가지로 가장 큰 값을 쓴다                                 |
| `DATASETUI_CONVERSION_TIMEOUT_SECONDS`  | `86400` | `.env`  | v2.1 변환의 한도                                                                                        |
| `DATASETUI_IO_JOB_TIMEOUT_SECONDS`      | `86400` | `.env`  | 입출력과 GPU 대기열의 한도: 스캔, 가져오기, 전달, 영역 분할의 계산과 내보내기, YOLO 학습                |
| `DATASETUI_JOB_TIMEOUT_SECONDS`         | `900`   | `.env`  | 위에 자기 한도가 없는 CPU 작업의 한도. 화면에서 시작하는 CPU 작업에는 모두 자기 한도가 있어 영향이 없다 |
| `DATASETUI_JOB_LEASE_SECONDS`           | `120`   | `.env`  | 작업자가 살아 있다는 표시(lease)가 이 시간 동안 없으면 작업자가 사라졌다고 본다. 최소 3                 |
| `DATASETUI_JOB_HEARTBEAT_SECONDS`       | `20`    | `.env`  | 작업자가 그 표시를 남기는 간격. `DATASETUI_JOB_LEASE_SECONDS`의 3분의 1보다 길면 3분의 1을 쓴다         |
| `DATASETUI_JOB_MAX_ATTEMPTS`            | `3`     | `.env`  | 작업자가 사라진 작업을 처음 실행까지 합해 몇 번까지 실행할지. `0`이면 제한 없이 다시 시도한다           |

## 스캔, 준비 공간, 캐시

| 변수                                   | 기본값        | 넣는 곳 | 뜻                                                                                                                                                                         |
| -------------------------------------- | ------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_SCAN_MAX_DEPTH`             | `6`           | `.env`  | 「새로 확인」이 `raw/`와 `derived/` 아래로 내려가는 최대 단계. 데이터셋 안의 `meta/`까지 세므로 6이면 5단계까지의 데이터셋 폴더를 찾는다. 1–20(1이면 아무것도 찾지 못한다) |
| `DATASETUI_STAGING_MIN_FREE_GIB`       | `2`           | 추가    | 준비 공간을 쓰는 작업이 디스크에 남겨 두는 여유(GiB)                                                                                                                       |
| `DATASETUI_RELATIVE_MAX_SCRATCH_BYTES` | `17179869184` | 추가    | Relative Action의 정확한 통계가 쓸 수 있는 임시 공간(바이트, 16 GiB). API와 작업자에 같은 값을 준다                                                                        |
| `DATASETUI_CURATION_DATA_FILE_MB`      | `100`         | 추가    | DatasetUI가 직접 쓰는 v3.0 데이터 parquet 파일 하나의 목표 크기(MiB). `0`이면 에피소드마다 파일 하나                                                                       |
| `DATASETUI_HASH_PROCESSES`             | `6`           | 추가    | 영역 분할 내보내기가 미리보기 파일을 확인할 때 동시에 쓰는 프로세스 수                                                                                                     |
| `DATASETUI_STATS_DECODE_WORKERS`       | 자동          | 추가    | 영상 통계를 낼 때 동시에 디코드하는 파일 수. 정하지 않으면 작업이 쓸 수 있는 CPU의 두 배이고 최대 8                                                                        |
| `DATASETUI_DATASET_VIDEO_RANGE_BYTES`  | `1048576`     | `.env`  | 브라우저의 영상 요청 하나에 답하는 최대 크기(바이트). 여러 카메라를 재생할 때 다른 요청이 밀리지 않게 한다. `0`이면 나누지 않는다                                          |

## Hugging Face

| 변수                              | 기본값          | 넣는 곳 | 뜻                                                                                         |
| --------------------------------- | --------------- | ------- | ------------------------------------------------------------------------------------------ |
| `HF_READ_TOKEN`                   | 없음            | `.env`  | 비공개 데이터셋의 목록과 가져오기. API와 입출력 작업자가 쓴다                              |
| `HF_WRITE_TOKEN`                  | 없음            | `.env`  | 업로드와 저장소 삭제. 입출력 작업자에만 전달된다                                           |
| `DATASETUI_HF_IMPORT_MAX_BYTES`   | `2000000000000` | `.env`  | 가져올 수 있는 데이터셋의 최대 크기(바이트, 2 TB)                                          |
| `DATASETUI_HF_LIST_CACHE_SECONDS` | `60`            | 추가    | 한 번 받은 조직의 데이터셋 목록을 그대로 쓰는 시간(초). `0`이면 매번 Hugging Face에 묻는다 |

대상 조직은 환경 변수가 아니라 `backend/datasetui/huggingface.py`의 `HF_NAMESPACE`가 정한다.

## 학습 PC로 보내기

| 변수                               | 기본값                              | 넣는 곳 | 뜻                                                                                |
| ---------------------------------- | ----------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `DATASETUI_CREDENTIAL_TTL_SECONDS` | `86400`                             | `.env`  | 일회용 비밀번호를 메모리에 두는 최대 시간(초). 1–86400                            |
| `DATASETUI_CREDENTIAL_REDIS_URL`   | `redis://credential-store:6379/0`   | 고정    | 비밀번호를 두는 Redis. 디스크에 저장하지 않는 별도 컨테이너다                     |
| `DATASETUI_SSH_PRIVATE_KEY`        | `/data/ssh-private/id_ed25519`      | 고정    | SSH 개인 키의 컨테이너 안 경로. 호스트에서는 `DATASETUI_DATA_ROOT/ssh-private/`다 |
| `DATASETUI_SSH_KNOWN_HOSTS`        | `/data/ssh-known-hosts/known_hosts` | 고정    | 학습 PC의 호스트 키 목록. 호스트에서는 `DATASETUI_DATA_ROOT/ssh-known-hosts/`다   |

## 영역 분할과 GPU

`COMPOSE_PROFILES=segmentation`을 `.env`에 적으면 `worker-gpu`와 `gpu-monitor`가 함께 실행된다.

| 변수                                          | 기본값                       | 넣는 곳 | 뜻                                                                                                                                                      |
| --------------------------------------------- | ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_GPU_DEVICE`                        | `nvidia.com/gpu=0`           | `.env`  | 쓸 GPU의 CDI 이름. `nvidia-ctk cdi list`에 나오는 이름이다                                                                                              |
| `DATASETUI_SAM3_SHA256`                       | 없음                         | `.env`  | `sam3.1.pt`의 SHA-256(64자리). 없거나 파일과 다르면 SAM을 쓰지 않는다                                                                                   |
| `DATASETUI_KEEP_MODEL_BASE`                   | 없음                         | `.env`  | YOLO 학습을 시작할 `-seg` 가중치의 컨테이너 안 경로. 예: `/data/models/yolo-seg.pt`                                                                     |
| `DATASETUI_KEEP_MODEL_BASE_SHA256`            | 없음                         | `.env`  | 위 파일의 SHA-256. 적었을 때만 비교한다                                                                                                                 |
| `DATASETUI_SEGMENTATION_MAX_FRAMES`           | `3600`                       | `.env`  | 계산할 수 있는 영상 하나의 최대 길이(프레임). 30 FPS이면 2분이다                                                                                        |
| `DATASETUI_SEGMENTATION_TRACK_CACHE_ENTRIES`  | `2000`                       | 추가    | 보관하는 객체별 SAM 추적 결과의 수. 넘으면 오래 쓰지 않은 것부터 지운다                                                                                 |
| `DATASETUI_SEGMENTATION_TRACK_CACHE_WARN_GIB` | `100`                        | 추가    | 추적 캐시가 이 크기(GiB)를 넘으면 GPU 작업자의 로그에 경고한다. 지우지는 않는다. `0`이면 경고하지 않는다                                                |
| `DATASETUI_SEGMENTATION_MIN_FREE_GIB`         | `50`                         | 추가    | 캐시나 미리보기 폴더가 있는 디스크의 여유(GiB)가 이보다 적으면 로그에 경고한다. `0`이면 경고하지 않는다                                                 |
| `DATASETUI_SEGMENTATION_FRAME_CACHE_SECONDS`  | `86400`                      | 추가    | 편집기의 프레임 그림을 브라우저가 보관하는 시간(초). `0`이면 보관하지 않는다                                                                            |
| `DATASETUI_ROBOT_DETECT_KEEP_PROCESS`         | `0`                          | 추가    | `1`이면 로봇 몸체를 찾는 프로세스를 다음 작업에도 쓴다. 묶음 작업이 빨라지지만 그 모델(약 2 GB)이 GPU 메모리에 계속 남는다. 여유 메모리를 확인하고 켠다 |
| `DATASETUI_ROBOT_ASSETS_ROOT`                 | 패키지의 `robot_body/assets` | 추가    | 로봇 URDF와 메시 폴더의 컨테이너 안 경로                                                                                                                |

## CPU 작업 동시 실행

`compose.server.yaml`이 쓰는 값이다. 바꾸려면 [override 파일](#값을-바꾸는-방법)에 적는다. `DATASETUI_PARALLEL_MAX_JOBS`는 화면에도 표시되므로 `api`와 `worker-cpu`에 같은 값을 준다. 작업 하나의 CPU와 메모리 몫이 서버에 비해 크면 첫 작업도 시작되지 않는다. 작은 서버에서 낮추는 방법은 [설치 문서](installation.md#10-코어가-많은-서버)에 있다.

| 변수                                 | 코드 기본값 | `compose.server.yaml` | 뜻                                                                                                 |
| ------------------------------------ | ----------- | --------------------- | -------------------------------------------------------------------------------------------------- |
| `DATASETUI_ADAPTIVE_ENABLED`         | `0`         | `1`(`api`)            | API가 동시 실행 상태를 화면에 보여 준다. `worker-cpu`가 `datasetui.adaptive_pool`을 실행할 때 켠다 |
| `DATASETUI_PARALLEL_MAX_JOBS`        | `3`         | `4`                   | 동시에 실행하는 CPU 작업의 최대 수. 1–8                                                            |
| `DATASETUI_PARALLEL_JOB_CPUS`        | `4`         | `4`                   | 작업 하나에 잡아 두는 CPU 수. 1–32                                                                 |
| `DATASETUI_PARALLEL_JOB_MEMORY_GIB`  | `8`         | `8`                   | 작업 하나에 잡아 두는 메모리(GiB). 1–64                                                            |
| `DATASETUI_RESOURCE_RESERVE_PERCENT` | `30`        | `30`                  | 작업을 더 시작한 뒤에도 호스트에 남아 있어야 하는 CPU와 메모리의 비율(%). 30–90                    |
| `DATASETUI_ADAPTIVE_FAST_IDLE_START` | `1`         | —                     | 실행 중인 CPU 작업이 없으면 자원이 안정될 때까지 기다리지 않고 바로 시작한다                       |

## 웹 화면

| 변수                        | 기본값                                                       | 넣는 곳               | 뜻                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_API_ORIGIN`      | 없음                                                         | 개발할 때 셸          | `bun dev`나 `bun run build`가 `/api/v1/*`을 넘길 백엔드 주소. 예: `http://127.0.0.1:7861`. Compose에서는 Caddy가 이 일을 하므로 쓰지 않는다  |
| `OAUTH_CLIENT_ID`           | 없음                                                         | 추가(`web`)           | Hugging Face OAuth 앱의 ID. 있으면 「HF 데이터셋 보기」에 로그인 버튼이 나온다. 비공개 데이터셋을 가져오지 않고 바로 열 때 필요하다          |
| `OAUTH_SCOPES`              | `openid profile`                                             | 추가(`web`)           | 로그인할 때 요청하는 권한. 비공개 데이터셋을 읽으려면 `read-repos`가 필요하다                                                                |
| `EPISODES`                  | 없음                                                         | 추가(`web`)           | 에피소드 번호 없이 연 데이터셋에서 처음 보여 줄 에피소드. 공백으로 구분해 여러 개를 적으면 첫 번호를 쓴다                                    |
| `NEXT_PUBLIC_URDF_BASE_URL` | `https://huggingface.co/buckets/lerobot/robot-urdfs/resolve` | 웹을 빌드할 때의 환경 | 「3D 재생」이 SO-100·SO-101, OpenArm, G1의 URDF를 읽는 주소. `Dockerfile`이 빌드에 전달하지 않으므로 이미지에서 바꾸려면 `ARG`를 더해야 한다 |

`src/`에 있는 `DATASET_URL`, `MAX_EPISODE_POINTS`, `MAX_FRAMES_OVERVIEW_EPISODES`, `MAX_CROSS_EPISODE_SAMPLE`, `MAX_CROSS_EPISODE_FRAMES_PER_EPISODE`, `MAX_DATASET_INFO_CACHE_ENTRIES`는 환경 변수로 바꿀 수 없다. 데이터셋은 브라우저가 직접 읽고, 브라우저에는 `NEXT_PUBLIC_`으로 시작하는 변수만 전달되므로 항상 코드의 기본값을 쓴다.

## 내부 스위치

동작을 비교하거나 문제를 좁힐 때 쓰는 값이다. 평소에는 바꾸지 않는다. 따로 적지 않은 것은 모두 기본값이 켜짐(`1`)이고 넣는 곳은 「추가」다.

### 스캔과 등록

| 변수                                   | 켜져 있을 때                                                                                   | 끄면                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `DATASETUI_SCAN_REUSE_UNCHANGED_TREES` | 폴더가 바뀌지 않은 데이터셋은 지난 스캔의 파일 수와 크기를 재사용한다                          | 스캔할 때마다 모든 파일을 훑는다                                       |
| `DATASETUI_SCAN_PRUNE_DATASET_FOLDERS` | 데이터셋을 찾으면 그 안의 `meta`, `data`, `videos`, `images`에서는 다른 데이터셋을 찾지 않는다 | `meta`만 건너뛴다. 읽을 수 없는 폴더 하나로 스캔 전체가 실패할 수 있다 |
| `DATASETUI_SCAN_V30_EPISODE_FILES`     | v3.0의 `meta/episodes`와 실제 파일을 비교해 빠진 파일을 알린다                                 | 데이터 파일 하나와 카메라마다 영상 하나가 있는지만 본다                |
| `DATASETUI_SCAN_FILE_ENDS`             | MP4와 parquet의 끝을 읽어 잘린 파일이 있으면 「파일 확인 필요」로 표시한다                     | 파일 내용을 보지 않는다                                                |
| `DATASETUI_OUTPUT_SINGLE_REGISTRATION` | 작업이 만든 데이터셋 하나만 목록에 등록한다                                                    | 작업이 끝날 때마다 `derived/` 전체를 스캔한다                          |
| `DATASETUI_TRASH_IDENTITY_PREFILTER`   | 휴지통으로 옮길 때 기록된 폴더 정보로 겹치지 않는 데이터셋을 먼저 거른다                       | 같은 영역의 모든 데이터셋 폴더를 열어 비교한다                         |

`DATASETUI_TRASH_PURGE_LEASE_CHECK_SECONDS`(기본 `1`)는 휴지통을 비우는 작업자가 그 작업을 아직 맡고 있는지(lease) 확인하는 간격(초)이다. `0`이면 파일마다 확인한다. 지우기 시작한 뒤에는 취소할 수 없다.

### 파일 확인과 전달

| 변수                                  | 켜져 있을 때                                                                               | 끄면                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------- |
| `DATASETUI_STAGING_SPACE_CHECK`       | 준비 공간을 쓰는 작업이 시작할 때 필요한 크기를 예약하고, 모자라면 바로 실패한다           | 확인하지 않는다                       |
| `DATASETUI_FILE_DIGEST_CACHE`         | 확인한 파일의 SHA-256을 `cache/integrity/`에 저장해, 바뀌지 않은 파일을 다시 읽지 않는다   | 작업마다 모든 파일을 다시 읽는다      |
| `DATASETUI_PRIVATE_SOURCE_STAT_CHECK` | 원본을 복사한 뒤 파일의 크기, 시각, inode로 바뀌지 않았는지 확인한다                       | 원본 전체의 해시를 다시 계산한다      |
| `DATASETUI_PUBLISH_HASH_WHILE_COPY`   | 결과를 NAS로 복사하면서 해시를 계산한다                                                    | 복사하기 전에 한 번 더 읽어 계산한다  |
| `DATASETUI_RECORD_JOB_EXPORT_GATES`   | 영역 분할 내보내기와 v2.1 변환이 통과한 검사를 검증 기록으로 남겨 전달할 때 재사용한다     | 전달할 때 처음부터 검사한다           |
| `DATASETUI_PC_COPY_DIRECT`            | 학습 PC로 NAS의 파일을 바로 보내면서 해시를 확인한다                                       | 준비 공간에 복사하고 확인한 뒤 보낸다 |
| `DATASETUI_PC_COPY_RECHECK_REUSE`     | `DATASETUI_PC_COPY_DIRECT=0`일 때, 보낸 뒤의 확인에서 바뀌지 않은 파일의 해시를 재사용한다 | 복사본 전체를 다시 읽는다             |
| `DATASETUI_HF_IMPORT_RESUME`          | 실패한 다운로드를 남겨 두었다가 같은 revision을 이어받는다                                 | 매번 새로 받는다                      |
| `DATASETUI_HF_IMPORT_PARQUET_CHECK`   | 받은 parquet 파일의 끝을 읽어 잘린 파일이 있으면 가져오기를 실패시킨다                     | 확인하지 않는다                       |
| `DATASETUI_DATASET_FILE_ETAG`         | 바뀌지 않은 데이터셋 파일은 브라우저가 받아 둔 것을 쓴다                                   | 매번 새로 보낸다                      |
| `DATASETUI_FRAME_THUMBNAILS`          | 「프레임 개요」의 그림을 서버가 작은 JPEG로 만든다                                         | 브라우저가 영상을 하나씩 연다         |

### 선별·가공, 합치기, 통계

| 변수                                     | 켜져 있을 때                                                   | 끄면                                           |
| ---------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| `DATASETUI_MERGE_APPLY_TASK_OVERRIDES`   | 합치기가 요청한 사용자의 Task 수정을 결과에 넣는다             | 원본의 Task를 그대로 쓰고 화면에 그렇게 알린다 |
| `DATASETUI_MERGE_VECTORIZED_VALUE_CHECK` | 합칠 데이터의 값을 묶음 단위로 검사한다                        | 한 행씩 검사한다                               |
| `DATASETUI_OFFICIAL_SUBSET_SHARED_COPY`  | Train과 Eval을 원본 복사본 하나에서 만든다                     | 출력마다 원본을 복사한다                       |
| `DATASETUI_CURATION_VIDEO_SEEK`          | 영상을 다시 인코딩할 때 자를 구간 앞의 키프레임부터 디코드한다 | 처음부터 디코드한다                            |
| `DATASETUI_SOURCE_ROW_GROUP_READS`       | 에피소드 하나를 읽을 때 parquet에서 필요한 row group만 읽는다  | 파일 전체를 읽는다                             |
| `DATASETUI_STATS_SEEK_SAMPLES`           | 영상 통계에 쓸 프레임 앞의 키프레임부터 디코드한다             | 모든 프레임을 디코드한다                       |
| `DATASETUI_STATS_VECTORIZED`             | 숫자 통계를 묶음 단위로 계산한다                               | 한 행씩 변환한다                               |
| `DATASETUI_STATS_ONE_NUMERIC_PASS`       | 전체 통계와 에피소드별 통계를 한 번 읽어 함께 낸다             | 두 번 읽는다                                   |

### 영역 분할

| 변수                                             | 켜져 있을 때                                                                               | 끄면                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `DATASETUI_SEGMENTATION_START_FROM_SAMPLE`       | 한 프레임에서 고른 객체를 에피소드에 적용할 때 샘플의 마스크에서 시작한다. `.env`에 적는다 | 에피소드에서 그 객체를 다시 찾는다                       |
| `DATASETUI_SAM3_CONFIRM_CHOSEN`                  | 고른 후보의 마스크를 처음 프레임부터 보여 준다. `.env`에 적는다                            | SAM이 세 프레임 연속으로 찾은 뒤에 보여 준다             |
| `DATASETUI_SEGMENTATION_SAMPLE_CACHE`            | 한 프레임 샘플의 객체별 마스크를 보관한다                                                  | 샘플마다 SAM을 실행한다                                  |
| `DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY`   | 추적 결과를 영상 파일 기준으로 보관해, 데이터셋의 다른 파일이 바뀌어도 재사용한다          | 데이터셋 전체가 같을 때만 재사용한다                     |
| `DATASETUI_SEGMENTATION_CLIP_SEEK`               | 미리보기 영상을 에피소드 앞의 키프레임부터 디코드한다                                      | 처음부터 디코드한다                                      |
| `DATASETUI_SEGMENTATION_CLIP_REUSE`              | 같은 구간의 이전 미리보기에서 원본 영상을 복사한다                                         | 매번 다시 인코딩한다                                     |
| `DATASETUI_SEGMENTATION_FAST_POSTPROCESS`        | SAM 다음의 마스크 처리를 여러 스레드로 한다                                                | 한 프레임씩 처리한다                                     |
| `DATASETUI_SEGMENTATION_ARTIFACT_ETAG`           | 바뀌지 않은 미리보기 파일은 브라우저가 받아 둔 것을 쓴다                                   | 매번 새로 보낸다                                         |
| `DATASETUI_SEGMENTATION_KEEP_MATCHING_APPROVALS` | 객체를 저장할 때 같은 객체로 만든 미리보기의 승인은 남긴다                                 | 그 에피소드와 카메라의 승인을 모두 취소한다              |
| `DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS`     | 원본의 파일별 해시를 기록해, 원본이 바뀌면 어느 파일인지 보여 준다                         | 바뀌었다는 사실만 보여 준다                              |
| `DATASETUI_SEGMENTATION_REBIND_SAME_VIDEO`       | `meta/info.json`만 바뀌고 영상이 같으면 저장한 객체를 이어서 쓸 수 있다                    | 객체를 비우고 다시 만들어야 한다                         |
| `DATASETUI_SEGMENTATION_EXPORT_FAST_COPY`        | 내보낼 때 복사하면서 해시를 확인하고, 처리한 에피소드만 내보낼 때는 필요한 파일만 복사한다 | 전체를 복사하고 다시 읽어 확인한다                       |
| `DATASETUI_SEGMENTATION_EXPORT_DIRECT_DECODE`    | 처리한 에피소드만 내보낼 때 원본 영상을 복사하지 않고 바로 디코드한다                      | 원본 영상을 먼저 복사한다                                |
| `DATASETUI_SEGMENTATION_EXPORT_SEEK`             | 내보낼 영상을 구간 앞의 키프레임부터 디코드한다                                            | 처음부터 디코드한다                                      |
| `DATASETUI_ROBOT_BODY_WRIST_FINE_LUT`            | 새로 만드는 캘리브레이션이 손목 카메라의 그리퍼 모양을 벌림 정도마다 촘촘하게 저장한다     | 성긴 표를 만든다. 이미 만든 캘리브레이션은 바뀌지 않는다 |
| `DATASETUI_ROBOT_DETECT_PROCESS`                 | 로봇 몸체 탐지를 별도 프로세스에서 한다                                                    | GPU 작업자 안에서 한다                                   |

영역 분할에는 기본값이 켜짐(`1`)이 아닌 변수가 셋 더 있다.

| 변수                                   | 기본값                                          | 뜻                                                                                                            |
| -------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_SAM3_CAP_FIRST_GROUNDING`   | `0`                                             | `1`이면 후보를 고르지 않은 객체를 처음 찾을 때부터 아래의 개수 제한을 적용한다. 기본은 처음에 16개까지 받는다 |
| `DATASETUI_SAM3_UNCAPPED_OBJECT_LIMIT` | `6`                                             | 후보를 고르지 않은 객체 하나가 동시에 추적하는 조각의 최대 수                                                 |
| `DATASETUI_ROBOT_DETECTOR`             | `datasetui.robot_body.detect:Sam3ImageDetector` | 로봇 몸체를 찾는 Python 클래스. 시험에서 다른 구현으로 바꿀 때 쓴다                                           |

## 고정된 값

`compose.yaml`이나 Dockerfile이 정한다. Compose 없이 백엔드를 직접 실행할 때만 정하면 된다([개발 문서](development.md#백엔드-실행)).

| 변수                                                   | 값                                                                                            | 뜻                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `REDIS_URL`                                            | `redis://redis:6379/0`                                                                        | 작업 대기열                                                                                |
| `DATASETUI_DB_PATH`                                    | `/data/registry/datasetui.sqlite3`                                                            | 레지스트리                                                                                 |
| `DATASETUI_CACHE_ROOT`                                 | `/data/cache`                                                                                 | 캐시                                                                                       |
| `DATASETUI_STAGING_ROOT`                               | `/data/staging`                                                                               | 준비 공간                                                                                  |
| `DATASETUI_JOBS_ROOT`                                  | `/data/jobs`                                                                                  | 미리보기, 학습한 모델, 캘리브레이션, 상태 파일                                             |
| `DATASETUI_SAM3_CHECKPOINT`                            | `/data/models/sam3.1.pt`                                                                      | SAM 3.1 가중치                                                                             |
| `DATASETUI_HF_UPLOAD_CONFIGURED`                       | `HF_WRITE_TOKEN`이 있으면 `true`                                                              | 토큰을 받지 않는 API가 업로드 가능 여부를 안다                                             |
| `DATASETUI_RELATIVE_SCRATCH_DIR`                       | `/data/staging`(`worker-cpu`)                                                                 | Relative Action 통계의 임시 폴더                                                           |
| `DATASETUI_PROCESSOR_ENGINE`                           | `lerobot-v3`(`worker-cpu` 이미지)                                                             | v3.0 데이터셋을 LeRobot의 공식 함수로 처리한다. 없으면 `legacy`로, DatasetUI의 코드만 쓴다 |
| `DATASETUI_SAM3_REUSE_PREDICTOR`                       | `1`(`worker-gpu`)                                                                             | 읽은 SAM 모델을 다음 작업에도 쓴다                                                         |
| `DATASETUI_SAM3_COMMIT`                                | GPU 이미지에 설치한 SAM 3 커밋                                                                | 코드가 기대하는 커밋과 다르면 SAM을 쓰지 않는다                                            |
| `DATASETUI_ADMITTED_CPUS`                              | CPU 작업 관리자가 정한다                                                                      | 동시 실행 작업 하나가 쓸 CPU 번호                                                          |
| `HF_HOME`, `XDG_CACHE_HOME`, `TORCHINDUCTOR_CACHE_DIR` | `/data/cache` 아래(`worker-gpu`의 `TORCHINDUCTOR_CACHE_DIR`만 `/tmp/datasetui-torchinductor`) | 라이브러리의 캐시 위치                                                                     |
| `HF_HUB_DISABLE_IMPLICIT_TOKEN`                        | `1`                                                                                           | Hugging Face 라이브러리가 저장된 토큰을 스스로 쓰지 않게 한다                              |
