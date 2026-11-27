# SPEC_DRAFT.md — AI 통합 사용량 대시보드 명세 초안 (Codex 검토 대상)

## 1. 프로젝트 개요
* **목적**: Gemini, Claude, GPT 3사의 일간(Daily)·주간(Weekly) 토큰 사용량과 목표 한도 대비 잔여량을 한눈에 확인하고 모델별 상세 내역을 분석하는 Local-First 웹 대시보드.
* **권장 기술 스택**:
  * Framework: Next.js (App Router, TypeScript)
  * Styling & Chart: Tailwind CSS, Recharts (또는 Tremor/Lucide Icons)
  * Local Storage: SQLite (`better-sqlite3` 또는 Drizzle ORM) — 수집 이력 캐싱 및 사용자 한도 설정 저장
  * Testing: Vitest (파서·어댑터·집계 단위 테스트)

---

## 2. 핵심 요구사항 매핑

1. **대상 AI 제공사**: Google Gemini (`gemini`), Anthropic Claude (`claude`), OpenAI GPT (`gpt`)
2. **연동 및 설정 (`/settings`)**:
   * 제공사별 공식 API 자격증명 연결 상태 확인 및 테스트 버튼 (실제 키 저장은 로컬 `.env.local` 권장, UI에서는 마스킹 상태 및 연결 성공 여부만 표시)
   * 로컬 CLI 로그 디렉토리(`~/.claude`, `~/.codex`, `~/.gemini`) 자동 감지 및 수동 경로 지정 + `[지금 동기화(Sync)]` 버튼
   * 제공사별 일간/주간/월간 목표 한도(토큰 수 또는 예산 USD) 설정 입력폼
   * **Demo Mode 토글**: 실데이터가 없을 때 현실적인 샘플 데이터로 전체 차트 확인 가능
3. **메인 화면 (`/`) — 통합 할당량 대시보드**:
   * 상단 글로벌 필터: 기간(`오늘(일간)` / `최근 7일(주간)` / `이번 달`), 데이터 소스(`전체` / `공식 API` / `로컬 CLI`)
   * 통합 요약 KPI 카드: 총 사용 토큰, 목표 대비 전체 잔여 할당량(%), API 누적 비용(USD), 주간 소진 속도 기반 한도 초과 예측(Burn-rate 알림)
   * 3사 요약 카드(Gemini / Claude / GPT): 각 카드에 일간·주간 사용량, 잔여량 프로그레스 바, 연동 상태 배지 표시 → 클릭 시 상세 화면 이동
   * 일간/주간 추이 통합 스택 바 차트 (3사 비율 비교)
4. **제공사 상세 화면 (`/providers/[provider]`)**:
   * 하위 모델별(예: `gpt-4o`, `o3-mini`, `claude-3-7-sonnet`, `gemini-2.5-pro` 등) 사용량 비중 도넛/바 차트
   * 토큰 성격 분해: `Input` / `Cached Input` / `Output` / `Reasoning(Thought)` 토큰 상세 비율 및 캐시 효율(%)
   * 시간대별(24시간) / 요일별 사용 패턴 차트 및 최근 동기화된 세션/버킷 테이블

---

## 3. 정규화 데이터 스키마 초안 (`UnifiedUsageBucket`)

```typescript
export type ProviderId = 'gemini' | 'claude' | 'gpt';
export type SourceType = 'official_api' | 'local_cli' | 'mock';

export interface UnifiedUsageBucket {
  id: string;                  // 결정론적 해시 또는 복합키 (중복 적재 방지용)
  provider: ProviderId;
  source: SourceType;
  model: string;
  bucketStartUtc: number;      // Unix timestamp (seconds)
  bucketWidthSec: number;      // 3600 (1h) | 86400 (1d) | 세션 단위는 0
  dateKst: string;             // 'YYYY-MM-DD' (Asia/Seoul 기준)
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requestCount: number;
  costUsd: number | null;      // 공식 API만 실비용 기록, 로컬 CLI는 null (별도 추정 단가 계산 시 분리 필드 사용)
}
```

---

## 4. GPT Codex에게 요청하는 명세 확정 작업 (Review Tasks)
1. **스키마 및 DB 테이블 확정**: `UnifiedUsageBucket`, `UserQuotaConfig`(목표 한도 설정), `SyncCheckpoint`(로컬 JSONL 파일별 `mtime`/오프셋 체크포인트로 재파싱 속도 최적화)의 정확한 SQLite DDL 정의.
2. **어댑터 인터페이스 및 에러 처리 규격**: 3사 API Rate Limit(429), 권한 부족(401/403), 베타 헤더 버전 변경 시 UI에 노출할 표준 에러 코드 정의.
3. **로컬 로그 샘플 스키마 대조**: 로컬 PC에 설치된 Codex/Claude/Gemini 로그의 실제 JSONL 필드 구조를 고려한 안전한 파서 방어 로직(Zod 스키마 검증 등) 명세화.
4. **구현 단계(Milestone) 분할**: Claude Code가 한 번에 깨지지 않고 구현·검증할 수 있도록 Phase 1(코어 DB + Mock + UI 골격) → Phase 2(로컬 CLI 파서) → Phase 3(3사 공식 API 어댑터) 단위로 작업 티켓화하여 최종 `docs/SPEC.md` 작성.
