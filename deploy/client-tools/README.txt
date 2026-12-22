DatasetUI 인증서 설치
=====================

이 폴더의 datasetui-root-ca.crt를 사용자 PC에 한 번만 설치한다.

Ubuntu
1. 이 폴더에서 실행한다: bash install-datasetui-ca.sh
2. 이 PC의 관리자(sudo) 비밀번호를 입력한다.
3. 브라우저를 완전히 닫았다 연다.
4. 경고가 남으면 datasetui-root-ca.crt를 브라우저에 직접 가져온다.
   Chrome, Chromium: chrome://settings/certificates 의 신뢰할 인증 기관
   Firefox: 설정의 「인증서 보기」 > 「인증 기관」

Windows
파일을 열어 「인증서 설치」를 누르고 「신뢰할 수 있는 루트 인증 기관」을 고른다.

macOS
「키체인 접근」에 추가하고 신뢰 설정을 「항상 신뢰」로 바꾼다.

접속 주소는 https://<서버 주소>다.
여기서 묻는 비밀번호는 데이터셋을 학습 PC로 보낼 때 쓰는 SSH 비밀번호와 관계없다.
