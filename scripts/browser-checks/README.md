# 브라우저 검사

빌드한 웹 앱을 headless Chromium으로 열어 버튼을 누르고 화면과 요청 내용을 확인하는 Playwright 스크립트다.
`/api/v1` 응답은 스크립트 안의 fixture가 대신하므로 백엔드, 데이터셋, GPU가 필요 없다.

| 스크립트                      | 확인하는 것                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `library_jobs_delivery.py`    | 라이브러리 정렬·검색·더 불러오기, 대기 작업 취소, 휴지통 영구 삭제, Hugging Face 삭제 확인, NAS 전달  |
| `curate_statistics.py`        | 자동 Trim의 「분포 통계 재계산」 옵션이 Recipe에 저장되는 값                                          |
| `segmentation_workflow.py`    | 영역 분할 1~3단계: 힌트 좌표, 템플릿, 묶음 생성, 검토·승인, 데이터셋 생성, 휴대폰 폭, GPU가 없는 서버 |
| `segmentation_objects.py`     | 객체 저장·복원·선택, 후보 선택, 저장 실패 시 편집 유지, 경계 여유                                     |
| `segmentation_candidates.py`  | 후보가 하나일 때와 여럿일 때의 Labeling                                                               |
| `segmentation_cameras.py`     | 카메라 탭 순서, 모든 카메라에 한 번에 적용, 결과 승인                                                 |
| `segmentation_anchor.py`      | 추적 방식 저장, 샘플 마스크를 현재 프레임에서 확정                                                    |
| `segmentation_sample_fill.py` | 샘플 마스크 겹쳐 보기: 색, 윤곽선, 이름, 확대, 테마                                                   |
| `segmentation_playback.py`    | 결과 영상의 프레임 번호, 객체 Box 표시, 검토 신호, 프레임 이동                                        |
| `segmentation_robot_body.py`  | 로봇 몸체 마스크: 캘리브레이션 요청, 카메라별 객체 추가와 제거                                        |
| `segmentation_share.py`       | 검토 중 고친 객체를 템플릿과 다른 에피소드에 반영                                                     |
| `segmentation_job_panel.py`   | 저장하지 않은 편집이 있을 때 작업 패널·알림·메뉴와 확인 창의 동작                                     |
| `merge_preserves_videos.py`   | 백엔드의 합치기가 원본 영상을 바이트 그대로 복사하는지 (브라우저와 웹 앱을 쓰지 않는다)               |

`common.py`는 공통 코드, `run_all.py`는 전체 실행이다.

## 준비

Linux에서 실행한다. 가상 환경을 켜고 Playwright를 설치한다. `av`와 `numpy`는 `segmentation_playback.py`가 쓴다.

```bash
source backend/.venv/bin/activate   # docs/development.md에서 만든 가상 환경
pip install playwright av numpy
playwright install chromium
```

저장소 루트에서 웹 앱을 빌드하고 띄운다. `/api/v1`을 보낼 주소는 빌드할 때 정해지므로 `DATASETUI_API_ORIGIN`을
비우고 빌드한다. 같은 폴더에서 `bun run dev`가 돌고 있으면 먼저 멈춘다. 둘 다 `.next`를 쓴다.

```bash
bun install --frozen-lockfile
DATASETUI_API_ORIGIN= bun run build
bunx next start -H 127.0.0.1 -p 3105
```

## 실행

다른 터미널에서 실행한다. 기본 주소는 `http://127.0.0.1:3105`이고 `--url`로 바꾼다.

```bash
python scripts/browser-checks/run_all.py
python scripts/browser-checks/segmentation_workflow.py --url http://127.0.0.1:3105
python scripts/browser-checks/segmentation_job_panel.py --only cancel_job,keyboard
```

- `run_all.py`는 끝에 스크립트별로 PASS, FAIL, SKIP을 적고, FAIL이 있으면 종료 코드 1로 끝난다.
- 화면 캡처와 결과 파일은 임시 폴더의 `datasetui-browser-checks/`에 남는다. `--artifacts`로 바꾼다.
- 설치된 다른 Chromium을 쓰려면 환경 변수 `PLAYWRIGHT_CHROMIUM`에 실행 파일 경로를 준다.

`merge_preserves_videos.py`는 `backend/requirements.txt`를 설치한 Python으로 실행한다. 아래 예는 가상 환경이
`backend/.venv`에 있을 때다. `run_all.py`에 `--backend-python`을 주면 함께 실행하고, 주지 않으면 SKIP으로 적는다.

```bash
python scripts/browser-checks/run_all.py --backend-python backend/.venv/bin/python
PYTHONPATH=backend backend/.venv/bin/python scripts/browser-checks/merge_preserves_videos.py
```

## 실행이 거부될 때

검사는 삭제와 전송 버튼도 누른다. fixture가 빠뜨린 요청이 실제 데이터가 있는 백엔드로 가지 않도록, 다음이면 브라우저를 열기 전에 멈춘다.

- `--url`이 이 컴퓨터(loopback) 주소가 아니다.
- 그 포트의 서버가 현재 사용자가 띄운 `next start`가 아니다.
- 빌드가 `/api/v1`을 다른 컴퓨터로 보낸다.

브라우저가 다른 주소로 보내는 요청은 막고 실패로 센다.
