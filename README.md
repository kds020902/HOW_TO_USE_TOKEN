# AI Usage Dashboard (HOW_TO_USE_TOKEN)

Gemini · Claude · GPT 사용량을 **KST(Asia/Seoul)** 기준으로 집계·모니터링하는 Next.js 대시보드입니다.
현재 **`main` 브랜치는 즉시 실행 가능한 V1(Windows 로컬 모드) 완성 버전**이며, Google Antigravity 로컬 파서와 Vercel + Turso 기반 클라우드 실시간 웹·모바일 확장(V2)이 **`feat/v2-phase4-wip` 브랜치**에서 진행 중입니다.

> 소비자 웹 구독(ChatGPT Plus/Pro, Claude Pro/Max, Gemini Advanced)의 쿠키·세션·비공개 OAuth는 사용하지 않습니다.
> 데이터 소스는 **(A) 공식 개발자 API**, **(B) 로컬 CLI/IDE 세션 로그**, **(C) 데모 합성 데이터**뿐입니다.

---

## 협업자 필독 문서 가이드

처음 합류한 협업자나 AI 에이전트(Claude Code · GPT Codex · Antigravity)는 작업 전 아래 순서로 문서를 확인해 주세요.

1. **[`docs/COLLABORATION_HANDOFF.md`](docs/COLLABORATION_HANDOFF.md)** — **[최우선 필독]** 그동안의 리서치·구현 이력, 브랜치별 현재 상태, API 키 발급 주의사항, 도메인·보안 불변 규칙, 남은 작업 로드맵
2. **[`AGENTS.md`](AGENTS.md)** — 협업 역할 분담 및 절대 수정 금지 불변 조건(Hard Constraints)
3. **[`docs/RESEARCH_FACTS.md`](docs/RESEARCH_FACTS.md)** — OpenAI · Anthropic · Google 공식 API 및 로컬 로그 스키마 1차 출처 검증 기록
4. **[`docs/SPEC.md`](docs/SPEC.md)** — V1(Phase 1~3) 완료 구현 명세
5. **[`docs/SPEC_V2.md`](docs/SPEC_V2.md)** — V2(Phase 4~5: Antigravity 파서 · Turso · Vercel Cloud · PC 동기화 에이전트) 최종 구현 명세
6. **[`docs/SPEC_V2_DRAFT.md`](docs/SPEC_V2_DRAFT.md)** — V2 설계 초안 및 Antigravity 로컬 로그 실측 근거

---

## 브랜치 안내

| 브랜치 | 상태 | 용도 및 특징 |
| --- | --- | --- |
| **`main`** *(기본 브랜치)* | **안정 (V1 완료)** | Phase 1~3 전체 구현 완료 및 15개 테스트 스위트(182개 테스트) 통과 버전. 로컬 즉시 실행 기준선 |
| **`feat/v2-phase4-wip`** | **작업 진행 중 (V2 WIP)** | V2 Phase 4 본체(Antigravity 파서, `@libsql/client` 전환, `002` 마이그레이션, Cloud 인증·분산 리스) 구현 완료(`src/` 타입체크 0 에러). 기존 테스트 파일 비동기(`async/await`) 전환 진행 중 |

---

## 전체 진행 단계

| Phase | 범위 | 상태 | 대상 브랜치 |
| --- | --- | --- | --- |
| 1 | SQLite 마이그레이션, KST 기간·목표·burn-rate·비용 배분, Demo 서비스, API 라우트, 3개 화면 | **완료** | `main` |
| 2 | 로컬 CLI 파서 3종(Claude Code / Codex CLI / Gemini CLI), 증분 동기화 | **완료** | `main` |
| 3 | 공식 API 수집기(OpenAI / Anthropic / Google Cloud Monitoring), 부분 실패 복구 | **완료** | `main` |
| 4 | Google Antigravity 로컬 파서, `@libsql/client`(SQLite & Turso) 전환, Cloud 패스워드·세션 인증, 분산 리스 | **본체 완료 / 테스트 전환 중** | `feat/v2-phase4-wip` |
| 5 | PC 백그라운드 동기화 에이전트(`npm run agent`), `/api/ingest`, Cron `/api/cron/official-sync`, 15초 실시간 폴링 | **대기** ([`docs/SPEC_V2.md`](docs/SPEC_V2.md) 확정) | 차기 작업 |

---

## 요구 사항 및 실행 (`main` V1 기준)

- **Node.js 24 LTS**, **npm 11** (Windows x64 기준 `better-sqlite3` prebuilt 바이너리 사용)

```powershell
npm ci
npm run dev        # http://127.0.0.1:3000 (loopback 전용 바인딩)
```

키나 로그 폴더 설정 없이도 세 페이지(`/`, `/providers/[provider]`, `/settings`)가 동작합니다.
`/settings`에서 **데모 모드**를 켜면 요청 시각 기준 최근 35일 분량의 합성 데이터와 고정 목표로 화면을 확인할 수 있습니다(실제 DB 미기록).

## 검증 (`main` V1 기준)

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
| `tests/adapters/official/openai-adapter.test.ts` | URL·인증·`group_by`·1h/1d·범위 경계, 페이지, epoch 검증, `$1.25` → 1,250,000 micros, 비용 KST 추정 배지 |
| `tests/adapters/official/anthropic-adapter.test.ts` | version·beta 헤더, x-api-key, flat schema, TTL 합산, fractional cents `41280` → 412.80 USD, 410 cursor 재시작, 24h 지연, beta 거절 시 기존 데이터 보존 |
| `tests/adapters/official/google-monitoring.test.ts` | ADC read-only scope, FULL·ALIGN_SUM, endTime 매핑, int64, series 중복 제거·region 합산, publisher 필터, Developer 요청·input quota |
| `tests/adapters/official/official-sync.integration.test.ts` | 실패 8종(페이지 오류·401·403·429·5xx·timeout·oversize·반복 cursor) 후 행·coverage 보존, 빈 스냅샷 교체, 제공사 격리, 재시도 상한, alias 전환 |
| `tests/routes/secret-boundary.test.tsx` | 합성 키·Authorization·GCP private key·upstream 원문이 HTML/API/DB/로그에 없음, 교차 origin 403, 클라이언트 코드 env 미접근 |

---

## 공식 API 동기화 (Phase 3)

`.env.example`을 `.env.local`로 복사해 자격증명을 넣고 `/settings`에서 연결 테스트와 수동 동기화를 실행합니다. 동기화할 때마다 최근 35일(KST)을 다시 받아 소급 정정을 반영합니다.

| 제공사 | 엔드포인트 | 저장 단위 | 지연 정책 및 주의사항 |
| --- | --- | --- | --- |
| OpenAI | `organization/usage/completions` (1h, 모델별) · `organization/costs` (1d) | 시간별 사용량, UTC 일 비용(모델 미배정) | `sk-admin-...` Admin Key(`api.usage.read`) 필수. 사용량은 조회 종료 2시간 전까지, 비용은 마감된 UTC 날짜만 KST에 15h/9h 비례 배분 |
| Anthropic | `organizations/analytics/usage` · `cost` (1h, 모델별, beta 헤더) | 시간별 사용량·비용(센트 분수 → USD) | Organization 계정 전용 `sk-ant-admin...` 키 필요 (개인 계정은 공란 유지가 정상). 최근 24시간은 정산 지연 가능 |
| Google | Cloud Monitoring `timeSeries.list` (ADC, `monitoring.read`) | Vertex 모델별 토큰·호출 수 / Developer 요청 수(+선택 입력 quota) | 서비스 계정 JSON 경로 + `GCP_PROJECT_ID` 필요 (`roles/monitoring.viewer`). 조회 종료 1시간 전까지 집계, 비용 미제공 |

## 로컬 CLI 동기화 (Phase 2 · V2에서 Antigravity 확장)

`/settings`의 **수동 동기화**를 누를 때만 로그를 읽습니다. 기본 root는 `%USERPROFILE%\.claude`, `.codex`, `.gemini`이며 화면에서 다른 절대경로로 바꿀 수 있습니다.

| 도구 | 대상 파일 | 집계 방식 |
| --- | --- | --- |
| Claude Code | `projects/**/*.jsonl` | `message.id`당 한 행. 스트리밍 중간 기록은 완료 후보 하나로 합칩니다 |
| Codex CLI | `sessions/YYYY/MM/DD/rollout-*.jsonl` | 누적 `total_token_usage`의 증분(delta)만 기록. 세션별 대표 파일 하나만 읽습니다 |
| Gemini CLI | `tmp/*/chats/session-*.json(l)`, `chats/agents/**` | 메시지 ID당 한 행. `$patch`·`$rewindTo`가 있어도 이미 소비한 양은 되돌리지 않습니다 |
| Google Antigravity *(V2 `feat/v2-phase4-wip` 구현됨)* | `antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` | 완료된 모델 응답(`PLANNER_RESPONSE`, `DONE`)의 `step_index`당 한 행 (`transcript_full.jsonl` 제외) |

- 프롬프트·응답·도구 입출력은 저장하지 않으며 세션은 해시로만 식별합니다.
- 로그 파일이나 폴더가 사라져도 이미 집계한 값은 보존합니다.

## 구조 (`main` 기준)

```text
db/migrations/001_init.sql   # SQLite 스키마 (SPEC 2.1 + event_version)
docs/                        # 협업 인수인계서(COLLABORATION_HANDOFF), SPEC(V1/V2), RESEARCH_FACTS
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

- 로컬 모드 서버는 `127.0.0.1`에만 바인딩합니다. 모든 API는 loopback `Host`만 허용하고, 변경 요청(PATCH/POST)은 `Origin`이 요청한 scheme·host·port와 정확히 일치해야 합니다(`Origin`이 없어도 거절).
- 오류 응답은 코드별로 고정된 한국어 문구만 담습니다. 원격 응답 원문, 절대경로, 키는 포함하지 않습니다.
- `data/`(SQLite), `.env*`(`.env.example` 제외), 서비스 계정 JSON, 로그 샘플은 Git에서 제외합니다.
