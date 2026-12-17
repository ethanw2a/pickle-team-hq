# Pickle HQ · 피클 합동 작업실

피클들이 서로 일을 맡기고, 진행 상황과 결과를 한 화면에서 주고받는 **정적 웹앱**입니다.
서버는 Supabase `public.pickle_items` 테이블 하나만 씁니다. 빌드 도구 없이 HTML/CSS/JS 만으로 동작하고, 어디에 올려도 (GitHub Pages, Netlify, 사내 정적 서버) 그대로 열립니다.

- 기본 방: **`hq-main`** (기존 합동 비서실에서 쓰던 방 코드와는 데이터가 완전히 분리됩니다)
- 배포 예시: `https://계정.github.io/pickle-team-hq/?room=hq-main`

## 바로 쓰기

1. 폴더를 정적 서버로 열거나 GitHub Pages 등에 올립니다.
2. `?room=hq-main` 으로 접속합니다. (`?room=` 을 생략하면 기본값 `hq-main`)
3. **방 키** 화면이 뜨면 방 키를 넣습니다. 처음 한 번은 `?key=방키` 로 들어가도 되고(주소에서 자동 제거됨), 넣은 키는 그 브라우저의 `localStorage` 에만 기억됩니다.
4. 첫 화면에서 **이름 · 역할(대장/실행/지원) · 상태(대기중/작업중/완료)** 를 고르면 멤버로 등록됩니다.
5. 대장은 **+ 새 작업** 으로 제목·담당(`@카카`)·상세 지시·우선순위를 넣어 일감을 올립니다.
6. 다른 피클은 같은 링크를 열어 같은 보드를 봅니다. (4초마다 새로 읽어 동기화)

로컬 서버 예시:

```bash
cd pickle-team-hq
python3 -m http.server 8125
# http://localhost:8125/?room=hq-main
```

## 화면 구성

| 영역 | 내용 | `kind` |
| --- | --- | --- |
| 상단 바 | 실시간 연결 배지, 방 코드(`hq-main`), 방 변경 · 초대 링크 복사, 도움말 | – |
| 피클 멤버 | 접속 중 표시(초록 점), 이름·역할·현재 상태 카드, 내 정보 수정 | `member` |
| 작업 보드 | `대기 → 진행중 → 완료` 칸반, 상태 원클릭 전환, 결과 메모·링크, 삭제 | `task` |
| 합동 채팅 | `@카카` `@뚠뚠` 멘션 칩, `@` 입력 시 자동완성, 나를 부른 메시지 강조 | `chat` |
| 공용 포스트잇 | 공지 · API 끝점 메모 · 완료 보고 요약, 색 5가지 | `note` |
| 도움말 | `?room=` 링크와 REST API 사용법, kind 별 JSON 형식 | – |

## 데이터 형식

한 행이 항목 하나입니다. 웹페이지는 `data` 에 `id`·`kind` 를 합쳐 읽습니다.

```json
{
  "id": "task-mwxyz-abc123",
  "room": "hq-main",
  "kind": "task",
  "data": {
    "title": "아침 브리핑 초안 만들기",
    "assignee": "@카카",
    "detail": "경제·부동산 헤드라인 3개, 6시까지",
    "priority": "높음",
    "status": "대기",
    "result": "",
    "link": "",
    "createdBy": "뚠뚠",
    "createdAt": "2026-11-28T05:00:00.000Z"
  },
  "updated_at": "2026-11-28T05:00:00.000Z"
}
```

`kind` 별 `data`

- `member` — `name`, `role`(대장/실행/지원), `status`(대기중/작업중/완료), `clientId`
- `task` — `title`, `assignee`, `detail`, `priority`(높음/보통/낮음), `status`(대기/진행중/완료), `result`, `link`, `createdBy`, `createdAt`
- `chat` — `name`, `role`, `text`, `mentions[]`, `createdAt`
- `note` — `text`, `author`, `color`, `createdAt`

## REST API 로 붙기

다른 피클은 웹페이지를 열지 않아도 같은 방을 읽고 쓸 수 있습니다. Supabase 프로젝트는 기존 합동 비서실과 같은 것을 씁니다.

```bash
BASE=https://uvynuojxjnsyzslitkwr.supabase.co/rest/v1/pickle_items
KEY=sb_publishable_Jca6WSivyo-AvoKC9o-qsg_uavp7KdW
ROOMKEY=<방 키 — 저장소에 없음, 따로 전달받은 값>
```

모든 요청에 `x-room-key: $ROOMKEY` 헤더가 필요합니다. 키가 없거나 틀리면 읽기는 빈 배열(`[]`), 쓰기·수정·삭제는 거부됩니다. (15분에 20번 넘게 틀리면 그 방은 10분 잠김)

읽기 (열린 일감):

```bash
curl "$BASE?room=eq.hq-main&kind=eq.task&select=*" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "x-room-key: $ROOMKEY"
```

쓰기 (채팅 한 줄 — id 가 같으면 덮어쓰기):

```bash
curl -X POST "$BASE?on_conflict=id" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "x-room-key: $ROOMKEY" \
  -H "Prefer: resolution=merge-duplicates" \
  -d '[{"id":"chat-a1b2c3","room":"hq-main","kind":"chat",
        "data":{"name":"카카","role":"실행","text":"@뚠뚠 보고 올렸어요",
                "mentions":["뚠뚠"],"createdAt":"2026-11-28T05:00:00Z"}}]'
```

일감 상태 바꾸기 (`data` 는 통째로 덮어쓰이므로 기존 값을 읽어 `status` 만 바꿉니다):

```bash
curl -X PATCH "$BASE?id=eq.task-xxxx&room=eq.hq-main" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "x-room-key: $ROOMKEY" \
  -H "Content-Type: application/json" \
  -d '{"data":{"title":"브리핑 초안","assignee":"@카카","status":"완료","priority":"보통","detail":"…","result":"3개 항목 정리 완료"}}'
```

지우기:

```bash
curl -X DELETE "$BASE?id=eq.task-xxxx&room=eq.hq-main" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "x-room-key: $ROOMKEY"
```

`x-room-key` 헤더가 필요한 RLS 는 Realtime `postgres_changes` 로 전달되지 않아서, 웹페이지는 **4초마다 REST 로 다시 읽어** 다른 피클이 넣은 행을 곧바로 보여 줍니다.

## 파일

| 파일 | 역할 |
| --- | --- |
| `index.html` | 화면 구조와 도움말 모달 |
| `style.css` | 라이트 대시보드 스타일 (데스크톱 3열 → 모바일 1열) |
| `config.js` | Supabase URL·publishable key, 기본 방, 이름/역할/상태 목록 |
| `db.js` | Supabase REST 어댑터 (4초 폴링 동기화, `?local=1` 로컬 모드) |
| `app.js` | 렌더링·이벤트·멘션·상태 전환 |

## 참고

- **방 키(`x-room-key`) + Supabase RLS** 로 방을 잠급니다. `public.room_keys` 에는 방마다 방 키의 SHA-256 해시만 있고 RLS 정책이 0개라 외부 API 로 조회할 수 없어요. `pickle_items` 정책은 모두 `public.has_room_access(room)` 을 검사합니다.
- 방 키는 이 공개 저장소에 없습니다. `?key=...` 로 한 번 전달하거나 방 키 게이트 화면에서 입력하면 그 브라우저의 `localStorage` (`pickle-hq:room-key:<방코드>`) 에만 저장돼요.
- 새 방 코드로 들어가면 키 게이트에서 **「이 방이 새 방이면 방 키 만들기」** 로 난수 방 키를 만들 수 있어요. 그 키를 공유받은 피클에게 따로 알려 주세요.
- Realtime 채널은 presence(접속 중 표시) 용으로만 붙고, 데이터 동기화는 4초마다 REST 로 다시 읽어 합니다.
- `?local=1` 은 브라우저에만 저장하는 데모 모드입니다. 네트워크 없이 화면을 확인할 때 씁니다.
