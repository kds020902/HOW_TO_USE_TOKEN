# AI Usage Dashboard

Gemini · Claude · GPT 사용량을 **KST(Asia/Seoul)** 기준으로 집계해 보는 Windows 로컬 단일 사용자용 Next.js 대시보드입니다.
구현 기준 문서는 [`docs/SPEC.md`](docs/SPEC.md), 협업 규칙은 [`AGENTS.md`](AGENTS.md)입니다.

> 소비자 웹 구독(ChatGPT Plus, Claude Pro/Max, Gemini Advanced)의 쿠키·세션·비공개 OAuth는 사용하지 않습니다.
> 데이터 소스는 (A) 공식 개발자 API, (B) 로컬 CLI 세션 로그, (C) 데모 합성 데이터뿐입니다.

## 진행 단계

| Phase | 범위 | 상태 |
| --- | --- | --- |
| 1 | SQLite 마이그레이션, KST 기간·목표·burn-rate·비용 배분, Demo 서비스, API 라우트, 3개 화면 | **완료** |
| 2 | 로컬 CLI 파서(Claude Code / Codex CLI / Gemini CLI), 증분 동기화 | **완료** |
| 3 | 공식 API 수집기(OpenAI / Anthropic / Google Cloud Monitoring) | 예정: 현재 `not_configured` 스텁 |

## 요구 사항

- Node.js 24 LTS, npm 11 (Windows x64 기준. `better-sqlite3` prebuilt 바이너리 사용)

## 실행

```powershell
npm ci
npm run dev        # http://127.0.0.1:3000 (loopback 전용 바인딩)
```

키나 로그 폴더 설정 없이도 세 페이지(`/`, `/providers/[provider]`, `/settings`)가 동작합니다.
`/settings`에서 **데모 모드**를 켜면, 요청 시각 기준 최근 35일 분량의 합성 데이터와 고정 목표로 화면을 확인할 수 있습니다(DB에는 기록하지 않음).

## 검증

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

| Vitest suite | 내용 |
| --- | --- |
| `tests/db/sqlite.integration.test.ts` | 마이그레이션 재실행, 제약·generated `date_kst`, scope/key 분리, patch rollback·재시작 보존, upsert 교체 |
| `tests/domain/kst-periods.test.ts` | UTC 15:00 경계, 월·연·윤일, rolling 7일과 달력 주 비교, now 배타, 호스트 TZ 무관성 |
| `tests/domain/quota-burn.test.ts` | 400/1000 기준 예시, 같은 값·초과·목표 없음·6시간 미만, 같은 as-of 재집계, 음수 비용, 소스 일부 실패, 통합 잔여율 |
| `tests/domain/cost-allocation.test.ts` | OpenAI UTC 일 비용 15h/9h 배분, ±1 micro 합 보존, 비용 null 규칙, 토큰 분해·캐시 효율 |
| `tests/routes/routes-and-ui.test.tsx` | API 입력 검증·DTO shape·Host/Origin·409/503/500 상태 코드, Demo 격리, 세 페이지 렌더링 |
| `tests/adapters/local/claude-transcript.test.ts` | 스트리밍 중복 1건, out-of-order, UTC 15시 경계의 최초 KST 날짜, cache TTL 이중 합산 방지, requestId 충돌 |
| `tests/adapters/local/codex-rollout.test.ts` | 누적→delta, reset·합성 context·손상 후 기준선, 모델 전환, 세션 복제·이름 변경 1회 기록, rewrite 교체/보존 |
| `tests/adapters/local/gemini-chat.test.ts` | JSON/JSONL, `$set.messages` dedup, patch/rewind, cache·tool·thought 매핑, 삭제·손상 시 보존 |
| `tests/adapters/local/local-sync.integration.test.ts` | 멱등성, BOM·CRLF·멀티바이트·불완전 tail, append/replay 판정, symlink·junction 거부, 실패 격리·rollback, 상한·재개 |
| `tests/routes/local-dashboard.integration.test.tsx` | CLI 하나·키 0개 환경의 KPI/상태, Local→All, 중복 읽기·보존 만료, probe 분리, 노출 금지 canary |

## 로컬 CLI 동기화 (Phase 2)

`/settings`의 **수동 동기화**를 누를 때만 로그를 읽습니다(자동 백그라운드 동기화 없음). 기본 root는 `%USERPROFILE%\.claude`, `.codex`, `.gemini`이며 화면에서 다른 절대경로로 바꿀 수 있습니다.

| 도구 | 대상 파일 | 집계 방식 |
| --- | --- | --- |
| Claude Code | `projects/**/*.jsonl` | `message.id`당 한 행. 스트리밍 중간 기록은 완료 후보 하나로 합칩니다 |
| Codex CLI | `sessions/YYYY/MM/DD/rollout-*.jsonl` | 누적 `total_token_usage`의 증분(delta)만 기록. 세션별 대표 파일 하나만 읽습니다 |
| Gemini CLI | `tmp/*/chats/session-*.json(l)`, `chats/agents/**` | 메시지 ID당 한 행. `$patch`·`$rewindTo`가 있어도 이미 소비한 양은 되돌리지 않습니다 |

- 파일별로 offset·prefix SHA-256 체크포인트를 저장합니다. 덧붙여진 부분만 읽고, 앞부분이 바뀌거나 파일이 줄어들거나 교체되면 처음부터 다시 읽습니다.
- 프롬프트·응답·도구 입출력은 저장하지 않습니다. 세션은 해시로만 식별합니다.
- 로그 파일이나 폴더가 사라져도 이미 집계한 값은 보존합니다.

## 환경 변수

`.env.example`을 `.env.local`로 복사해 값을 채웁니다(Phase 3부터 사용). 자격증명은 서버에서만 읽으며 `NEXT_PUBLIC_` 접두사를 쓰지 않습니다.
화면에는 설정 여부와 고정 마스크(`••••••••`)만 표시합니다.

## 구조

```text
db/migrations/001_init.sql   # SQLite 스키마 (SPEC 2.1 + event_version)
src/domain/                  # 타입, KST 기간, 금액(micros), 목표/burn, 비용 배분, 집계 (순수 함수)
src/server/db/               # 연결(WAL, busy_timeout), 마이그레이션, repository
src/server/usage/            # dashboard / provider / settings 서비스 (API와 SSR이 공유)
src/server/sync/             # 스트림 카탈로그·상태, mutex, sync / 연결 test 실행기
src/server/adapters/         # official(Phase 3) · local(Phase 2) 계약 인터페이스
src/server/mock/             # Demo 합성 데이터
src/app/                     # 페이지와 API Route Handlers
src/components/              # 화면 컴포넌트 (SPEC 2.7)
tests/                       # Vitest (임시 DB, 고정 시계, 코드로 만든 fixture)
```

## 보안 메모

- 서버는 `127.0.0.1`에만 바인딩합니다. 모든 API는 loopback `Host`만 허용하고, 변경 요청(PATCH/POST)은 `Origin`이 요청한 scheme·host·port와 정확히 일치해야 합니다(`Origin`이 없어도 거절).
- 오류 응답은 코드별로 고정된 한국어 문구만 담습니다. 원격 응답 원문, 절대경로, 키는 포함하지 않습니다.
- `data/`(SQLite), `.env*`(`.env.example` 제외), 로그 샘플은 Git에서 제외합니다.
