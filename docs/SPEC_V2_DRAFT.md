# SPEC_V2_DRAFT.md — 실시간 클라우드 웹 대시보드 확장 초안 (Vercel + Turso)

> 본 문서는 V1(Windows 로컬 전용)을 유지하면서, **어디서나(스마트폰·외부 PC) `https://` 웹 주소로 접속해 실시간으로 사용량을 확인**할 수 있도록 확장하는 V2 설계 초안입니다. GPT Codex가 검토·구체화하여 `docs/SPEC_V2.md`로 확정합니다.

---

## 1. 기술 검증 결론 (`1차 출처 기준`)

1. **Vercel Serverless 파일시스템 제약 (`[공식 지원]`)**:
   * Vercel 배포 환경은 요청 간 로컬 파일(`data/usage.db`)이 유지되지 않는 읽기 전용/임시 환경이며, Hobby(무료) 플랜 함수 최대 실행 시간은 300초, 내장 Cron은 일 1회로 제한됨.
2. **Turso (`@libsql/client`) 채택 근거 (`[공식 지원]` / `[권장 설계]`)**:
   * 클라우드 SQLite(libSQL) 서비스인 Turso는 무료 플랜(5 GB, 월 5억 읽기 / 1,000만 쓰기)을 제공하며 HTTP 기반으로 Vercel Serverless에서 즉시 동작함.
   * 기존 V1의 SQLite 스키마(`STRICT`, `GENERATED ALWAYS AS ... STORED` 등)를 그대로 재사용하면서 로컬 모드(`file:data/usage.db`)와 클라우드 모드(`libsql://...`)를 단일 드라이버로 통합 가능.
3. **GCP 인증 방식 보완 (`[공식 지원]`)**:
   * Vercel 환경에서는 로컬 JSON 키 파일 경로(`GOOGLE_APPLICATION_CREDENTIALS`) 대신 환경변수 문자열(`GCP_SERVICE_ACCOUNT_JSON`) 파싱을 지원해야 함.
4. **Google Antigravity 로컬 트랜스크립트 누락 원인 및 실측 스펙 (`[실측 검증 완료]`)**:
   * **원인**: V1 `geminiParser`는 터미널용 Gemini CLI 경로(`%USERPROFILE%\.gemini\tmp\*\chats\session-*.json*`)만 탐색하도록 구현되어, 같은 `.gemini` 루트 아래에 저장되는 **Google Antigravity IDE/앱**의 토큰 로그를 읽지 못했음.
   * **실측 경로**: `%USERPROFILE%\.gemini\antigravity\brain\<conversationId>\.system_generated\logs\transcript.jsonl`
     * 주의: 같은 폴더의 `transcript_full.jsonl` 및 `chunks/`는 동일 스텝이 중복 기록되므로 **반드시 `transcript.jsonl` 파일만** 스캔해야 함.
   * **실측 레코드 스키마** (`2026-11-27` 실제 로그 57개 턴 전수 확인):
     * 대상 조건: `source === "MODEL"` 및 `type === "PLANNER_RESPONSE"` (또는 정수 `input_tokens`/`output_tokens` 보유 완료 레코드, `status === "DONE"`).
     * 고유 식별자: 폴더명의 `<conversationId>` + 레코드의 정수 `step_index` → 행 ID `sha256([1, 'gemini', 'antigravity', conversationId, step_index])`, 세션 키 `sha256([1, 'gemini', 'antigravity', conversationId])`.
     * 시각 및 모델: `created_at` (RFC 3339 ISO 문자열, 예: `"2026-11-27T03:05:03Z"`), `model` (예: `"gemini-4-carbon-medium"`).
     * 토큰 매핑 (실측 결과 `input_tokens`와 `cache_read_tokens`는 서로 배타적임이 확인됨):
       * `input_uncached = input_tokens`
       * `input_cached = cache_read_tokens ?? 0`
       * `input_cache_write = null`
       * `output_visible = null`, `output_unclassified = output_tokens`, `reasoning = null`
       * `tokens_total = input_tokens + (cache_read_tokens ?? 0) + output_tokens`
       * `request_count = 1`
     * 프라이버시: `content`, `thinking`, `tool_calls` 필드는 파싱 시 즉시 폐기하고 절대 저장·전송하지 않음.

---

## 2. V2 핵심 아키텍처 변경점 (4대 요소)

```text
[내 PC: .claude / .codex / .gemini 폴더]
       │ (파일 변경 실시간 감지 — 프롬프트 원문 제외, 정규화 숫자만 추출)
       ▼ HTTPS POST /api/ingest (Authorization: Bearer $INGEST_SECRET)
[Vercel Next.js 서버 (https://...vercel.app)] ◄──► [Turso Cloud SQLite DB]
       │                                            ▲
       ├── 공식 API 수집 (OpenAI / Claude / GCP) ────┘
       ▼
[스마트폰 / 외부 PC 브라우저]
  - /login 패스코드 인증 (HttpOnly Secure 서명 쿠키)
  - 15초 주기 실시간 자동 갱신 (Live Polling + 일시정지 토글)
```

### 2.1 DB 계층 전환 (`@libsql/client` 비동기 통합)
* `DATABASE_URL`(`file:data/usage.db` 기본값 또는 `libsql://...`) 및 `DATABASE_AUTH_TOKEN` 환경변수 도입.
* 기존 `src/domain/*` 순수 집계 함수는 100% 그대로 유지하고, `src/server/db/*` 및 서비스 호출부만 `async/await` 기반으로 전환.

### 2.2 배포 환경 접근 제어 (`/login` + 세션 쿠키)
* **Local 모드** (`DEPLOYMENT_MODE=local`, 기본값): 기존 V1과 동일하게 `127.0.0.1` loopback 무인증 동작.
* **Cloud 모드** (`DEPLOYMENT_MODE=cloud`):
  * 모든 페이지(`/`, `/providers/*`, `/settings`)와 읽기/쓰기 API는 유효한 서명 세션 쿠키(`aud_session`, `HMAC-SHA256` with `AUTH_SECRET`, `HttpOnly`, `Secure`, `SameSite=Lax`)가 없으면 `/login`(API는 `401 UNAUTHORIZED`)으로 차단.
  * `/login`에서 `DASHBOARD_PASSWORD`와 타이밍 안전 비교(`timingSafeEqual`) 통과 시 쿠키 발급 (무차별 대입 방어용 지연/제한 포함).
  * 변경 요청(`PATCH`/`POST`)은 배포된 자체 Origin(`Host` 일치) 검증 유지.
  * Cloud 모드의 `/settings`에서는 서버 로컬 경로 입력폼(`LogRootsForm`)을 비활성/숨김 처리하고 로컬 에이전트 마지막 푸시 시각을 표시.

### 2.3 내 PC → 클라우드 실시간 푸시 에이전트 (`npm run agent`)
* **신규 엔드포인트 `POST /api/ingest`**:
  * 인증: `Authorization: Bearer $INGEST_SECRET` (`timingSafeEqual` 검증, 브라우저 쿠키와 분리된 머신 전용 토큰).
  * 입력: V1 로컬 파서(`claude`, `codex`, `gemini`)가 이미 정규화한 `NormalizedRow[]` 배치(프롬프트·경로·원본 세션 ID 일절 미포함) + 스트림 상태 요약.
  * 동작: Turso DB에 멱등 `INSERT ... ON CONFLICT(id) DO UPDATE`(기존 `mergeWithDb` 랭크 병합 동일 적용) 수행.
* **신규 로컬 데몬 스크립트 (`scripts/local-push-agent.ts`)**:
  * 내 PC에서 `npm run agent`로 실행해 두면 `.claude`, `.codex`, `.gemini` 디렉터리를 감시(초기 1회 증분 스캔 + `fs.watch`/폴링 디바운스 5초)하여 변경된 사용량 행만 `INGEST_TARGET_URL`(`https://...vercel.app/api/ingest`)로 즉시 전송.
  * 네트워크 일시 실패 시 로컬 체크포인트를 전진시키지 않아 다음 주기에 자동 재전송(유실 0 보장).

### 2.4 실시간 웹 화면 갱신 & 원격 Cron 지원
* **실시간 폴링 UI**: 대시보드(`/`)와 상세(`/providers/[provider]`) 상단에 `실시간 갱신 (15초)` 상태 표시 및 켜기/끄기 토글 추가 (`document.visibilityState === 'visible'`일 때만 폴링하여 무료 DB 읽기 쿼터 절약).
* **공식 API 자동 동기화 훅 (`GET/POST /api/cron/sync`)**:
  * `Authorization: Bearer $CRON_SECRET` 헤더 검증 시 공식 API 동기화 실행 (Vercel 일일 Cron 또는 GitHub Actions 1시간 주기 스케줄러 연동용).

---

## 3. GPT Codex에게 요청하는 V2 명세 확정 항목 (`docs/SPEC_V2.md`)
1. `@libsql/client` 전환 시 트랜잭션(`db.batch` / interactive transaction) 및 동시성(분산 환경에서 프로세스 메모리 mutex 대체/보완 규칙) 확정.
2. `/api/login`, `/api/logout`, `/api/ingest`, `/api/cron/sync`의 정확한 요청/응답 Zod 스키마, 페이로드 크기 상한, 에러 코드 정의.
3. 로컬 푸시 에이전트(`npm run agent`)의 로컬 상태 파일(`data/agent-checkpoints.db`)과 원격 Turso DB 간의 멱등성·재시도 규격.
4. **Google Antigravity 로컬 로그 파서 통합**: 기존 Gemini 로컬 수집을 확장하거나 별도 스트림(`antigravity_transcript`)으로 추가하여 `%USERPROFILE%\.gemini\antigravity\brain\<conversationId>\.system_generated\logs\transcript.jsonl`의 토큰을 로컬 동기화 및 클라우드 푸시 에이전트 양쪽에서 모두 수집하도록 명세 확정 (`scanner.ts` 복수 하위 루트 `tmp/` 및 `antigravity/brain/` 지원 포함).
5. V1 기존 테스트(15개 스위트) 보존 및 V2 추가 Milestone(Phase 4: Antigravity 파서 추가 + libSQL 전환 + 로그인 인증 / Phase 5: 실시간 Ingest API + 로컬 푸시 에이전트 + UI 자동 폴링) 분할.
