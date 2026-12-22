# DatasetUI

DatasetUI는 LeRobot 형식으로 녹화한 로봇 데이터를 학습용 데이터셋으로 다듬는 웹 도구다. 에피소드를 영상과 그래프로 확인하고, 쓸 에피소드를 고르고, 필요한 물체만 남기고, 검사한 뒤 NAS, Hugging Face, 학습 PC로 보내는 일을 브라우저에서 한다.

텔레옵으로 데이터를 모으고 VLA 정책을 학습하는 팀을 위한 도구다. 서버 한 대에 설치하면 여러 사람이 브라우저로 함께 쓴다.

![에피소드 보기: 카메라 영상 세 개와 state·action 그래프](docs/images/episode-view.png)

- LeRobot v2.0, v2.1, v3.0 데이터셋을 읽는다.
- 원본 데이터셋의 내용은 고치지 않는다. 선별, 합치기, 영역 분할, 변환의 결과는 항상 새 데이터셋이다.
- 오래 걸리는 일은 서버의 작업 대기열에서 실행한다. 브라우저를 닫아도 계속된다.
- 화면 언어는 한국어다.

## 할 수 있는 일

왼쪽 메뉴의 위쪽은 고른 데이터셋 하나에 대한 작업이고, 아래쪽 「공용」은 모든 데이터셋에 대한 작업이다.

| 메뉴            | 하는 일                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 「개요」      | 에피소드 수, 프레임 수, FPS, 용량, 최근 작업을 본다. 「에피소드 보기」에서 영상과 state·action 그래프를 같은 시각으로 재생하고, 검토 표시(Flag)와 언어 주석을 남긴다.                     |
| 2 「선별·가공」 | 남길 에피소드를 고르고, 앞뒤 정지 구간을 자르고(Trim), Train/Eval로 나누고, Relative Action 통계를 만든다. 설정은 Recipe로 저장해 재사용한다.                                             |
| 3 「영역 분할」 | 남길 객체를 텍스트, 점, 상자로 지정해 SAM 3.1로 마스크를 만들고 나머지를 가린다. RB-Y1의 몸체는 관절값으로 찾는다. 승인한 영상 몇 개로 YOLO 모델을 학습해 전체 에피소드에 적용할 수 있다. |
| 4 「검증」      | 빠른 검사, 전체 검사, 내보내기 검사를 실행하고 기록을 본다. v3.0 데이터셋을 v2.1로 변환한다.                                                                                              |
| 5 「전달」      | 데이터셋을 검사한 뒤 NAS의 `exports`, Hugging Face, 학습 PC로 보낸다.                                                                                                                     |
| 「라이브러리」  | NAS에 있는 데이터셋의 목록이다. 새 폴더를 등록하고, Hugging Face에서 가져오고, 휴지통으로 옮기거나 복구한다.                                                                              |
| 「합치기」      | 여러 데이터셋을 정한 순서로 이어 새 데이터셋 하나를 만든다.                                                                                                                               |
| 「작업 기록」   | 대기, 실행, 완료, 실패한 작업과 진행률을 본다.                                                                                                                                            |
| 「사용자」      | 작업 기록에 표시할 이름을 관리한다. 로그인 계정이 아니며 비밀번호가 없다.                                                                                                                 |

메뉴 아래쪽의 「HF 데이터셋 보기」는 NAS로 가져오지 않은 Hugging Face 데이터셋을 바로 연다.

영역 분할에서 SAM, 로봇 몸체, YOLO를 쓰려면 NVIDIA GPU가 필요하다. 나머지 기능은 GPU 없이 동작한다.

## PC 한 대에서 시작하기

Docker Engine과 Docker Compose가 설치된 Linux PC가 필요하다. 80번과 443번 포트를 쓴다.

```bash
git clone https://github.com/kaiseong/DataEditUI.git DatasetUI
cd DatasetUI
printf 'DATASETUI_UID=%s\nDATASETUI_GID=%s\n' "$(id -u)" "$(id -g)" > .env
bash scripts/prepare-host.sh
docker compose up -d --build
docker compose ps
```

모든 데이터는 저장소 안의 `.runtime/`에 둔다. `printf` 줄은 API, 작업자, Redis 컨테이너가 지금 계정의 UID와 GID로 실행되게 하는 `.env`를 만든다.

기본 구성은 두 포트를 이 PC의 모든 네트워크에 연다. 이 PC에서만 열리게 하려면 시작하기 전에 저장소에 `compose.override.yaml`을 만든다(Docker Compose 2.24.4 이상).

```yaml
services:
  caddy:
    ports: !override
      - "127.0.0.1:80:80"
      - "127.0.0.1:443:443"
```

첫 빌드는 PyTorch와 LeRobot을 내려받으므로 시간이 걸린다. `docker compose ps`에서 `api`와 `web`이 `healthy`가 되면 다음 순서로 연다.

1. 데이터셋 폴더를 `.runtime/nas/raw/` 아래에 복사한다. `meta/info.json`이 있는 폴더가 데이터셋 하나다. 심볼릭 링크가 든 데이터셋은 열 수 없으므로 `-L`로 실제 파일을 복사한다.

   ```bash
   cp -rL <데이터셋 폴더> .runtime/nas/raw/
   ```

2. 브라우저에서 `https://localhost`를 연다. 서버가 직접 만든 인증서를 쓰므로 경고가 나온다. 자기 PC에서 시험할 때는 경고를 넘기고 계속한다. 경고를 없애는 방법은 [설치 문서의 인증서 절](docs/installation.md#6-사용자-pc에-인증서-설치)에 있다.
3. 「누가 작업하나요?」 창에 이름을 입력하고 「추가」를 누른다. 「라이브러리」에서 「새로 확인」을 누른다.
4. 목록에 나타난 데이터셋을 연다.

GPU 작업자를 켜지 않은 설치에서는 메뉴 아래쪽의 서버 상태가 「작업자 없음」으로 보인다. 마우스를 올렸을 때 GPU 작업만 적혀 있으면 정상이다.

그만둘 때는 `docker compose down`을 실행한다. `.runtime/`의 데이터는 남는다.

여러 사람이 쓰는 서버, NAS, GPU는 [docs/installation.md](docs/installation.md)를 따른다.

> 로그인 기능이 없다. 서버 주소를 열 수 있는 사람은 누구나 데이터셋을 보고, 옮기고, 지울 수 있다. 믿을 수 있는 내부망에서만 쓰고 인터넷에 공개하지 않는다.

## Hugging Face 조직

가져오기, 업로드, 저장소 삭제는 조직 하나만 대상으로 한다. 업로드한 데이터셋은 `backend/datasetui/huggingface.py`의 `HF_NAMESPACE`에 적힌 조직(`rainbowrobotics`) 아래에 새 저장소로 만들어진다. 환경 변수로는 바꿀 수 없다.

같은 이름이 화면 문구와 가져온 데이터셋의 경로(`raw/hf/rainbowrobotics/`)를 다루는 코드에도 적혀 있다. 다른 조직에서 쓰려면 `git grep rainbowrobotics`로 찾아 함께 바꾼다.

## 폴더

| 폴더                  | 내용                                                                 |
| --------------------- | -------------------------------------------------------------------- |
| `src/app/(workbench)` | 작업 화면(메뉴 하나에 페이지 하나)                                   |
| `src/app/[org]`       | 에피소드 보기                                                        |
| `src/components`      | 화면 부품. `workbench/`는 작업 화면, 나머지는 에피소드 보기에서 쓴다 |
| `src/lib`             | 화면이 쓰는 함수와 API 호출                                          |
| `backend/datasetui`   | API와 작업자가 함께 쓰는 Python 패키지                               |
| `backend/tests`       | 백엔드 테스트                                                        |
| `deploy`              | Caddy 설정과 사용자 PC용 인증서 설치 파일                            |
| `scripts`             | 호스트 준비 스크립트와 브라우저 검사                                 |
| `docs`                | 문서                                                                 |

`compose.yaml`이 기본 구성이고, `compose.server.yaml`은 코어가 많은 서버에서 덧붙이는 구성이다.

## 문서

| 문서                                           | 읽을 때                                                              |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| [docs/user-guide.md](docs/user-guide.md)       | 화면을 처음 쓸 때                                                    |
| [docs/segmentation.md](docs/segmentation.md)   | 영역 분할을 쓰거나 결과를 이해하려 할 때                             |
| [docs/processing.md](docs/processing.md)       | 선별, 합치기, 변환, 통계, 전달이 파일을 어떻게 만드는지 알고 싶을 때 |
| [docs/installation.md](docs/installation.md)   | 서버에 설치하고, 업데이트하고, 백업할 때                             |
| [docs/configuration.md](docs/configuration.md) | 환경 변수를 바꿀 때                                                  |
| [docs/architecture.md](docs/architecture.md)   | 구성 요소와 코드 구조를 알고 싶을 때                                 |
| [docs/development.md](docs/development.md)     | 코드를 고칠 때                                                       |
| [docs/design-system.md](docs/design-system.md) | 화면을 고칠 때                                                       |
| [backend/README.md](backend/README.md)         | 백엔드의 이미지, 패키지, API 주소를 알고 싶을 때                     |

## 개발

[Bun](https://bun.sh)을 쓴다. 백엔드를 7861번 포트에 띄운 상태([백엔드 실행](docs/development.md#백엔드-실행))에서 실행한다.

```bash
bun install --frozen-lockfile
DATASETUI_API_ORIGIN=http://127.0.0.1:7861 bun dev -H 127.0.0.1   # http://localhost:3000
```

커밋하기 전에 다른 터미널에서 검사한다.

```bash
bun run validate   # 타입, lint, 서식, 테스트
```

코드 규칙과 검사 방법은 [docs/development.md](docs/development.md)에 있다.

## 라이선스와 출처

DatasetUI의 코드는 [Apache License 2.0](LICENSE)을 따른다.

- 에피소드 보기는 [@Mishig25](https://github.com/mishig25)가 만든 LeRobot Dataset Visualizer([huggingface/lerobot PR #1055](https://github.com/huggingface/lerobot/pull/1055))를 바탕으로 한다.
- 글꼴 Inter와 Noto Sans KR은 SIL Open Font License 1.1을 따른다. 라이선스 전문은 `src/app/fonts/`의 `LICENSE-Inter.txt`와 `LICENSE-NotoSansCJK.txt`에 있다.
- RB-Y1의 URDF와 메시(`backend/datasetui/robot_body/assets/`)는 [rby1-sdk](https://github.com/RainbowRobotics/rby1-sdk) v0.10.0에서 가져왔다(Apache License 2.0, Copyright 2024-2025 Rainbow Robotics). 고속 그리퍼 메시 두 개와 `camera_models.json` 두 개는 rby1-sdk에 없으며 사내 설계 자료로 만들었다. 이 파일들과 그 모양이 보이는 그림(`docs/images/episode-view.png`, `docs/images/view-3d.png`)은 회사 밖에 공개하지 않는다.
- `worker-cpu` 이미지를 빌드하면 [LeRobot](https://github.com/huggingface/lerobot)(Apache License 2.0)을 내려받아 설치한다.
- GPU 이미지를 빌드하면 SAM 3([SAM License](https://github.com/facebookresearch/sam3/blob/main/LICENSE))와 Ultralytics YOLO([AGPL-3.0](https://github.com/ultralytics/ultralytics/blob/main/LICENSE))를 내려받아 설치한다. 두 패키지와 모델 가중치에는 각자의 라이선스가 적용된다.
