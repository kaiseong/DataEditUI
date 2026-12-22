# 설치와 운영

서버에 DatasetUI를 설치하고, 업데이트하고, 백업하는 방법이다. PC 한 대에서 시험만 하려면 [README의 시작 방법](../README.md#pc-한-대에서-시작하기)으로 충분하다. 환경 변수의 전체 목록은 [configuration.md](configuration.md)에 있다.

순서대로 하면 된다. GPU, Hugging Face, 학습 PC 전달은 필요할 때 나중에 추가해도 된다.

- [1. 필요한 것](#1-필요한-것)
- [2. 저장 위치 정하기](#2-저장-위치-정하기)
- [3. 호스트 준비](#3-호스트-준비)
- [4. .env 작성](#4-env-작성)
- [5. 시작과 첫 확인](#5-시작과-첫-확인)
- [6. 사용자 PC에 인증서 설치](#6-사용자-pc에-인증서-설치)
- [7. GPU 작업자 추가](#7-gpu-작업자-추가)
- [8. Hugging Face 토큰](#8-hugging-face-토큰)
- [9. 학습 PC로 보내기](#9-학습-pc로-보내기)
- [10. 코어가 많은 서버](#10-코어가-많은-서버)
- [11. 업데이트](#11-업데이트)
- [12. 백업과 복구](#12-백업과-복구)
- [13. 로그](#13-로그)
- [14. 제거](#14-제거)
- [15. 자주 만나는 문제](#15-자주-만나는-문제)

## 1. 필요한 것

| 구분             | 필요한 것                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 공통             | x86-64 Linux, [Docker Engine](https://docs.docker.com/engine/install/), Docker Compose, Git. Docker 명령을 실행할 권한([docker 그룹에 추가](https://docs.docker.com/engine/install/linux-postinstall/)한 뒤 다시 로그인)                                                                                                                                                                                                                |
| 네트워크         | 80번과 443번 포트. 빌드할 때 Docker Hub, Debian 패키지 저장소(deb.debian.org), PyPI, PyTorch, GitHub, npm에 접속할 수 있어야 한다                                                                                                                                                                                                                                                                                                       |
| 저장 공간        | 레지스트리와 캐시를 둘 로컬 디스크(SSD 권장), 데이터셋을 둘 NAS. Docker 이미지는 약 5 GB이고 GPU 이미지는 따로다                                                                                                                                                                                                                                                                                                                        |
| GPU 작업자(선택) | CUDA 12.8용 PyTorch가 지원하는 NVIDIA GPU와 드라이버, [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), CDI를 켠 Docker Engine(28.3부터 기본), SAM 3.1 가중치. GPU 메모리는 영상이 길고 객체가 많을수록 더 든다. 1,632프레임 영상에서 잰 최고값은 약 20 GB이고, 같은 길이에서 대상 16개를 함께 추적하면 약 48 GB다([자세히](segmentation.md#51-gpu와-작업-순서)) |

선별, 합치기, 변환, 검증, 전달은 GPU 없이 동작한다. 영역 분할에서 SAM 추적, RB-Y1 로봇 몸체 마스크, YOLO 학습과 적용만 GPU 작업자가 필요하다.

DatasetUI에는 로그인이 없다. 서버 주소를 열 수 있는 사람은 누구나 데이터셋을 보고, 옮기고, 지울 수 있으므로 믿을 수 있는 내부망에만 둔다.

## 2. 저장 위치 정하기

저장 위치는 둘이다.

| 변수                  | 내용                                           | 둘 곳                                   |
| --------------------- | ---------------------------------------------- | --------------------------------------- |
| `DATASETUI_DATA_ROOT` | 레지스트리(SQLite), 작업 파일, 캐시, 준비 공간 | 로컬 디스크. 예: `/data/datasetui`      |
| `DATASETUI_NAS_ROOT`  | 데이터셋                                       | NAS. 예: `/mnt/datasetui-nas/DatasetUI` |

`DATASETUI_DATA_ROOT`를 네트워크 디스크에 두지 않는다. SQLite를 WAL 방식으로 쓰고 여러 컨테이너가 같은 파일을 함께 여는데, 이 방식은 네트워크 파일 시스템에서 동작하지 않는다.

준비 공간(`staging/`)에는 만드는 중인 데이터셋이 통째로 들어간다. 합치기, 선별·가공, 변환, Hugging Face 가져오기와 업로드는 시작할 때 필요한 크기를 계산하고, 공간이 모자라면 바로 실패한다. v3.0 데이터셋을 그대로 합치거나 에피소드만 고를 때는 원본의 사본도 함께 두므로 원본 크기의 두 배가 필요하다. 가장 큰 데이터셋(합쳐서 만들 데이터셋 포함)의 두 배보다 넉넉한 여유 공간을 둔다.

### `DATASETUI_DATA_ROOT`

| 폴더               | 내용                                                                            | 지워도 되는가                                                                          |
| ------------------ | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `registry/`        | 데이터셋 목록, 사용자, Recipe, Flag, 주석, 작업 기록, 승인(`datasetui.sqlite3`) | 아니다. 백업한다                                                                       |
| `jobs/`            | 영역 분할 미리보기와 마스크, 학습한 YOLO 모델, 로봇 카메라 캘리브레이션         | 아니다. 백업한다                                                                       |
| `caddy/`           | HTTPS 인증서와 내부 CA                                                          | 지우면 모든 사용자 PC에 인증서를 다시 설치한다                                         |
| `caddy-config/`    | Caddy가 저장하는 설정                                                           | 된다                                                                                   |
| `ssh-private/`     | 학습 PC로 보낼 때 쓰는 SSH 개인 키                                              | 키를 다시 만들 수 있으면 된다                                                          |
| `ssh-known-hosts/` | 학습 PC의 호스트 키                                                             | 다시 등록할 수 있으면 된다                                                             |
| `redis/`           | 작업 대기열                                                                     | 대기 중인 작업이 실행되지 않는다. 화면에는 계속 대기로 남으므로 취소하고 다시 요청한다 |
| `staging/`         | 만드는 중인 데이터셋, 이어받을 Hugging Face 다운로드                            | 실행 중인 작업이 없을 때 안의 내용을 지울 수 있다                                      |
| `cache/`           | 마스크 추적 결과, 파일 해시                                                     | 실행 중인 작업이 없을 때 안의 내용을 지울 수 있다. 다음 작업이 다시 계산한다           |
| `models/`          | `DATASETUI_MODEL_ROOT`를 여기로 정했을 때의 SAM, YOLO 가중치                    | 다시 내려받을 수 있으면 된다                                                           |

폴더 자체는 지우지 않는다. 지우면 Docker가 root 소유로 다시 만들어 작업자가 쓸 수 없다. 지웠으면 컨테이너를 시작하기 전에 `bash scripts/prepare-host.sh`를 실행한다.

### `DATASETUI_NAS_ROOT`

```text
DatasetUI/
├── raw/            녹화본과 Hugging Face에서 가져온 데이터셋
├── derived/        선별·가공, 합치기, 영역 분할, 변환의 결과
├── exports/        「전달」의 NAS로 내보내기 결과
├── manifests/      작업마다 남기는 출처와 파일 해시 기록
└── client-tools/   사용자 PC용 인증서 설치 파일
```

녹화한 데이터셋은 `raw/` 아래에 폴더째 복사한다. `meta/info.json`이 있는 폴더가 데이터셋 하나이고, 화면에는 그 폴더 이름이 보인다. `raw/2026/<이름>`처럼 하위 폴더로 나눠도 된다. 기본으로 `raw/` 아래 5단계까지의 데이터셋 폴더를 찾는다. `DATASETUI_SCAN_MAX_DEPTH`의 기본값 6은 그 안의 `meta/`까지 센 값이다.

- 복사가 끝난 뒤 「라이브러리」에서 「새로 확인」을 눌러야 목록에 나타난다. 폴더를 자동으로 감시하지 않는다.
- 심볼릭 링크가 들어 있는 데이터셋은 열 수 없다. 실제 파일로 복사한다(`cp -rL`).
- 복사하는 도중에 확인하면 끝이 잘린 파일이 있는 데이터셋은 「파일 확인 필요」로 표시된다. 복사가 끝난 뒤 다시 확인하면 풀린다.
- 휴지통으로 옮긴 데이터셋은 `raw/`나 `derived/` 안의 `.datasetui-trash/`에 있다. 직접 옮기거나 지우지 말고 화면에서 복구하거나 비운다.
- 작업이 끝나기 전에 작업자나 서버가 꺼지면 만들던 폴더가 `derived/`, `exports/`, `raw/hf/…/revisions/` 안에 `.incoming-`으로 시작하는 이름으로 남을 수 있다. 화면에 나오지 않고 저절로 지워지지 않는다. 실행 중인 작업이 없을 때 지운다. 학습 PC로 보내다가 작업자가 꺼지거나 연결이 끊기면 그 PC의 홈 폴더에 `.datasetui-incoming-`으로 시작하는 폴더가 남을 수 있다.

## 3. 호스트 준비

### 저장소 받기

```bash
git clone https://github.com/kaiseong/DataEditUI.git DatasetUI
cd DatasetUI
```

아래 명령은 모두 이 폴더에서 실행한다.

### NAS 마운트

NAS는 컨테이너가 아니라 호스트가 NFS나 CIFS로 마운트한다. DatasetUI는 NAS 계정을 저장하지 않는다.

마운트 도구를 먼저 설치한다. NFS는 `sudo apt install nfs-common`, CIFS는 `sudo apt install cifs-utils`다. CIFS 계정은 `/etc/datasetui-nas.cred`에 `username=<계정>`과 `password=<비밀번호>`를 한 줄씩 적고, `sudo chmod 600 /etc/datasetui-nas.cred`로 다른 사용자가 읽지 못하게 한다.

`/etc/fstab`의 예다. `uid`와 `gid`에는 아래 [서비스 사용자](#서비스-사용자)의 번호를 적는다.

```text
# NFS
nas.example.com:/share  /mnt/datasetui-nas  nfs   _netdev,x-systemd.before=docker.service  0  0
# CIFS(Samba): 파일의 소유자를 서비스 사용자로 정한다
//nas.example.com/share  /mnt/datasetui-nas  cifs  credentials=/etc/datasetui-nas.cred,uid=1000,gid=1000,_netdev,x-systemd.before=docker.service  0  0
```

```bash
sudo mkdir -p /mnt/datasetui-nas
sudo mount /mnt/datasetui-nas
findmnt /mnt/datasetui-nas
mkdir -p /mnt/datasetui-nas/DatasetUI
```

`x-systemd.before=docker.service`는 부팅할 때 NAS를 Docker보다 먼저 마운트하게 한다.

### 서비스 사용자

API와 작업자는 root가 아니라 `DATASETUI_UID`, `DATASETUI_GID`로 실행된다. 이 사용자가 두 저장 위치에 쓸 수 있어야 한다. 지금 계정을 그대로 쓰면 가장 간단하다. 번호는 `id -u`, `id -g`로 확인한다.

`/data`가 root 소유이면 데이터 폴더만 먼저 만들어 서비스 사용자에게 준다.

```bash
sudo install -d -o "$(id -u)" -g "$(id -g)" /data/datasetui
```

### Redis 메모리 설정

Redis는 `vm.overcommit_memory=1`을 권장한다. 이 값이 아니면 메모리가 부족할 때 대기열을 디스크에 저장하지 못할 수 있다.

```bash
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/99-datasetui.conf
sudo sysctl --system
```

## 4. .env 작성

```bash
cp .env.example .env
chmod 600 .env
```

`.env`에서 다음을 고친다. 나머지는 기본값으로 시작해도 된다.

| 변수                             | 적을 값                                                                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `DATASETUI_HOST`                 | 사용자가 브라우저에 입력할 IP나 도메인. `https://`와 포트는 적지 않는다. 인증서가 이 이름으로 만들어지므로 다른 주소로는 접속할 수 없다 |
| `DATASETUI_DATA_ROOT`            | 데이터 폴더의 절대 경로                                                                                                                 |
| `DATASETUI_NAS_ROOT`             | 마운트한 NAS 안의 DatasetUI 폴더                                                                                                        |
| `DATASETUI_UID`, `DATASETUI_GID` | 서비스 사용자의 번호                                                                                                                    |

`.env`는 Docker Compose와 `scripts/prepare-host.sh`가 함께 읽는다. 뒤의 스크립트는 셸 문법으로 읽으므로 공백이 든 값은 따옴표로 묶는다. 이 파일은 Git에 올라가지 않는다.

그다음 폴더를 만든다.

```bash
bash scripts/prepare-host.sh
```

이 스크립트는 데이터 폴더와 NAS 폴더의 하위 폴더를 만들고 데이터 폴더의 소유자를 서비스 사용자로 정한다. 여러 번 실행해도 된다.

- 이 스크립트는 모델 폴더(`DATASETUI_MODEL_ROOT`)를 만들지 않는다. 폴더가 없으면 Docker가 root 소유로 만들므로, 이 변수를 적었으면 `mkdir -p`로 직접 만든다.
- `DATASETUI_NAS_ROOT`를 적었으면 그 폴더가 NFS나 CIFS 위에 있는지 확인하고, 아니면 멈춘다. NAS가 마운트되지 않은 상태로 시작하면 데이터셋이 마운트 지점 아래의 로컬 디스크에 오류 없이 저장되기 때문이다.
- NAS 없이 로컬 디스크만 쓰려면 `.env`에서 `DATASETUI_NAS_ROOT` 줄을 지운다. 데이터셋은 저장소 안의 `.runtime/nas/`에 저장된다. 이 변수에 다른 로컬 폴더를 적으면 스크립트가 멈추므로, 큰 로컬 디스크를 쓰려면 저장소를 그 디스크에 받는다.
- NAS의 하위 폴더는 스크립트를 실행한 사용자의 소유가 된다. 서비스 사용자의 계정으로 실행한다. 다른 계정이나 `sudo`로 실행했으면 `raw`, `derived`, `exports`, `manifests`에 서비스 사용자가 쓸 수 있는지 확인한다.

## 5. 시작과 첫 확인

```bash
docker compose config -q        # 설정 오류가 있으면 여기서 나온다
docker compose up -d --build
docker compose ps
```

`caddy`, `web`, `api`, `redis`, `credential-store`, `worker-io`, `worker-cpu`, `worker-converter-v21`이 실행된다. `web`, `api`, `redis`, `credential-store`는 `healthy`로 표시되어야 한다.

상태 주소로 API, 레지스트리, Redis가 응답하는지 확인한다. 주소에는 `DATASETUI_HOST`에 적은 값을 쓴다. `-k`는 아직 인증서를 설치하지 않은 PC에서 확인을 건너뛰는 옵션이다.

```bash
curl -k https://<DATASETUI_HOST>/api/v1/system/health
```

- `"ok": true`이면 SQLite와 Redis가 응답한다. 아니면 HTTP 503이 온다.
- `queues`의 `served`는 그 대기열을 처리할 작업자가 있는지다. GPU 작업자를 켜지 않으면 `gpu`와 `gpu-interactive`가 `false`이고, 화면의 서버 상태도 「작업자 없음」이다. 다른 대기열이 모두 `true`이면 정상이다.

브라우저에서 `https://<DATASETUI_HOST>`를 열고, 처음 나오는 「누가 작업하나요?」 창에 이름을 적어 「추가」를 누른 뒤, 「라이브러리」에서 「새로 확인」을 누른다. `raw/`와 `derived/`에 있는 데이터셋이 목록에 나타난다.

서버를 재부팅하면 컨테이너는 자동으로 다시 시작한다. 재부팅한 뒤에는 `findmnt`로 NAS가 마운트되었는지 확인한다. 컨테이너가 NAS보다 먼저 시작했으면 마운트한 뒤 `docker compose restart`를 실행한다.

## 6. 사용자 PC에 인증서 설치

Caddy는 자체 CA로 HTTPS 인증서를 만든다. 사용자 PC가 이 CA를 모르면 브라우저가 경고를 보여 준다. 경고를 넘기는 것으로 끝내지 말고 루트 인증서를 설치한다. 서버 인증서의 유효 기간은 [12시간](https://caddyserver.com/docs/caddyfile/directives/tls)이고 Caddy가 만료 전에 새로 발급한다. 경고만 넘긴 브라우저는 인증서가 바뀌면 연결이 끊기고 다시 경고를 보여 준다. 루트 인증서를 설치한 PC는 새 인증서도 그대로 믿으므로 한 번만 설치하면 된다.

서버를 한 번 시작한 뒤, 서버에서 설치 파일을 NAS의 `client-tools/`에 꺼내 놓는다.

```bash
bash scripts/publish-client-tools.sh
```

`client-tools/`에는 루트 인증서 `datasetui-root-ca.crt`, Ubuntu용 설치 스크립트, 설명 파일이 생긴다. CA의 개인 키는 복사하지 않는다.

### Ubuntu

사용자 PC에서 `client-tools/`를 연 뒤 실행한다. 관리자 비밀번호를 묻는다.

```bash
bash install-datasetui-ca.sh
```

이 스크립트는 시스템 인증서 저장소에 설치한다. `curl` 같은 프로그램은 이것으로 충분하다. Linux용 Chrome과 Chromium은 [사용자별 NSS 저장소](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/cert_management.md)를 쓰므로, 브라우저를 완전히 닫았다 열어도 경고가 남으면 `chrome://settings/certificates`에서 `datasetui-root-ca.crt`를 신뢰할 인증 기관으로 가져온다. 명령으로 하려면 다음과 같다.

```bash
sudo apt install libnss3-tools
DB=$HOME/.pki/nssdb; [ -d "$DB" ] || DB=$HOME/.local/share/pki/nssdb
certutil -d "sql:$DB" -A -t "C,," -n DatasetUI -i datasetui-root-ca.crt
```

### 다른 운영체제와 Firefox

`datasetui-root-ca.crt`를 직접 가져온다.

| 환경    | 방법                                                                                     |
| ------- | ---------------------------------------------------------------------------------------- |
| Windows | 파일을 열어 「인증서 설치」를 누르고 저장소로 「신뢰할 수 있는 루트 인증 기관」을 고른다 |
| macOS   | 「키체인 접근」에 추가한 뒤 인증서의 신뢰 설정을 「항상 신뢰」로 바꾼다                  |
| Firefox | 설정의 「인증서 보기」에서 「인증 기관」 탭으로 가져오고 웹 사이트 식별을 허용한다       |

설치한 뒤 브라우저를 완전히 닫았다 연다.

## 7. GPU 작업자 추가

### 드라이버와 CDI

GPU는 Docker의 CDI(Container Device Interface)로 컨테이너에 연결한다. NVIDIA 드라이버와 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)을 설치한 뒤 CDI 명세를 만든다.

```bash
sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml
nvidia-ctk cdi list
docker run --rm --device nvidia.com/gpu=0 ubuntu nvidia-smi -L
```

- 마지막 명령이 GPU 이름을 출력하면 준비가 끝난 것이다.
- Container Toolkit 1.18부터는 `nvidia-cdi-refresh` 서비스가 `/var/run/cdi/nvidia.yaml`을 만들고 드라이버가 바뀌면 다시 만든다. `nvidia-ctk cdi list`에 장치가 이미 나오면 `generate`를 실행하지 않아도 된다.
- 직접 만든 명세는 드라이버를 바꿀 때마다 다시 만들고 `docker compose up -d --force-recreate worker-gpu gpu-monitor`로 컨테이너를 새로 만든다.
- Docker Engine 28.3부터 CDI가 기본으로 켜져 있다. 그보다 오래된 버전은 [dockerd 문서](https://docs.docker.com/reference/cli/dockerd/#configure-cdi-devices)를 따라 켠다.

자세한 내용은 [NVIDIA의 CDI 문서](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html)에 있다.

### SAM 3.1 가중치

[facebook/sam3.1](https://huggingface.co/facebook/sam3.1)에서 라이선스에 동의하고 접근 승인을 받은 뒤 `sam3.1_multiplex.pt`(약 3.5 GB)를 내려받아 `sam3.1.pt`라는 이름으로 둔다. 작업자는 가중치를 스스로 내려받지 않는다. `hf` 명령이 없으면 [Hugging Face CLI 안내](https://huggingface.co/docs/huggingface_hub/guides/cli)를 따라 먼저 설치한다.

```bash
mkdir -p /data/datasetui/models
hf auth login
hf download facebook/sam3.1 sam3.1_multiplex.pt --local-dir /data/datasetui/models
mv /data/datasetui/models/sam3.1_multiplex.pt /data/datasetui/models/sam3.1.pt
sha256sum /data/datasetui/models/sam3.1.pt
```

`sha256sum`이 출력한 64자리를 `.env`의 `DATASETUI_SAM3_SHA256`에 적는다. 저장소 revision `daa63191845a41281374e725f4c9e51c7a824460`의 파일이면 다음 값이다.

```text
0567debeec80ba4ac6369540c6c248025283cb3ff2b92827509e57e2b3541cb6
```

GPU 작업자는 모델을 읽기 전에 파일의 SHA-256을 이 값과 비교하고, 다르면 작업을 실패시킨다. 파일은 심볼릭 링크가 아니어야 하고 서비스 사용자가 읽을 수 있어야 한다.

### YOLO 모델의 시작 가중치 (선택)

승인한 영상으로 YOLO 모델을 학습하려면 처음 시작할 [segmentation 가중치](https://docs.ultralytics.com/tasks/segment/)(`-seg.pt`)를 같은 `models/` 폴더에 둔다. `DATASETUI_KEEP_MODEL_BASE`에는 호스트가 아니라 컨테이너 안의 경로를 적는다. 정하지 않으면 전에 학습한 모델에서만 시작할 수 있다.

### 켜기

`.env`에 추가한다.

```dotenv
COMPOSE_PROFILES=segmentation
DATASETUI_GPU_DEVICE=nvidia.com/gpu=0
DATASETUI_MODEL_ROOT=/data/datasetui/models
DATASETUI_SAM3_SHA256=<위에서 계산한 값>
# DATASETUI_KEEP_MODEL_BASE=/data/models/yolo-seg.pt
# DATASETUI_KEEP_MODEL_BASE_SHA256=
```

```bash
docker compose up -d --build
docker compose logs --tail 50 worker-gpu
```

작업자가 뜨면 상태 주소의 `gpu`와 `gpu-interactive`도 `served: true`가 된다. 이것은 작업자가 대기 중이라는 뜻이다. 가중치와 CUDA는 첫 작업에서 확인하므로 「영역 분할」에서 한 프레임을 계산해 본다.

GPU 작업자는 하나이고 작업을 차례로 처리한다. 읽은 SAM 모델은 작업이 끝나도 GPU 메모리에 남아 있다. `gpu-monitor`는 5초마다 GPU 사용률과 메모리를 읽어 작업 진행 화면에 보여 준다.

## 8. Hugging Face 토큰

토큰 없이도 조직의 공개 데이터셋은 가져올 수 있다. 나머지는 [토큰](https://huggingface.co/docs/hub/security-tokens)을 `.env`에 적는다.

| 변수             | 권한                        | 쓰는 곳                         |
| ---------------- | --------------------------- | ------------------------------- |
| `HF_READ_TOKEN`  | 조직의 데이터셋 읽기        | 비공개 데이터셋 목록과 가져오기 |
| `HF_WRITE_TOKEN` | 조직의 데이터셋 쓰기와 삭제 | 업로드와 저장소 삭제            |

```bash
docker compose up -d
```

토큰은 서버에만 있고 화면과 API 응답에는 나오지 않는다. 쓰기 토큰은 입출력 작업자에만 전달되며, API는 토큰이 설정되었는지만 안다. 대상 조직은 `backend/datasetui/huggingface.py`의 `HF_NAMESPACE`다([README](../README.md#hugging-face-조직)).

## 9. 학습 PC로 보내기

「전달」의 「학습 PC」는 SSH(SFTP)로 데이터셋을 복사한다. 대상은 내부망 IP로만 적을 수 있고, 저장 위치는 그 계정의 홈 폴더 안이어야 한다.

두 인증 방식 모두 학습 PC의 호스트 키를 서버에 먼저 등록해야 한다. 등록하지 않은 PC에는 연결하지 않는다. 아래에서 `/data/datasetui`는 `DATASETUI_DATA_ROOT`, `192.168.0.51`은 학습 PC, `<계정>`은 그 PC의 계정이다. 서비스 사용자의 계정으로 실행한다.

```bash
ssh-keyscan 192.168.0.51 >> /data/datasetui/ssh-known-hosts/known_hosts
ssh-keygen -lf /data/datasetui/ssh-known-hosts/known_hosts
```

두 번째 명령이 출력한 지문이 학습 PC에서 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`으로 본 값과 같은지 확인한다. SSH 포트가 22가 아니면 `ssh-keyscan -p <포트> …`로 등록한다.

「일회용 비밀번호」 방식은 여기까지면 된다. 비밀번호는 메모리에만 두는 Redis(`credential-store`)에 잠시 보관하고, 파일을 보내기 시작하거나 작업이 끝나거나 `DATASETUI_CREDENTIAL_TTL_SECONDS`가 지나면 지운다. 이 컨테이너가 재시작되면 대기 중인 전송은 비밀번호를 다시 입력해 새로 요청해야 한다.

「등록된 SSH key」 방식은 암호 없는 키를 만들어 학습 PC에 등록한다.

```bash
ssh-keygen -t ed25519 -N "" -C datasetui -f /data/datasetui/ssh-private/id_ed25519
ssh-copy-id -i /data/datasetui/ssh-private/id_ed25519.pub <계정>@192.168.0.51
```

두 폴더는 컨테이너에 읽기 전용으로 연결되어 있어서 다시 시작하지 않아도 바로 쓸 수 있다.

## 10. 코어가 많은 서버

기본 구성은 CPU 작업(합치기, 선별·가공, 검증)을 한 번에 하나씩 처리하고, 입출력 작업자 하나가 스캔, 다시 렌더링, 전달을 차례로 처리한다. 여러 사람이 함께 쓰면 `.env`에 다음 줄을 넣어 `compose.server.yaml`을 더한다.

```dotenv
COMPOSE_FILE=compose.yaml:compose.server.yaml
```

이 줄이 있으면 Compose가 `compose.override.yaml`을 자동으로 읽지 않는다. 그 파일을 쓰고 있었거나 아래처럼 값을 낮추려면 목록 끝에 `:compose.override.yaml`을 더한다. 빠뜨리면 오류 없이 그 파일의 설정이 모두 빠지고, 이 PC에서만 열리게 한 포트도 모든 네트워크에 열린다.

- 입출력 대기열마다 작업자를 따로 둔다. 긴 전달이 돌고 있어도 라이브러리 스캔이 기다리지 않는다.
- CPU 작업을 최대 4개까지 동시에 실행한다. 작업 하나마다 CPU 4개와 메모리 8 GiB를 잡아 두고도 서버 전체의 CPU와 메모리가 30 % 이상 남을 때만 작업을 시작한다. 실행 중인 작업이 없을 때도 같다. 지금 상태는 「작업 기록」에서 볼 수 있다.
- `worker-gpu`를 뺀 작업자마다 CPU와 메모리의 상한을 둔다. 합하면 CPU 28개, 메모리 112 GiB다.

작은 서버에서는 다음을 [`compose.override.yaml`](configuration.md#값을-바꾸는-방법)에서 낮춘다. `compose.server.yaml`을 직접 고치면 나중에 `git pull`이 막힐 수 있다.

- `cpus`와 `mem_limit`: 서버의 CPU 수보다 큰 `cpus` 값이 있으면 Docker가 컨테이너를 만들지 않는다.
- `DATASETUI_PARALLEL_JOB_CPUS`와 `DATASETUI_PARALLEL_JOB_MEMORY_GIB`: 작업 하나의 몫을 빼고도 서버의 30 %가 남아야 첫 작업이 시작된다. CPU가 5개 이하이거나 메모리가 16 GiB 안팎이면 이 두 값도 낮춘다. `worker-cpu`의 `mem_limit`은 메모리 몫보다 1 GiB 이상 크게 둔다. 그러지 않으면 CPU 작업이 시작되지 않고 계속 기다린다.

```bash
docker compose config -q
docker compose up -d --build
```

## 11. 업데이트

먼저 `.env`의 [`DATASETUI_RELEASE`](#버전-이름)를 새 이름으로 바꾸고, 새 코드를 받아 다시 빌드한다. 화면은 빌드할 때 이 이름을 담는다. 빌드한 뒤에 바꾸면 열려 있던 작업 화면이 새 버전을 알아채지 못한다.

```bash
git pull
docker compose up -d --build
```

이미지를 모두 빌드한 다음 바뀐 컨테이너만 새로 만든다. 컨테이너를 바꾸는 동안 화면은 잠시 응답하지 않는다. 열려 있던 탭은 스스로 다시 연결한다. 레지스트리의 표는 API가 시작할 때 새 버전에 맞게 바뀐다.

### 실행 중인 작업이 있을 때

작업자 컨테이너를 새로 만들면 실행 중이던 작업은 멈춘다. 대기 중인 작업은 대기열에 남아 새 작업자가 처리한다. 멈춘 작업은 다음과 같이 처리된다.

1. 작업자는 작업을 실행하는 동안 살아 있다는 표시를 20초마다 남긴다(`DATASETUI_JOB_HEARTBEAT_SECONDS`).
2. 120초 동안 표시가 없으면(`DATASETUI_JOB_LEASE_SECONDS`) API가 작업자가 사라졌다고 보고 작업을 대기열에 다시 넣는다. 작업은 처음부터 다시 실행된다. Hugging Face 가져오기는 받아 둔 파일을 이어서 쓴다.
3. 같은 작업을 세 번 실행하는 동안 매번 작업자가 사라지면(`DATASETUI_JOB_MAX_ATTEMPTS`) 실패로 끝난다.

다음 작업은 저절로 이어지지 않는다.

- 검증 작업은 실패로 끝난다. 직접 다시 실행한다.
- 결과를 저장하는 마지막 단계에서 멈춘 작업은 「중단됨」으로 끝난다. 결과가 이미 만들어졌을 수 있으므로 출력을 확인한 뒤 다시 실행한다.
- 「일회용 비밀번호」로 학습 PC에 파일을 보내던 작업은 비밀번호가 이미 지워져서 실패로 끝난다. 비밀번호를 다시 입력해 새로 요청한다.

### 작업을 끊지 않는 순서

1. 사용자에게 알린다. 안내는 열려 있는 작업 화면에 나타나고, 정한 시간(분)이 지나면 저절로 사라진다. 「에피소드 보기」에는 나오지 않으므로 그 화면에서 Flag나 언어 주석을 고치는 사람에게는 따로 알린다. 작업이 언제 끝날지 모르면 최댓값 1440(24시간)을 적는다. 4단계에서 끈다.

   ```bash
   docker compose exec api python -m datasetui.maintenance on --minutes 1440 \
     --message "작업이 끝나면 서버를 업데이트합니다. 편집 중인 내용을 저장해 주세요."
   ```

2. `.env`의 `DATASETUI_RELEASE`를 새 이름으로 바꾸고, 새 코드를 받아 이미지를 미리 빌드한다. 실행 중인 컨테이너에는 영향이 없다.

   ```bash
   git pull
   docker compose build
   ```

3. 작업자를 멈춘다. 작업자는 지금 하던 작업을 끝내고 멈추며 새 작업을 받지 않는다. `-t`는 기다릴 최대 시간(초)이다. 켜 둔 작업자 서비스를 모두 적는다.

   ```bash
   docker compose stop -t 86400 worker-io worker-cpu worker-converter-v21
   ```

   GPU 작업자를 쓰면 `worker-gpu`를, `compose.server.yaml`을 쓰면 `worker-io-rerender`와 `worker-io-light`를 더한다.

4. 레지스트리를 [백업](#12-백업과-복구)하고 시작한다.

   ```bash
   docker compose up -d
   docker compose exec api python -m datasetui.maintenance off
   ```

5. `docker compose ps`와 상태 주소를 확인한다.

`compose.server.yaml`을 쓰면 `docker compose up`도 `worker-cpu`의 실행 중인 CPU 작업이 끝날 때까지 최대 25시간을 기다린다. 다른 작업자는 기다리지 않는다.

### 버전 이름

업데이트할 때마다, 빌드하기 전에 `.env`의 `DATASETUI_RELEASE`를 바꾼다. 날짜나 버전 번호처럼 이전과 다른 이름이면 된다.

```dotenv
DATASETUI_RELEASE=2026.12
```

- 열려 있던 작업 화면은 이 이름이 바뀐 것을 보고 새 버전을 알리며 「새로 고침」을 권한다. 이름이 같으면 화면이 바뀌어도 안내하지 않는다. 「에피소드 보기」에는 이 안내가 나오지 않는다.
- 메뉴 아래쪽의 서버 상태에 마우스를 올렸을 때와 상태 주소의 `version`에 이 이름이 나온다.
- 커밋도 표시하려면 `DATASETUI_COMMIT`에 `git rev-parse --short HEAD`의 값을 적는다. 이 값만 바뀌어도 열려 있던 작업 화면이 새 버전을 알린다.

### 이전 버전으로 되돌리기

새 버전이 레지스트리의 표를 바꿨을 수 있다. 이전 코드는 바뀐 표를 읽지 못할 수 있으므로 업데이트 전에 만든 백업과 함께 되돌린다.

1. `docker compose stop`으로 모두 멈춘다.
2. `git checkout <이전 커밋>`으로 코드를 되돌리고, `.env`의 `DATASETUI_RELEASE`를 이전 이름으로 바꾼다. `DATASETUI_COMMIT`을 적어 두었으면 함께 바꾼다.
3. [복구](#복구)의 순서로 레지스트리를 바꾼다. 마지막 명령은 `docker compose up -d --build`로 실행한다.

백업 이후의 작업 기록과 승인은 사라진다. 다시 최신 코드로 돌아갈 때는 `git checkout main`을 실행한다.

## 12. 백업과 복구

### 레지스트리 백업

실행 중에도 할 수 있다. SQLite의 백업 기능으로 복사해야 하며, 실행 중인 `datasetui.sqlite3` 파일을 `cp`로 복사하지 않는다.

```bash
docker compose exec -T api python - <<'PY'
import datetime, sqlite3
target = f"/data/registry/backup-{datetime.datetime.now():%Y%m%d-%H%M%S}.sqlite3"
source = sqlite3.connect("/data/registry/datasetui.sqlite3")
copy = sqlite3.connect(target)
source.backup(copy)
print(target, copy.execute("PRAGMA quick_check").fetchone()[0])
PY
```

파일 이름과 `ok`가 나오면 된다. 파일은 호스트의 `DATASETUI_DATA_ROOT/registry/`에 생긴다. 다른 디스크로 옮겨 보관한다.

### 함께 보관할 것

| 대상                                               | 이유                                                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `jobs/`                                            | 승인한 마스크, 학습한 YOLO 모델, 로봇 카메라 캘리브레이션이 있다. 레지스트리와 짝이므로 같은 때에 복사한다. 크기가 크다 |
| `caddy/`                                           | 내부 CA가 바뀌면 모든 사용자 PC에 인증서를 다시 설치해야 한다. root 소유이므로 `sudo`로 복사한다                        |
| `.env`, `ssh-private/`, `ssh-known-hosts/`         | 다시 만들 수 있지만 보관하면 복구가 빠르다. 토큰과 개인 키가 있으므로 접근 권한을 제한한다                              |
| NAS의 `raw/`, `derived/`, `exports/`, `manifests/` | 데이터셋 자체다. NAS의 백업 방식을 따른다                                                                               |

`cache/`와 `staging/`은 백업하지 않아도 된다.

### 복구

모든 서비스를 멈춘 상태에서 한다. 지금 파일은 지우지 말고 옮겨 둔다.

```bash
docker compose stop
cd /data/datasetui/registry
saved=before-restore-$(date +%Y%m%d-%H%M%S)
mkdir "$saved"
mv datasetui.sqlite3* "$saved"/
cp <백업 파일> datasetui.sqlite3
cd -
docker compose up -d
```

복사한 파일은 서비스 사용자의 소유여야 한다. 복구한 뒤 「라이브러리」에서 「새로 확인」을 눌러 목록을 NAS의 지금 상태와 맞춘다. 백업할 때 대기 중이던 작업은 대기열에 없을 수 있다. 계속 대기로 보이면 취소하고 다시 요청한다. 백업할 때 실행 중이던 작업은 저절로 다시 실행된다(검증 작업은 실패로 끝난다). 필요 없으면 시작한 뒤 바로 취소한다.

## 13. 로그

```bash
docker compose logs -f --tail 200 api
docker compose logs --since 1h worker-io worker-cpu
```

로그는 컨테이너마다 50 MB 파일 5개까지 남는다. 컨테이너를 새로 만들면 이전 로그는 사라지므로 문제를 조사할 때는 업데이트 전에 파일로 저장한다.

실패한 작업의 이유는 「작업 기록」에 나온다. 화면에 보이는 작업 ID로 작업자 로그를 찾으면 자세한 오류가 있다. 「일회용 비밀번호」로 보낸 작업은 예외다. 비밀번호가 남지 않도록 원인을 로그에 적지 않는다. API가 2초 넘게 걸린 요청은 `slow request`로 시작하는 줄로 남는다.

## 14. 제거

```bash
docker compose --profile segmentation down --rmi local
```

컨테이너와 이 저장소에서 빌드한 이미지를 지운다. 데이터 폴더, NAS, `.runtime/`은 남는다. 데이터까지 지우기 전에 `raw/`, `derived/`, `exports/`에 필요한 데이터셋이 없는지 확인한다. `caddy/`는 root 소유라 지울 때 `sudo`가 필요하다.

사용자 Ubuntu PC에서 루트 인증서를 뺄 때는 다음과 같이 한다. 브라우저에 따로 가져온 인증서는 브라우저 설정에서 지운다.

```bash
sudo rm /usr/local/share/ca-certificates/datasetui-root-ca.crt
sudo update-ca-certificates --fresh
```

## 15. 자주 만나는 문제

| 증상                                                                                                                                                         | 원인과 해결                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepare-host.sh`가 `NAS root does not exist`나 `NAS root is not on NFS/CIFS`로 멈춘다                                                                       | NAS가 마운트되지 않았거나, 마운트한 NAS 안에 `DATASETUI_NAS_ROOT`의 폴더가 없다. [NAS를 마운트](#nas-마운트)하고 폴더를 만든다. NAS 없이 쓰려면 `.env`에서 `DATASETUI_NAS_ROOT`를 지운다                                                                                                                                                                                                                                 |
| `prepare-host.sh`가 권한 오류로 멈춘다                                                                                                                       | 데이터 폴더의 상위 폴더가 root 소유이거나 다른 계정으로 실행했다. [서비스 사용자](#서비스-사용자)를 확인한다                                                                                                                                                                                                                                                                                                             |
| `api`나 `redis`가 계속 재시작한다                                                                                                                            | `docker compose logs api redis`에 권한 오류가 있으면 데이터 폴더의 소유자와 `DATASETUI_UID`, `DATASETUI_GID`가 다르다                                                                                                                                                                                                                                                                                                    |
| `caddy`가 시작하지 않는다                                                                                                                                    | 80번이나 443번 포트를 다른 프로그램이 쓴다. `sudo ss -ltnp 'sport = :443'`으로 찾는다                                                                                                                                                                                                                                                                                                                                    |
| 빈 화면이 나오거나, 브라우저가 열지 못하거나, TLS 오류를 보여 준다                                                                                           | `DATASETUI_HOST`에 적은 주소와 다른 주소로 접속했다. 이 값을 바꾸면 `docker compose up -d`를 다시 실행한다                                                                                                                                                                                                                                                                                                               |
| 쓰던 중에 연결이 끊기고 인증서 경고가 다시 나온다                                                                                                            | 경고만 넘기고 루트 인증서를 설치하지 않았다. [6절](#6-사용자-pc에-인증서-설치)을 따른다                                                                                                                                                                                                                                                                                                                                  |
| API 응답이 403 `Origin is not allowed`다                                                                                                                     | `DATASETUI_ALLOWED_ORIGINS`를 적었는데 지금 여는 주소가 없다. `https://`까지 포함해 추가하거나 변수를 지운다                                                                                                                                                                                                                                                                                                             |
| 데이터셋이 목록에 없다                                                                                                                                       | `meta/info.json`이 있는 폴더가 `raw/`나 `derived/` 아래 5단계 안에 있는지 보고 「새로 확인」을 누른다. 더 깊이 두려면 `DATASETUI_SCAN_MAX_DEPTH`를 늘린다                                                                                                                                                                                                                                                                |
| 데이터셋이 「파일 확인 필요」다                                                                                                                              | 복사가 덜 끝났거나 끝이 잘린 파일이 있다. 행을 펼쳐 파일 이름을 보고, 다시 복사한 뒤 「새로 확인」을 누른다                                                                                                                                                                                                                                                                                                              |
| 스캔이 저장소를 읽을 수 없다고 실패한다                                                                                                                      | NAS 연결이 끊겼거나 서비스 사용자가 읽을 수 없는 폴더가 있다. 다시 마운트했으면 `docker compose restart`를 실행한다                                                                                                                                                                                                                                                                                                      |
| 「작업 공간(staging) 부족」으로 실패한다                                                                                                                     | `DATASETUI_DATA_ROOT`의 여유 공간이 모자란다. 메시지에 필요한 크기와 남아 있는 다운로드 폴더가 나온다                                                                                                                                                                                                                                                                                                                    |
| 서버 상태가 「작업자 없음」이다                                                                                                                              | 마우스를 올려 어느 작업인지 본다. GPU 작업만 있고 GPU를 쓰지 않으면 정상이다. 다른 작업이면 `docker compose ps`로 멈춘 작업자를 찾는다                                                                                                                                                                                                                                                                                   |
| `worker-gpu`가 CDI 장치 오류로 시작하지 않는다                                                                                                               | `nvidia-ctk cdi list`에 `DATASETUI_GPU_DEVICE`의 이름이 있는지 본다. 드라이버를 바꿨으면 CDI 명세를 다시 만든다                                                                                                                                                                                                                                                                                                          |
| 「SAM 분할 모델을 쓸 수 없는 상태라 멈췄습니다」로 실패한다                                                                                                  | `sam3.1.pt`의 위치, 읽기 권한, `DATASETUI_SAM3_SHA256`을 확인한다                                                                                                                                                                                                                                                                                                                                                        |
| GPU 메모리가 부족해 실패한다                                                                                                                                 | 같은 GPU를 쓰는 다른 프로그램의 메모리까지 합친 결과다. `nvidia-smi`로 확인한다                                                                                                                                                                                                                                                                                                                                          |
| Hugging Face 업로드 버튼이 꺼져 있다                                                                                                                         | `HF_WRITE_TOKEN`이 없다. `.env`에 적고 `docker compose up -d`를 실행한다                                                                                                                                                                                                                                                                                                                                                 |
| 학습 PC 전달이 「작업을 처리하던 중 실패했습니다」로 실패하고, 작업을 펼친 「오류 원문 · 작업 ID」에 `SSH known-hosts verification is not configured`가 있다 | `ssh-known-hosts/known_hosts`가 없다. [9절](#9-학습-pc로-보내기)을 따른다                                                                                                                                                                                                                                                                                                                                                |
| 학습 PC 전달이 「예상하지 못한 오류로 작업을 완료하지 못했습니다」로 실패한다                                                                                | 학습 PC의 호스트 키를 등록하지 않았거나, 비밀번호나 SSH 키가 맞지 않거나, 그 PC에 연결되지 않는다. [9절](#9-학습-pc로-보내기)의 등록을 확인하고 서버에서 `ssh <계정>@<학습 PC>`로 접속되는지 본다. PC를 다시 설치해 키가 바뀌었으면 `ssh-keygen -R <학습 PC> -f /data/datasetui/ssh-known-hosts/known_hosts`로 옛 줄을 지우고 다시 등록한다. 「등록된 SSH key」 방식이면 `docker compose logs worker-io`에 원인이 나온다 |
