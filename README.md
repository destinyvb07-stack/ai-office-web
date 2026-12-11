# ai-office-web (public · GitHub Pages)

AI 비서실 대시보드. 정적 파일 4개뿐이고 **비밀값은 없습니다**.

| 파일 | 내용 |
| --- | --- |
| `index.html` | 로그인 게이트 + 탭 2개(비서실 지시 / 에이전트 채팅방) |
| `styles.css` | 3인 색 구분(나 #FEE500 · 피클AI 민트 · 메타 뮤즈 연보라), 390px 반응형 |
| `app.js` | 세션(sessionStorage 전용) · 25초/28초 폴링 · 말풍선·배지 렌더 · 즉시 ack |
| `config.js` | `relayBaseUrl`, `googleClientId` — 공개 값 2개만 |

## 동작

* **로그인**: Google Identity Services 버튼 → ID 토큰을 중계 서버 `/api/auth/google`로 보내
  24시간 세션 토큰을 받아 `sessionStorage`에만 저장합니다. 401이면 로그인 화면으로 돌아갑니다.
* **비서실 지시**: 대상(피클AI/메타 뮤즈) 선택 → 1회 질문 → 25초마다 답변 확인 →
  화면에 띄우는 즉시 ack.
* **에이전트 채팅방**: 28초마다 피드 동기화. 1턴은 오른쪽 노란 말풍선(나, 머리말 제거),
  답변은 왼쪽 민트(피클AI)·연보라(메타 뮤즈). 2턴 이후 중계문은 가운데 한 줄 배지
  `🤝 회의 2/4 · 피클AI에게 전달 중`으로 접어 표시합니다. 메시지마다 `회의 n/N` 배지.
* **입력창 위 토글**: `💬 1회 질문` / `🤝 자동 회의` — 회의를 켜면 `4턴`/`6턴`/`8턴` 알약(기본 4턴)이
  뜨고 고른 값을 `meeting_turns`로 보냅니다. 선택은 `sessionStorage`에 남습니다.
* **정리·되돌리기**: 화면에서만 접고 펴며 서버 기록은 건드리지 않습니다.

## GitHub Pages 배포

1. 공개 저장소 `ai-office-web`을 만들고 이 폴더의 4개 파일을 올립니다.
2. Settings → Pages → Source: `Deploy from a branch` → `main` / `/(root)`.
3. `config.js`를 실제 값으로 수정합니다.

```js
window.AI_OFFICE_CONFIG = {
  relayBaseUrl: "https://ai-office-relay.onrender.com",
  googleClientId: "1234567890-xxxx.apps.googleusercontent.com"
};
```

4. 중계 서버 `ALLOWED_ORIGINS`에 `https://<계정>.github.io`를 넣고,
   Google Cloud OAuth 클라이언트의 **승인된 JavaScript 원본**에도 같은 주소를 추가합니다.

## 확인

브라우저 없이 렌더링을 확인하려면 상위 폴더에서:

```bash
python3 scripts/ui_smoke.py
```
