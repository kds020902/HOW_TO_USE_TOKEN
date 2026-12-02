# AGENTS.md — AI Usage Dashboard 협업 규칙 (사람 & AI 공용)

본 프로젝트는 **사용자·팀원(최종 의사결정자)**과 AI 에이전트들이 역할을 분담하여 개발합니다.  
**새로 합류한 협업자나 AI 에이전트는 코드를 수정하기 전에 반드시 아래 순서로 문서를 먼저 확인하세요:**

1. [`docs/COLLABORATION_HANDOFF.md`](docs/COLLABORATION_HANDOFF.md) — **필독**: 지금까지 진행한 내역, 현재 브랜치별 상태(`main` vs `feat/v2-phase4-wip`), 주의사항 및 다음 작업 체크리스트
2. [`docs/RESEARCH_FACTS.md`](docs/RESEARCH_FACTS.md) — 1차 출처로 검증된 3사 공식 API 스펙 및 로컬 로그 구조 요약
3. [`docs/SPEC.md`](docs/SPEC.md) — V1(Phase 1~3, 로컬 완성본) 기준 명세서
4. [`docs/SPEC_V2.md`](docs/SPEC_V2.md) — V2(Phase 4~5, Antigravity 파서 추가 + Vercel/Turso 실시간 클라우드 웹 확장) 기준 명세서

---

## 1. 에이전트별 역할 분담 (Role Separation)

| 에이전트 / 참여자 | 핵심 역할 | 주요 책임 범위 |
| :--- | :--- | :--- |
| **프로젝트 오너 & 협업자** | **최종 의사결정 & 운영** | 목표 및 우선순위 결정, API 키·배포 환경(Vercel/Turso) 관리, PR/브랜치 최종 승인 |
| **Google Antigravity** | **학습 관리자 & 기술 리서처** | 1차 출처(공식 문서) 기반 API/로그 스펙 검증, 로컬 로그 실측, 명세 충돌 보정 및 실행·보안 독립 감사 |
| **GPT Codex (GPT App)** | **명세 설계 & 독립 교차검증** | 엣지 케이스·트랜잭션·데이터 정합성 검증 후 최종 `SPEC.md` / `SPEC_V2.md` 확정, 구현 코드 교차리뷰 |
| **Claude Code** | **주 개발 & 구현 (Main Developer)** | 확정된 명세 기반 Next.js 풀스택 코드 구현, 파서/어댑터/인증 모듈 및 Vitest 테스트 스위트 작성 |

* 모든 참여자와 AI는 다른 AI의 추측을 무비판적으로 수용하지 않으며, **공식 문서 원문과 실제 테스트 실행 결과**를 최우선 기준으로 삼습니다.

---

## 2. 필수 준수 제약 (Hard Constraints)

1. **약관 위반 우회 연동 절대 금지**:
   * ChatGPT Plus/Pro, Claude Pro/Max, Gemini Advanced 등 소비자 웹 구독 계정의 브라우저 쿠키, 세션 토큰, 비공개 내부 OAuth를 가로채는 코드는 절대 작성하지 않습니다.
   * 오직 **(A) 공식 개발자 API(Read-only Admin Key / GCP Monitoring)**, **(B) 로컬 코딩 에이전트 세션 로그 4종(`Claude Code`, `Codex CLI`, `Gemini CLI`, `Google Antigravity`)**, **(C) Mock 데모 데이터**만 취급합니다.
2. **보안 격리 및 시크릿 보호**:
   * API 키, DB 토큰, 세션 시크릿, 서비스 계정 JSON은 서버 사이드(`import 'server-only'`, 로컬 `.env.local` 또는 배포 서버 환경변수)에서만 읽어야 하며, `NEXT_PUBLIC_` 환경변수나 클라이언트 번들·에러 응답·콘솔 로그에 절대 노출되어서는 안 됩니다.
   * `.env*`(`!.env.example` 제외), 로컬 SQLite DB 파일(`data/`, `*.db*`), 서비스 계정 JSON(`*credentials*.json`), 실제 사용자 대화 로그 원본은 `.gitignore`에 필수로 유지하며 절대 커밋하지 않습니다.
3. **타임존(`Asia/Seoul`) 및 금액(`BigInt micros`) 정확성**:
   * 모든 일간(Daily)·주간(Weekly)·월간(Monthly) 집계 기준 시간대는 **`Asia/Seoul` (KST, UTC+9)** 반열린 구간 `[start, end)`을 따르며 호스트 OS 타임존에 영향받지 않아야 합니다.
   * 모든 비용 연산은 부동소수점 오차 방지를 위해 `BigInt` 마이크로 USD(`1 USD = 1,000,000 micros`)로 수행하며, 종량제 API 비용(`costUsd`)과 정액 구독 기반 로컬 CLI 토큰 사용량은 소스 필터(`All` / `Official API` / `Local CLI`)로 명확히 분리합니다.
