# COLLABORATION_HANDOFF.md — 프로젝트 진행 내역 및 협업자 인수인계 가이드

> **최종 업데이트**: 2026-12-02  
> **저장소**: `https://github.com/kds020902/HOW_TO_USE_TOKEN`  
> **목적**: 본 문서는 프로젝트 초기 리서치·설계·구현·검증 전 과정과 현재 코드 상태, 그리고 **향후 합류할 협업자(개발자 및 AI 에이전트)가 반드시 알아야 할 규칙과 다음 작업 순서**를 정리한 종합 인수인계서입니다.

---

## 1. 프로젝트 개요 (What We Are Building)

**AI Usage Dashboard (`HOW_TO_USE_TOKEN`)**는 **Google Gemini · Anthropic Claude · OpenAI GPT** 3사의 토큰 사용량(일간·주간·월간), 사용자 지정 목표 대비 **잔여 할당량(%)**, 그리고 **주간 소진 속도(Burn-rate 예측)**를 한국 시간(**KST, `Asia/Seoul`**) 기준으로 한눈에 확인하는 대시보드 웹 애플리케이션입니다.

* **메인 화면 (`/`)**: 3사 통합 토큰·비용 요약 KPI, 통합 잔여율 게이지, 제공사별 요약 카드 3종, KST 일별 추이 스택 차트, 주간 한도 초과 위험(Burn-rate) 알림
* **상세 화면 (`/providers/[provider]`)**: 하위 모델별 사용량·요청 비중, 토큰 성격 분해(`Uncached Input` / `Cached Input` / `Cache Write` / `Visible Output` / `Reasoning`), 캐시 효율(%), 24시간·요일별 사용 패턴, 커서 페이지네이션 원본 테이블
* **설정 화면 (`/settings`)**: 공식 API 연결 상태 및 테스트, 로컬 로그 경로 감지 및 수동 동기화, 일/주/월 목표 한도(토큰·USD) 설정, 실시간 데이터가 없을 때 UI를 시연할 수 있는 **Demo 모드** 스위치

---

## 2. 지금까지 진행한 내역 및 핵심 의사결정 (History & Decisions)

본 프로젝트는 **사용자(최종 의사결정)**를 중심으로 3개의 AI가 역할을 엄격히 분리하여 진행했습니다.
* **Google Antigravity (기술 리서처 & 독립 검증)**: 1차 공식 문서 스펙 검증, 로컬 로그 구조 실측, 명세 모순 패치, 테스트·빌드·시크릿 유출 독립 감사
* **GPT Codex (명세 설계 & 교차검증)**: 엣지 케이스·트랜잭션·스키마 설계 및 `docs/SPEC.md`(V1), `docs/SPEC_V2.md`(V2) 확정
* **Claude Code (주 개발자)**: 명세 기반 Next.js 풀스택 코드 및 Vitest 통합 테스트 구현

### 2.1 왜 "AI 계정 OAuth 로그인" 대신 "공식 Admin API + 로컬 로그 하이브리드"인가? (`1차 출처 검증 완료`)
초기 아이디어는 *"각 LLM 계정을 OAuth로 로그인해 웹+앱+모바일 전체 사용량과 구독 잔여량을 불러오는 것"*이었으나, 공식 정책 검증 결과 다음과 같은 이유로 현재의 **하이브리드 구조**로 확정했습니다.

1. **소비자 구독 조회용 공식 API 부재**: OpenAI(ChatGPT Plus/Pro), Anthropic(Claude Pro/Max), Google(Gemini AI Pro/Ultra) 3사 모두 개인 구독 계정의 웹·모바일 대화 토큰이나 잔여 한도(%)를 외부 서드파티 웹에 내려주는 공식 Public API를 제공하지 않습니다. (`Sign in with ChatGPT` OAuth 역시 외부 앱의 모델 호출 권한만 위임할 뿐 기존 웹·모바일 사용 내역 접근은 차단됨)
2. **계정 정지(Ban) 리스크 차단**: 브라우저 세션 쿠키나 내부 비공개 API를 스크래핑하는 방식은 각 사 이용약관(ToS) 위반이며 유료 구독 계정 정지 사유가 됩니다.
3. **합법적·안정적 2트랙 수집 채택**:
   * **트랙 A — 공식 개발자 모니터링 API**: 앱/캡스톤 개발용 종량제 API 토큰 및 USD 과금액 조회 (`OpenAI Organization Usage/Costs API`, `Anthropic Usage & Cost Analytics Beta API`, `Google Cloud Monitoring API`)
   * **트랙 B — 로컬 코딩 에이전트 세션 로그**: 정액 구독(Max/Pro 등) 하에서 실제 토큰 소모의 대부분을 차지하는 로컬 코딩 도구의 기록 파일(`JSONL`/`JSON`) 증분 파싱

### 2.2 Antigravity 리서치 및 독립 검증으로 해결한 주요 기술 이슈
협업 중 다음 핵심 결함들을 사전에 발견하여 명세와 코드에 반영했습니다.

1. **USD 목표 조회 스코프 충돌 해결 (`V1`)**: DB 제약상 USD 목표는 `source_scope='official_api'`로만 저장되므로, 화면 필터가 `all`일 때도 `official_api` 키로 USD 목표를 조회하도록 고정하고 Gemini USD 목표 설정을 DB `CHECK` 제약으로 차단함.
2. **Anthropic 24h 정산 지연과 당일(`today`) 목표 분리 (`V1`)**: `now - 24h`를 관측 기준(`asOfUtc`)으로 삼으면 KST 오늘(`00:00` 이후) 데이터가 항상 배제되어 일간 잔여율이 하루 종일 `insufficient_data`에 빠지는 문제를 해결하기 위해 `asOfUtc`(관측 기준)와 `completeUntilUtc`(24h 확정 워터마크, `partial` 배지 표시용)를 분리함.
3. **OpenAI `uncached` 입력 토큰 복원 (`V1`)**: `input_uncached_tokens` 필드를 우선 사용하고, `input_cache_write_tokens`가 생략되는 일반 모델에서도 `input_tokens - input_cached_tokens`로 정확히 계산되도록 보정함.
4. **Google Antigravity 토큰 미표시 원인 규명 및 스펙 확립 (`V2`)**:
   * V1은 터미널용 Gemini CLI(`.gemini/tmp/*/chats/session-*.json*`)만 탐색하여 Google Antigravity IDE/앱 로그가 누락되었음을 확인함.
   * 실제 로컬 로그 57~263개 턴을 실측하여 **`.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl`** 경로와 레코드 구조(`source='MODEL'`, `type='PLANNER_RESPONSE'`, `status='DONE'`, `input_tokens`와 `cache_read_tokens`의 상호 배타성) 및 중복 파일(`transcript_full.jsonl`, `chunks/`) 제외 규칙을 확립함.
5. **Anthropic 과거 빈 주간 `data_refreshed_at: null` 과잉 실패 방지 (`V2`)**: 35일 조회 중 활동이 0건이었던 과거 7일 chunk에서 `null`이 반환되더라도 유효한 최근 chunk 데이터가 있으면 전체 동기화를 실패시키지 않도록 보정함.

---

## 3. 현재 브랜치 구성 및 구현 진행 상태 (Current Status)

협업자가 언제 클론하더라도 **즉시 실행 가능한 안정 버전**과 **진행 중인 클라우드 확장 작업본**을 모두 안전하게 다룰 수 있도록 브랜치를 분리해 두었습니다.

| 브랜치 | 상태 | 포함 범위 및 설명 |
| :--- | :--- | :--- |
| **`main`** | **✅ 안정 (실행·테스트 완료)** | **V1 전체 완성본** (Phase 1~3, 15개 스위트 182개 테스트 완비) + **V2 전체 설계·인수인계 문서 세트** |
| **`feat/v2-phase4-wip`** | **🚧 작업 진행 중 (WIP)** | **V2 Phase 4 본체(`src/`) 구현 완료본** (`antigravity` 파서, `@libsql/client` 전환, Cloud `/login` 인증, `002` 스키마) — **기존 테스트 `await` 이관 및 신규 테스트 마무리 필요** |

### 단계별 상세 진행 표

| 단계 | 핵심 내용 | 현재 상태 |
| :--- | :--- | :--- |
| **Phase 1** | SQLite `001` 스키마, KST 기간·목표·Burn-rate, OpenAI 15h/9h 비용 배분, Demo 모드, 3개 화면 UI | **완료 (`main`)** |
| **Phase 2** | 로컬 파서 3종(`Claude Code`, `Codex CLI`, `Gemini CLI`), 바이트 오프셋·SHA-256 증분 동기화 | **완료 (`main`)** |
| **Phase 3** | 공식 API 수집기 3종(`OpenAI`, `Anthropic`, `GCP Monitoring`), 실패 복구(`stale`), 시크릿 경계 테스트 | **완료 (`main`)** |
| **Phase 4** | **Antigravity 로컬 파서 추가** + **`@libsql/client`(Turso 호환) 비동기 DB 전환** + **Cloud `/login` 패스코드 인증** | **`src/` 구현 완료 (`feat/v2-phase4-wip`)** / **테스트 비동기 이관 진행 중** |
| **Phase 5** | `003` 스키마 + `POST /api/ingest` + 내 PC 실시간 푸시 에이전트(`npm run agent`) + 웹 15초 자동 폴링 + Cron | **명세 확정 완료 (`docs/SPEC_V2.md`) · 미구현** |

---

## 4. 협업자가 반드시 알아야 할 주의사항 (Critical Rules & Gotchas)

### 4.1 보안 및 프라이버시 절대 수칙 (Hard Red Lines)
1. **실제 비밀키·원본 로그 커밋 절대 금지**:
   * `.env.local`, GCP 서비스 계정 JSON 파일(`*credentials*.json`), 로컬 DB(`data/`, `*.db`), 실제 사용자의 `.claude`/`.codex`/`.gemini` 대화 로그 샘플은 절대 Git에 올리거나 `tests/fixtures/`에 복사하지 마세요. 모든 테스트는 코드로 생성한 합성(synthetic) 데이터만 사용합니다.
2. **서버 전용 격리 (`import 'server-only'`)**:
   * 모든 환경변수 비밀값과 DB·파일시스템 접근 코드는 `src/server/` 아래에만 두며, 클라이언트 번들에 포함되는 `NEXT_PUBLIC_` 접두사에 비밀키를 절대 넣지 마세요.
3. **비공식 웹 세션 우회 금지**:
   * 소비자용 웹 구독(ChatGPT 웹, `claude.ai` 웹 등)의 쿠키나 내부 OAuth 토큰을 가로채는 기능은 약관 위반이므로 추가하지 않습니다.

### 4.2 API 자격증명 세팅 시 자주 겪는 함정
* **OpenAI (`OPENAI_ADMIN_KEY`)**: 일반 프로젝트 키(`sk-proj-...`)나 목록에 보이는 Key ID(`key_...`)로는 사용량 API 호출이 불가능합니다(`401/403`). 반드시 [OpenAI Admin Keys](https://platform.openai.com/settings/organization/admin-keys)에서 발급한 **`sk-admin-...`** (`api.usage.read` 권한) 키와 `OPENAI_ACCOUNT_ALIAS`를 함께 설정해야 합니다.
* **Anthropic (`ANTHROPIC_ADMIN_KEY`)**: Anthropic 콘솔 정책상 **개인(Individual) 개발자 계정에는 `Admin Keys` 발급 메뉴가 표시되지 않습니다**(다중 사용자 Organization 전용). 개인 계정은 이 칸을 비워두는 것이 정상이며, Claude 앱 사용량은 로컬 파서가 수집합니다.
* **Google (`GCP_PROJECT_ID`)**: 단일 AI Studio 키(`AIza...`)로는 과거 누적 사용량 조회가 불가하므로, GCP에서 `Monitoring Viewer`(`roles/monitoring.viewer`) 역할만 부여한 서비스 계정 JSON을 사용합니다.

### 4.3 기술·도메인 구현 시 주의점
* **런타임 버전**: `Node.js >= 24` (`v24.19.0` 검증), `npm >= 11` 환경을 기준으로 합니다.
* **Windows 빌드 옵션**: Windows에서 Next.js 16 기본 Turbopack 빌드 시 네이티브 외부 패키지 junction 생성 권한 오류(`os error 5`)가 발생할 수 있으므로 V2부터는 `next build --webpack`을 기본 빌드 스크립트로 사용합니다.
* **정확한 시간대 및 금액 연산**:
  * 호스트 OS 타임존에 의존하는 `new Date().getHours()` 등을 쓰지 말고 반드시 `src/domain/kst.ts`(`tUtc + 9h` 후 `getUTC*` 사용)를 통해 KST 날짜를 계산하세요.
  * 모든 USD 금액 합산은 부동소수점 오차 방지를 위해 `src/domain/money.ts`의 **`BigInt` 마이크로 단위(`1 USD = 1,000,000 micros`, half-away-from-zero 반올림)**만 사용합니다.

---

## 5. 다음 작업을 이어서 하는 방법 (Next Steps Roadmap)

### A. 현재 안정 버전(V1)을 로컬에서 바로 실행해 보려면
```powershell
git checkout main
npm ci
npm run dev
# 브라우저에서 http://127.0.0.1:3000 접속 (/settings 에서 데모 모드 ON 또는 로컬 동기화 실행)
```

### B. V2(Antigravity 파서 + Vercel/Turso 실시간 웹 배포) 개발을 이어서 완료하려면
1. **작업 브랜치로 전환 및 패키지 동기화**:
   ```powershell
   git checkout feat/v2-phase4-wip
   npm ci
   ```
2. **Step 1 — Phase 4 마무리 (`docs/SPEC_V2.md` §4 Phase 4 기준)**:
   * `src/` 애플리케이션 코드는 이미 비동기 `@libsql/client` 및 Antigravity 파서로 전환되어 있습니다.
   * 남은 작업:
     1. `LoginForm.tsx`, `LogoutButton.tsx`의 `window.location.assign` ESLint 경고 정리
     2. `tests/fixtures/factory.ts`의 `makeContext()`가 비동기(`Promise`)로 바뀜에 따라 기존 테스트 파일(`tests/db/sqlite.integration.test.ts` 및 어댑터·라우트 테스트)에 `await` 및 libSQL 헬퍼 적용
     3. Phase 4 신규 테스트 5종(`antigravity-transcript.test.ts`, `multi-root-scanner.test.ts`, `libsql-migrations.integration.test.ts`, `deployment-auth.integration.test.ts`, `cloud-official-regressions.test.ts`) 작성 후 `npm run lint && npm run typecheck && npm test && npm run build` 전체 통과 확인
3. **Step 2 — Phase 5 구현 (`docs/SPEC_V2.md` §2.5~§2.7, §4 Phase 5 기준)**:
   * `db/migrations/003_*.sql` 추가 (`ingest_agent_state`, `ingest_stream_status`)
   * `POST /api/ingest` (배치 멱등 병합 및 Codex 세션 스테이징 교체) 및 `POST /api/cron/sync` 구현
   * 내 PC 실시간 감시·전송 데몬 `scripts/local-push-agent.ts` (`npm run agent`) 구현
   * 웹 대시보드 15초 실시간 자동 폴링(Poll Controller) UI 적용 후 `main` 브랜치로 병합(Merge)
4. **Step 3 — Turso + Vercel 실전 배포**:
   * Turso에서 무료 DB 생성 후 로컬에서 `DATABASE_URL=libsql://... DATABASE_AUTH_TOKEN=... npm run db:migrate`로 원격 스키마 초기화
   * Vercel에 GitHub 저장소 연결 후 환경변수(`DEPLOYMENT_MODE=cloud`, `DATABASE_URL`, `DATABASE_AUTH_TOKEN`, `APP_ORIGIN`, `DASHBOARD_PASSWORD`, `AUTH_SECRET`, `INGEST_AGENT_ID`, `INGEST_SECRET`) 등록 및 배포
   * 내 PC `.env.local`에 `INGEST_TARGET_URL`, `INGEST_AGENT_ID`, `INGEST_SECRET` 설정 후 `npm run agent` 실행

---

## 6. 저장소 내 핵심 문서 색인 (Document Map)

* [`AGENTS.md`](../AGENTS.md): 협업 역할 분담 및 필수 보안·집계 제약 조건 요약
* [`docs/COLLABORATION_HANDOFF.md`](COLLABORATION_HANDOFF.md): **(본 문서)** 전체 진행 히스토리, 브랜치 상태, 협업자 주의사항 및 다음 할 일
* [`docs/RESEARCH_FACTS.md`](RESEARCH_FACTS.md): 3사 공식 API 스펙 및 로컬 로그 구조 1차 출처 검증 요약본
* [`docs/SPEC.md`](SPEC.md): V1(로컬 단일 사용자 완성본, Phase 1~3) 최종 구현 명세서
* [`docs/SPEC_V2_DRAFT.md`](SPEC_V2_DRAFT.md): V2 클라우드 확장 및 Antigravity 로컬 로그 실측 초안
* [`docs/SPEC_V2.md`](SPEC_V2.md): V2(Antigravity + Vercel/Turso 실시간 웹 확장, Phase 4~5) 최종 구현 명세서
