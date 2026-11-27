# AGENTS.md — AI Usage Dashboard 협업 규칙

본 프로젝트는 **사용자(최종 의사결정자)**를 중심으로 세 AI 에이전트가 역할을 분담하여 개발합니다. 모든 에이전트는 작업 전 본 문서와 `docs/RESEARCH_FACTS.md`, `docs/SPEC_DRAFT.md`(확정 후 `docs/SPEC.md`)를 반드시 확인합니다.

---

## 1. 에이전트별 역할 분담 (Role Separation)

| 에이전트 | 핵심 역할 | 주요 책임 범위 |
| :--- | :--- | :--- |
| **Google Antigravity** | **학습 관리자 & 기술 리서처** | 1차 출처(공식 문서) 기반 API/로그 스펙 검증, 기술 제약 식별, 실행·테스트 결과 독립 검증 |
| **GPT Codex (GPT App)** | **명세 설계 & 독립 교차검증** | `SPEC_DRAFT.md`의 엣지 케이스·데이터 정합성 검증 후 최종 `SPEC.md` 확정, Claude 구현 코드의 스펙 준수·버그 교차리뷰 |
| **Claude Code** | **주 개발 & 구현 (Main Developer)** | 확정된 `SPEC.md` 기반 Next.js 풀스택 구현, 파서/어댑터 모듈 작성, 단위·통합 테스트 코드 작성 및 리팩터링 |

* 모든 AI는 상하 관계가 아닌 **독립적인 검증 파트너**로 동작하며, 다른 AI의 추측을 무비판적으로 수용하지 않습니다.

---

## 2. 필수 준수 제약 (Hard Constraints)

1. **약관 위반 우회 연동 절대 금지**:
   * ChatGPT Plus/Pro, Claude Pro/Max, Gemini Advanced 등 소비자 웹 구독 계정의 브라우저 쿠키, 세션 토큰, 비공개 내부 OAuth를 가로채는 코드는 절대 작성하지 않습니다.
   * 오직 **(A) 공식 개발자 API(Read-only Admin Key / GCP Monitoring)**와 **(B) 로컬 코딩 에이전트 세션 로그(`JSONL`/`JSON`)** 및 **(C) Mock 데모 데이터**만 취급합니다.
2. **Local-First 보안 격리**:
   * API 키 및 서비스 계정 정보는 서버 사이드(Next.js Route Handlers / Server Components / 로컬 `.env.local`)에서만 접근해야 하며, `NEXT_PUBLIC_` 환경변수나 클라이언트 번들로 절대 노출되어서는 안 됩니다.
   * `.env*`, 로컬 SQLite DB 파일(`*.db`), 실제 사용자 로그 샘플은 `.gitignore`에 필수로 등록합니다.
3. **타임존 및 집계 정확성**:
   * 모든 일간(Daily)·주간(Weekly) 대시보드 집계 기준 시간대는 **`Asia/Seoul` (KST, UTC+9)**을 기본으로 하며, UTC 버킷 반환 API와의 오프셋 보정 로직을 명시적으로 검증합니다.
   * 종량제 API 비용(`costUsd`)과 정액 구독 기반 로컬 CLI 토큰 사용량은 UI에서 혼동되지 않도록 소스 필터(`All` / `Official API` / `Local CLI`)로 분리 가능해야 합니다.
