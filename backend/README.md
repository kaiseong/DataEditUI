# DatasetUI 백엔드

Python 패키지 `datasetui` 하나를 API와 작업자가 함께 쓴다. API는 FastAPI 앱 `datasetui.main:app`이고, 작업자는 Redis의 RQ 대기열에서 작업을 꺼내 `datasetui.tasks.run_job`을 실행한다. 데이터셋 목록과 작업 기록은 SQLite 파일 하나에 저장한다.

구성 요소와 모듈의 역할은 [docs/architecture.md](../docs/architecture.md), 코드 규칙은 [docs/development.md](../docs/development.md)에 있다. 전체를 실행할 때는 [Docker Compose](../docs/installation.md)를 쓴다.

## 이미지와 패키지

작업마다 필요한 패키지가 달라 이미지를 나눈다. 모두 같은 `datasetui` 폴더를 담는다.

| Dockerfile                 | 서비스                      | Python | 추가로 설치하는 것                         |
| -------------------------- | --------------------------- | ------ | ------------------------------------------ |
| `Dockerfile`               | `api`, `worker-io`          | 3.12   | 없음                                       |
| `Dockerfile.processor`     | `worker-cpu`                | 3.12   | CPU용 PyTorch, LeRobot, TorchCodec         |
| `Dockerfile.converter-v21` | `worker-converter-v21`      | 3.10   | 없음                                       |
| `Dockerfile.segmentation`  | `worker-gpu`, `gpu-monitor` | 3.12   | CUDA용 PyTorch, SAM 3, Open3D, Ultralytics |

`requirements*.txt`는 허용하는 버전 범위이고, `constraints/*.txt`는 이미지에 설치하는 정확한 버전이다.

## 로컬 실행과 테스트

[docs/development.md](../docs/development.md#백엔드-실행)를 따른다.

## 주소

| 주소                    | 내용                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/health`           | 프로세스가 응답하는지만 알린다.                                                                                                         |
| `/api/v1/system/health` | SQLite와 Redis까지 확인한다. 둘 중 하나라도 응답하지 않으면 503이다. 대기열마다 작업자가 있는지(`queues[].served`)도 알린다.            |
| `/api/v1/*`             | 작업 화면의 API. 브라우저 요청은 `Origin`이 `DATASETUI_ALLOWED_ORIGINS`(없으면 `https://DATASETUI_HOST`)에 있어야 하며, 아니면 403이다. |
| `/docs`                 | FastAPI가 만드는 API 설명. 백엔드에 직접 접속할 때만 열린다. Caddy는 `/api/health`와 `/api/v1/*`만 백엔드로 보낸다.                     |
