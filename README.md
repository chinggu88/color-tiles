# 컬러타일 대전

2~6명이 실시간으로 겨루는 컬러타일. 규칙은 [컬러타일 플러스](https://color-tiles.oshizi.com/ko/how-to-play/)를 참고했고 코드와 그림은 새로 만들었다.

## 실행

Node.js 22 이상이면 된다. 설치할 패키지는 없다.

    node server.js

`http://localhost:3210`을 열어 방을 만들고 코드나 초대 링크를 보낸다. 같은 와이파이의 다른 기기는 터미널에 나오는 주소로 들어온다. 포트는 `PORT` 환경 변수를 따른다.

## 온라인 (슈파베이스 + GitHub Pages)

1. 슈파베이스에서 프로젝트를 만든다. 지역은 Seoul.
2. SQL Editor에 `supabase/schema.sql` 전체를 붙여 넣고 실행한다.
3. `public/config.js`에 Project URL과 Publishable key를 넣는다. Secret key와 데이터베이스 비밀번호는 넣지 않는다.
4. 깃허브 저장소에 올리고 Settings > Pages의 Source를 GitHub Actions로 바꾼다.

`config.js`를 비워 두면 `server.js`로, 채우면 슈파베이스로 게임한다. 무료 프로젝트는 1주일 동안 사용이 너무 적으면 멈추므로 `.github/workflows/keepalive.yml`이 매일 요청을 보낸다. 그래도 멈추면 대시보드에서 다시 켠다. 저장소에 60일 동안 변화가 없으면 깃허브가 이 예약을 끄므로 Actions 탭에서 다시 켜야 한다.

## 컴퓨터 상대

혼자 할 때는 방을 만들고 `컴퓨터 상대 추가`를 누른다. 실력은 쉬움, 보통, 어려움이고 클릭 간격과 실수 확률은 `public/rules.js`의 `BOTS`에서 고친다.

## 규칙

- 빈 칸을 누르면 상하좌우에서 처음 만나는 타일 중 같은 색이 사라진다. 타일 하나에 1점.
- 가로 23칸, 세로 15칸에 10가지 색 타일 200개. 제한 시간 120초.
- 한 보드 쟁탈전: 모두 같은 보드에서 겨룬다. 빗나가면 3초 멈춘다. 0.5초(온라인은 1초) 안에 남이 먼저 지운 자리를 누른 것은 벌칙이 없다.
- 각자 보드 대결: 같은 배치를 각자 푼다. 빗나가면 내 시간이 10초 줄고, 200개를 다 지우면 바로 이긴다.
- 15초 넘게 소식이 없으면 '자리 비움'이 된다. 자리는 유지되고, 방장은 게임 중에도 강퇴할 수 있다. 방장이 1분 넘게 비우면 다른 사람이 방장이 된다.
- 점수가 같으면 그 점수에 먼저 도달한 쪽이 앞선다.

## 코드

- `public/rules.js` 보드 생성, 매칭, 수치. 서버와 화면이 같이 쓴다.
- `room.js` 방, 벌칙, 승패 판정
- `server.js` 접속과 방 코드, `ws.js` WebSocket 처리
- `supabase/schema.sql` 온라인용 방, 벌칙, 승패 판정. 규칙이나 수치를 바꾸면 `room.js`와 함께 고친다.
- `public/client.js` 화면과 입력, `public/net-local.js`와 `public/net-supabase.js` 연결

테스트: `npm install` 후 `npm test`. 슈파베이스 없이 온라인 버전을 띄워 보려면 `node test/fake-supabase.js`.
