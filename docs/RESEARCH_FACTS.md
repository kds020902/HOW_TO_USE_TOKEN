# RESEARCH_FACTS.md — 공식 스펙·제약 및 검증 기준 (Antigravity 리서치 압축본)

> 본 문서는 GPT Codex(명세 확정)와 Claude Code(구현)에 전달하기 위해 검증된 사실(`[공식 지원]`), 제약(`[미확인/제약]`), 설계 권고(`[권장 설계]`)만 압축 정리한 기준 문서입니다.

---

## 1. 핵심 결론 요약
1. **웹 채팅 구독 OAuth 외부 조회 불가 (`[미확인/제약]`)**: OpenAI, Anthropic, Google 3사 모두 개인용 웹 채팅 구독(Plus/Pro/Max/Advanced)의 잔여 할당량을 서드파티 웹에서 조회할 수 있는 공식 Public API를 제공하지 않음.
2. **하이브리드 Local-First 채택 (`[권장 설계]`)**: `localhost` 기반 Next.js 단일 앱에서 **(트랙 A) 3사 공식 개발자 모니터링 API**와 **(트랙 B) 내 PC 로컬 CLI 에이전트 로그 파싱**을 병행함.

---

## 2. 트랙 A: 3사 공식 API 스펙 및 버전 제약

### 2.1 OpenAI (GPT)
* **`[공식 지원]` Usage Endpoint**: `GET https://api.openai.com/v1/organization/usage/completions`
  * 필수 파라미터: `start_time` (Unix seconds)
  * 선택 파라미터: `end_time`, `bucket_width` (`1m` | `1h` | `1d`), `group_by` (`model`, `project_id`, `api_key_id`, `user_id`)
  * 반환 핵심 필드: `input_tokens`, `output_tokens`, `input_cached_tokens`, `num_model_requests`
* **`[공식 지원]` Costs Endpoint**: `GET https://api.openai.com/v1/organization/costs` (`bucket_width=1d`만 지원)
* **`[공식 지원]` 인증 제약**: 일반 `sk-...` 프로젝트 키 호출 불가. 반드시 `sk-admin-...` (**Admin API Key**, `api.usage.read` 권한) 사용.
* **`[미확인/제약]` 잔여 크레딧**: 실시간 선불 잔액(Prepaid Balance) 조회 공식 공개 엔드포인트 부재 → 사용자 설정 예산 한도(`budgetLimitUsd` / `tokenLimit`) 대비 잔여량으로 산출.
* **출처**: `https://platform.openai.com/settings/organization/admin-keys`, `https://help.openai.com/en/articles/7039783-understanding-openai-api-billing-and-usage`

### 2.2 Anthropic (Claude)
* **`[공식 지원]` Analytics Endpoints**:
  * `GET https://api.anthropic.com/v1/organizations/analytics/usage` (입력, 출력, 캐시 읽기/쓰기 토큰, 요청 수 / 분·시간·일 버킷)
  * `GET https://api.anthropic.com/v1/organizations/analytics/cost` (USD 비용)
  * *(참고: `/v1/organizations/usage_report/messages` 및 `/v1/organizations/cost_report`는 레거시 경로)*
* **`[공식 지원]` 인증 및 헤더 제약**: `sk-ant-admin...` (**Admin API Key**) 및 `anthropic-version`, `anthropic-beta` 헤더 필요.
* **`[미확인/제약]` 계정 유형 제약**: 개인 워크스페이스(비조직 계정)에서 Admin API Key 발급이 제한될 수 있으므로, 구현 전 실제 응답 스키마 또는 Fallback(레거시 엔드포인트 / 로컬 CLI 전용 모드) 대응 필요.
* **출처**: `https://docs.anthropic.com`, `https://platform.claude.com/usage`

### 2.3 Google (Gemini)
* **`[미확인/제약]` 단일 API Key 한계**: AI Studio 키(`AIza...`)만으로는 누적 사용량 조회 API 호출 불가.
* **`[공식 지원]` Cloud Monitoring API**: GCP 프로젝트 연동 후 서비스 계정(`roles/monitoring.viewer`)으로 `monitoring.googleapis.com` (`projects.timeSeries.list`) 조회.
  * Gemini Developer API 메트릭: `generativelanguage.googleapis.com/quota/.../usage`, `.../limit`, `.../exceeded`
  * Vertex AI 경유 메트릭: `aiplatform.googleapis.com/publisher/online_serving/token_count`
* **출처**: `https://ai.google.dev/gemini-api/docs/rate-limits`, `https://ai.google.dev/gemini-api/docs/billing`

---

## 3. 트랙 B: 로컬 코딩 에이전트 세션 로그 스펙 (Windows `%USERPROFILE%` 기준)

| 대상 도구 | 기본 탐색 경로 | 포맷 및 파싱 검증 포인트 |
| :--- | :--- | :--- |
| **Claude Code** | `%USERPROFILE%\.claude\projects\**\*.jsonl` | 스트리밍 중간 `usage` 레코드와 완료 턴 `usage` 중복 합산 금지 (메시지/턴 고유 ID 기준 최종 상태만 반영) |
| **Codex CLI** | `%USERPROFILE%\.codex\sessions\YYYY\MM\DD\rollout-*.jsonl` | 세션 내 누적 카운터(`total`) vs 턴별 증분(`delta`) 구분 필수 (마지막 누적값 또는 턴별 delta 중 하나로 일관되게 파싱) |
| **Gemini CLI** | `%USERPROFILE%\.gemini\tmp\<project_hash>\chats\*.json*` | 세션 JSON 내 턴별 `input`, `output`, `cached`, `thought`(추론) 토큰 필드 매핑. 기본 보존 기간(30일) 이전 데이터 유실 방지 위해 로컬 SQLite 증분 캐싱 권장 |

---

## 4. 검증 기준 (Verification Criteria)
1. **KST 타임존 경계 테스트**: UTC `15:00`(= KST 익일 `00:00`) 전후 데이터를 넣었을 때 KST 일간/주간 집계 날짜가 정확히 분리되는가?
2. **멱등성(Idempotency)**: 로컬 JSONL 파서를 같은 파일에 대해 2회 이상 재실행해도 SQLite 내 토큰 합계가 중복 증가하지 않는가?
3. **보안 검사**: 클라이언트 번들 및 네트워크 응답 페이로드에 `sk-admin-`, `sk-ant-admin`, GCP Private Key 원문이 포함되지 않는가?
4. **부분 연동 동작**: API 키가 0개이고 Mock 모드 또는 단일 로컬 CLI 로그만 존재해도 대시보드 전체 UI가 크래시 없이 렌더링되는가?
