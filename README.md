# AI Usage Dashboard (HOW_TO_USE_TOKEN)

Gemini · Claude · GPT 사용량을 **KST(Asia/Seoul)** 기준으로 집계·모니터링하는 Next.js 대시보드입니다.
단일 사용자용 Windows 로컬 모드(V1 완료)와 Vercel + Turso(libSQL) 기반 클라우드 실시간 웹·모바일 모니터링 및 Google Antigravity 파서 확장(V2 진행 중)을 지원합니다.

> 소비자 웹 구독(ChatGPT Plus/Pro, Claude Pro/Max, Gemini Advanced)의 쿠키·세션·비공개 OAuth는 사용하지 않습니다.
> 데이터 소스는 **(A) 공식 개발자 API**, **(B) 로컬 CLI/IDE 세션 로그 4종**, **(C) 데모 합성 데이터**뿐입니다.

---

## 협업자 필독 문서 가이드

처음 합류한 협업자나 AI 에이전트(Claude Code · GPT Codex · Antigravity)는 아래 순서로 문서를 확인해 주세요.

1. **[`docs/COLLABORATION_HANDOFF.md`](docs/COLLABORATION_HANDOFF.md)** — **[최우선 필독]** 전체 진행 이력, 브랜치별 현재 상태, API 키·도메인·보안 주의사항, 남은 작업 체크리스트
2. **[`AGENTS.md`](AGENTS.md)** — 협업 역할 분담 및 절대 수정 금지 불변 조건(Hard Constraints)
3. **[`docs/RESEARCH_FACTS.md`](docs/RESEARCH_FACTS.md)** — 3사 공식 API 스펙 및 로컬 로그 스키마 1차 출처 검증 기록
4. **[`docs/SPEC.md`](docs/SPEC.md)** — V1(Phase 1~3) 완료 명세
5. **[`docs/SPEC_V2.md`](docs/SPEC_V2.md)** — V2(Phase 4~5: Antigravity 파서 · Turso · Vercel Cloud · PC 동기화 에이전트) 최종 구현 명세

---

## 브랜치 안내

| 브랜치 | 상태 | 설명 |
| --- | --- | --- |
| **`main`** | **안정 (V1 완료)** | Phase 1~3 전체 구현 및 15개 테스트 스위트(182개 테스트) 100% 통과 버전. 로컬 즉시 실행용 기준선 |
| **`feat/v2-phase4-wip`** *(현재 브랜치)* | **작업 진행 중 (WIP)** | V2 Phase 4 본체(`src/`, `db/migrations/002_auth_leases_staging.sql`, `scripts/db-migrate.ts`) 구현 완료 (`src/` 타입체크·ESLint 에러 0건). 기존 Vitest 테스트 파일의 `async/await` 전환 작업 진행 중 |

---

## 진행 단계

| Phase | 범위 | 상태 |
| --- | --- | --- |
| 1 | SQLite 마이그레이션, KST 기간·목표·burn-rate·비용 배분, Demo 서비스, API 라우트, 3개 화면 | **완료** (`main`) |
| 2 | 로컬 CLI 파서 3종(Claude Code / Codex CLI / Gemini CLI), 증분 동기화 | **완료** (`main`) |
| 3 | 공식 API 수집기(OpenAI / Anthropic / Google Cloud Monitoring), 부분 실패 복구 | **완료** (`main`) |
| 4 | Google Antigravity 로컬 파서, `@libsql/client`(로컬 SQLite & 원격 Turso) 비동기 전환, Cloud 패스워드·세션 인증, DB 분산 리스 | **본체 구현 완료 / 테스트 비동기 전환 중** (`feat/v2-phase4-wip`) |
| 5 | PC 백그라운드 동기화 에이전트(`npm run agent`), `/api/ingest`, Cron `/api/cron/official-sync`, 활성 탭 15초 실시간 폴링 | **대기** ([`docs/SPEC_V2.md`](docs/SPEC_V2.md) §2.5~§2.7 명세 확정) |

---

## 요구 사항 및 로컬 실행

- **Node.js 24 LTS**, **npm 11**

```powershell
npm ci
npm run db:migrate # V2: 로컬 SQLite 또는 원격 Turso에 001/002 마이그레이션 적용
npm run dev        # http://127.0.0.1:3000 (로컬 모드 loopback 바인딩)
```

- API 키나 로그 폴더 설정 없이도 `/`, `/providers/[provider]`, `/settings` 화면이 동작하며, `/settings`에서 **데모 모드**를 켜면 최근 35일 합성 데이터로 UI를 즉시 확인할 수 있습니다(실제 DB 미기록).
- `APP_MODE=cloud` 환경에서는 `/login` 패스워드 인증 및 서버 측 캐시 격리가 적용됩니다.

## 검증 명령

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

> **참고 (`feat/v2-phase4-wip` 브랜치 현재 상태)**:
> `src/` 및 `scripts/` 코드는 `tsc --noEmit` 에러가 0건이나, `tests/` 내 기존 동기식 테스트 파일 12종을 비동기(`await makeContext()`, `await repo.*`)로 전환하는 작업이 남아 있습니다. 자세한 이어받기 가이드는 [`docs/COLLABORATION_HANDOFF.md`](docs/COLLABORATION_HANDOFF.md) §5.1을 참고하세요.

---

## 데이터 수집 범위 요약

### 1. 로컬 CLI / IDE 로그 (4개 스트림)

기본 루트는 `%USERPROFILE%\.claude`, `.codex`, `.gemini`이며 `/settings`에서 변경할 수 있습니다. 프롬프트·응답·사고 과정 원문은 절대 저장하거나 전송하지 않으며 토큰 수치와 해시 식별자만 추출합니다.

| 스트림 | 대상 경로 | 집계 방식 |
| --- | --- | --- |
| `claude_transcript` | `.claude/projects/**/*.jsonl` | `message.id`당 1행. 스트리밍 조각은 완료 후보 하나로 병합 |
| `codex_rollout` | `.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 누적 `total_token_usage`의 증분(delta) 기록, 세션별 대표 파일 선택 |
| `gemini_chat` | `.gemini/tmp/*/chats/session-*.json(l)` | 메시지 ID당 1행 (`$patch`·`$rewindTo` 시 기존 소비량 보존) |
| `antigravity_transcript` *(V2 추가)* | `.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` | 완료된 모델 응답(`PLANNER_RESPONSE`, `DONE`)의 `step_index`당 1행 (`transcript_full.jsonl` 및 `chunks/` 제외) |

### 2. 공식 개발자 API (3개 제공사)

`.env.example`을 `.env.local`로 복사해 키를 설정합니다. 동기화 시 최근 35일(KST)을 다시 받아 정산 보정을 반영하며, 실패 시 기존 데이터를 유지하고 `stale`로 표시합니다.

| 제공사 | 필요 자격증명 | 엔드포인트 및 특징 |
| --- | --- | --- |
| OpenAI | `OPENAI_ADMIN_KEY` (`sk-admin-...`, `api.usage.read` 권한 필수) | `organization/usage/completions` (1h) · `organization/costs` (1d, KST에 15h/9h 비례 추정 배분) |
| Anthropic | `ANTHROPIC_ADMIN_KEY` (`sk-ant-admin...`, Organization 계정 전용) | `organizations/analytics/usage` · `cost` (1h, 개인 계정은 미발급이 정상 — 공란 시 비활성 처리) |
| Google | `GOOGLE_APPLICATION_CREDENTIALS` + `GCP_PROJECT_ID` (`monitoring.viewer`) | Cloud Monitoring `timeSeries.list` (Vertex AI 토큰·호출 수 / Gemini Developer API 요청 수) |

---

## 디렉터리 구조

```text
db/migrations/               # 001_init.sql (V1), 002_auth_leases_staging.sql (V2)
docs/                        # SPEC(V1/V2), RESEARCH_FACTS, COLLABORATION_HANDOFF
scripts/db-migrate.ts        # 로컬 SQLite / 원격 Turso 공용 마이그레이션 CLI
src/domain/                  # KST 기간, 금액(micros), 목표/burn-rate, 비용 배분, 집계 순수 함수
src/server/auth/             # V2 Cloud 모드 패스워드 검증(scrypt), 세션 쿠키, 레이트 리밋
src/server/db/               # @libsql/client 연결, 마이그레이터, 비동기 repository
src/server/sync/             # 스트림 상태 판정, DB 분산 리스(lease), 로컬·공식 동기화 실행기
src/server/adapters/         # local(Claude/Codex/Gemini/Antigravity) · official(OpenAI/Anthropic/Google)
src/server/usage/            # 대시보드·제공사·설정 조회 서비스
src/app/                     # Next.js App Router 페이지 및 API Route Handlers
src/components/              # UI 컴포넌트
tests/                       # Vitest 단위·통합·보안 경계 테스트
```

## 보안 레드라인

- `.env.local`, 서비스 계정 JSON(`*credentials*.json`, `*-service-account*.json`), 로컬 DB(`data/`, `*.db*`), 실제 대화 로그 샘플은 절대 Git에 커밋하지 않습니다.
- 자격증명은 서버 환경변수에서만 읽으며 `NEXT_PUBLIC_` 접두사를 사용하지 않습니다. 오류 응답에는 고정된 한국어 코드 문구만 반환합니다.
