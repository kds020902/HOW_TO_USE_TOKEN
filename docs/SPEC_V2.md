# AI Usage Dashboard V2 최종 구현 명세

2026-11-27 · 대상 저장소 `kds020902/HOW_TO_USE_TOKEN` · V1 검토 기준 `2db4670` · 구현 담당 Claude Code

## 1. 목표 및 수용 기준

- Windows 로컬 모드에서 Claude Code·Codex CLI·Gemini CLI에 더해 Google Antigravity의 대화 로그를 KST 기준으로 집계한다. Antigravity만 사용하는 PC에서 지원하는 사용량을 정상 집계하며, 경로 미사용·관측 0·부분 수집·실패 후 보존을 구분한다.
- Cloud 모드에는 Vercel의 Node.js 런타임과 Turso(libSQL)를 사용한다. 스마트폰과 외부 PC에서 HTTPS로 로그인한 뒤 V1의 대시보드·제공사 상세·설정을 사용할 수 있다. 보호된 페이지와 API의 인증·캐시 격리는 서버에서 적용한다.
- 사용자가 PC에서 에이전트를 켜면 네 로컬 로그 스트림의 정규화 데이터만 HTTPS로 전송한다. 동일 변경의 재전송, 네트워크 단절, 프로세스 종료, 응답 유실, Codex 파일 재작성 후에도 이미 전송한 사용량이 이중 집계되거나 불완전한 결과가 노출되지 않아야 한다.
- 화면은 켜진 탭에서 기본 15초 주기로 최신 데이터를 읽는다. 로컬 파일 감지·서버 저장·브라우저 갱신은 각각 독립이다. 공식 API 갱신은 수동 호출 또는 설정된 스케줄러의 빈도 및 제공사 지연을 따른다.
- V1의 단일 사용자 범위, KST 반열린 구간, 소스별 비용·토큰 분리, Demo 격리, 공식 개발자 API만 사용한다는 계약을 유지한다. 전체 소스에서는 같은 작업이 공식·로컬 모두에 기록될 수 있다는 V1의 안내를 유지한다. V2가 변경하는 계약은 이 문서를 우선한다. 소비자 웹/모바일 채팅·구독 잔량 조회와 비공개 인증 수집은 프로젝트 범위 밖이다.

```mermaid
flowchart LR
  Logs[PC 로컬 로그 4종] --> Agent[PC 에이전트와 SQLite outbox]
  Agent -->|정규화 배치 HTTPS POST| Ingest[Vercel ingest]
  Ingest --> SQL[(Turso)]
  Official[공식 API 수동 동기화와 Cron] --> SQL
  SQL --> App[인증된 Vercel 사용량 API]
  App -->|활성 탭 15초 Polling| Phone[스마트폰과 외부 PC]
```

## 2. 입출력 스펙 및 제약 사항

### 2.1 Antigravity 파서와 로컬 스트림 활성화

V1 `src/server/adapters/local/index.ts`의 `parserFor(provider)`는 제공사당 첫 파서를 선택하고 `scanner.ts`는 단일 `topDir`로 탐색한다. V2는 제공사 `gemini` 아래 `gemini_chat`과 `antigravity_transcript`를 별도 파서로 등록한다. `parserForStream(stream)`으로 선택하고 제공사 단위 동기화는 해당 스트림들을 순회한다. `source='local_cli'`의 기존 API enum과 소스 필터는 유지하며 UI 스트림 표시명만 `Gemini CLI`, `Google Antigravity`로 나눈다.

| 스트림 | 공통 제공사 root 아래 탐색 시작점 | 파일 채택 조건 |
| --- | --- | --- |
| `claude_transcript` | `projects` | V1과 동일 |
| `codex_rollout` | `sessions` | V1과 동일 |
| `gemini_chat` | `tmp` | V1과 동일. Antigravity 경로는 이 파서가 탐색하지 않는다. |
| `antigravity_transcript` | `antigravity/brain` | 정확히 `<conversationId>/.system_generated/logs/transcript.jsonl`. `transcript_full.jsonl`, `chunks/`와 추가 하위 폴더 제외. 대소문자 무시 경로 비교는 Windows에서만 적용. |

- `LocalParser.discoveryRoots: readonly (readonly string[])[]`로 탐색 시작 세그먼트를 선언한다. 파서 매칭에는 설정 root에 대한 전체 상대 세그먼트를 넘긴다. 시작점의 **각 세그먼트**부터 `lstat`와 `realpath` 경계를 점검하고 symlink·junction·reparse 우회를 거부한다. Antigravity는 brain 바로 아래 대화 디렉터리만 나열한 뒤 고정 상대 경로를 검사한다. `DiscoveredFile.parserMeta`로 검증된 대화 디렉터리명의 원래 표기만 파서에게 전달한다. 경로 전체 및 원본 ID는 로컬 파일 체크포인트 범위 밖으로 보내지 않는다.
- Windows의 기존 사용자 지정 `.gemini` root는 양쪽의 공통 시작점이다. `gemini_root` 값의 의미는 변경하지 않는다. root 하나를 설정한 사실만으로 하위 스트림 둘 다를 활성화하지 않는다. 파일 체크포인트 기본키에 이미 `stream`이 포함되므로 V1 파일 키와 scope를 유지한다. 새 스트림도 기존 `localScopeKey('gemini')`를 쓰고 고유 ID 해시 네임스페이스로 충돌을 방지한다.
- **정상 형식**은 `source='MODEL'`, `type='PLANNER_RESPONSE'`, `status='DONE'`이다. 호환 형식은 `source='MODEL'`, `status='DONE'`이며 `type`이 생략되고 검증된 토큰 필드·시각·인덱스가 있는 경우만 허용한다. 다른 명시적 type은 집계하지 않는다. 알려진 응답의 미완료 조각과 비모델 레코드는 건너뛴다. 완료 후보의 잘못된 소비 필드는 `INVALID_LOG_RECORD`, 변경된 완료 스키마는 `UNSUPPORTED_LOG_SCHEMA`를 집계한다. 정상 미완료 조각 자체는 오류가 아니다.
- `step_index`는 0 이상의 안전 정수, 대화 ID는 폴더의 정상 단일 세그먼트(1~256 UTF-8 bytes, 제어문자·경로 구분자 제외)다. 행 ID는 `sha256([1,'gemini','antigravity',conversationId,step_index])`이며 세션 키는 `sha256([1,'gemini','antigravity',conversationId])`다. 해시는 UTF-8 `JSON.stringify` 배열 기준이다. `created_at`은 offset이 명시된 유효한 RFC3339 날짜·시각이며 ms 단위로 파싱해 초를 내린다. 로컬 mtime이나 현재 시각으로 대신하지 않는다. `model`은 V1 정규화 정책을 사용한다.
- `input_uncached=input_tokens`, `input_cached=cache_read_tokens??0`, `input_cache_write=null`, `output_visible=null`, `output_unclassified=output_tokens`, `reasoning=null`, `tokens_total=input_tokens+input_cached+output_tokens`, `request_count=1`, `token_coverage='full'`, `cost_usd_micros=null`, `bucket_width_sec=0`. 입력과 캐시 읽기 수는 배타적이다. 필수 입·출력과 존재하는 캐시 수는 각각 0 이상의 안전 정수고 합계도 안전 정수여야 한다. `request_count`는 완료 모델 스텝 수다. 모델/API 공급자 추정으로 비용을 생성하지 않는다.
- V1의 LF/CRLF·BOM·분할 UTF-8·tail·prefix 검사 및 스캔 예산을 공통 코드로 재사용한다. 파서는 필드 allowlist만 투영한다. `content`, `thinking`, `tool_calls`, 프롬프트, 응답, 도구 데이터는 영속 상태·공개 로그·클라우드 전송의 대상에서 제외한다. 중복 step의 숫자가 같으면 한 행, 다르면 사전식 `[명시적 타입 1/호환 0, timestampMs, sha256(정규화 필드 배열)]` 최대 후보를 택하고 `DUPLICATE_EVENT_CONFLICT`를 기록한다. 행 시각은 이전 후보 포함 최초 유효 시각이며, 충돌을 조용히 완전한 집계로 승격하지 않는다. 파일 소멸·축소가 다른 대화의 저장 이력을 지우지 않는다. Antigravity는 고유 step upsert, 세션 일괄 교체는 Codex의 검증된 동일 세션 전체 replay에서만 가능하다.
- **활성화**는 스트림별로 판정한다. 정확한 대상 파일이 발견되거나 해당 스트림에서 과거 적재한 행/성공·부분 동기화 이력이 있으면 집계 대상이다. 네 스트림을 병렬 집계하는 기준은 설치 추측이 아닌 스트림별 증거다. 초기에는 sync와 로컬 probe가 동일한 스트림별 발견 계약을 쓰며, 발견 전에는 `not_synced`로 표시할 수 있어도 다른 스트림의 completeness 분모에 넣지 않는다. 수집된 히스토리가 없이 해당 하위 경로/대상 파일이 정상 탐색 결과 0개면 `not_configured`(미사용)로 처리한다. V1의 root 존재만으로 만든 성공 0행·0파일 체크포인트는 활성화 근거에서 제외하되, 수집됐던 빈 파일의 성공 상태는 보존한다.
- 활성 스트림의 정상 빈 결과는 0 가능, 권한 실패/일시 파일 불가/파서 오류/미완성 스캔은 `partial/error/stale`로 구분하고 기존 관측을 보존한다. 탐색시 `ENOENT`와 `EACCES/EPERM`를 구분한다. 접근 불가를 미사용으로 숨기지 않고 연결 상태에 표시한다. 과거 활성화 이력이 있는 스트림의 루트가 사라지면 `stale`, 접근 가능한 루트에서 CLI 보존 정책으로 파일이 없어지면 기존 집계는 유지한다. `gemini_chat`이나 Antigravity 중 하나만 활성이고 수집 결과가 유효하면 다른 쪽 미사용이 `complete`를 막지 않는다. 둘 다 활성이고 한쪽 실패하면 관측 합은 `partial`, 해당 목표·예측은 자료 부족으로 표시한다. Cloud는 에이전트의 검증된 스트림 상태·수신 시각만 사용해 같은 규칙을 적용한다.
- 실제 관측 근거는 초안 §1.4의 57개 턴이다. 독립 검사에서 canonical 파일 4개(885행), 동일 위치의 full 형식 형제 파일 4개, 토큰 수치 보유 완료 모델 응답 263개를 확인했다. 263개 모두 정상 형식이었고 245개에 양수 cache read가 있었으며 같은 파일의 완료 step 중복은 발견되지 않았다. 캐시 필드의 배타적 의미는 초안 실측 계약을 채택하고 합성 fixture로 고정한다. 원본 로그는 저장소 fixture로 복사하지 않는다.

### 2.2 비동기 DB와 마이그레이션

| 모드 | 런타임 설정 | DB 및 쓰기 |
| --- | --- | --- |
| Local | `DEPLOYMENT_MODE=local` 기본. Node.js 24.x, `127.0.0.1` loopback 전용. | `DATABASE_URL=file:data/usage.db` 기본, 지정 시에도 로컬 `file:`. 기존 SQLite 파일 그대로 열어 migration. DB 인증 토큰 불필요. |
| Cloud | `DEPLOYMENT_MODE=cloud` 명시, Vercel Node.js 24.x, 항상 HTTPS. | `DATABASE_URL=libsql://<turso-host>` + `DATABASE_AUTH_TOKEN` 필수. 쓰기 가능한 영속 파일과 embedded replica를 사용하지 않으며 Cloud에서 로컬 파일을 스캔하지 않는다. Turso host와 TLS만 허용하고 `tls=0`, URL 내 자격증명·경로·임의 옵션은 거절한다. |
| 에이전트 | Node.js 24.x, `npm run agent`. | 앱 DB와 별도 `file:data/agent-checkpoints.db`. 클라우드 DB 키를 입력 또는 읽지 않는다. |

- `@libsql/client`의 Node 엔트리에서 `createClient`를 사용한다. SQLite native 의존성이 Vercel 서버 번들 경계에서 필요하면 `serverExternalPackages`에 해당 패키지를 명시한다. `better-sqlite3` 및 해당 타입은 전환과 테스트 완료 후 의존성에서 제거한다. ESM Node 24 + `tsx`로 에이전트를 실행하며 Node의 `--env-file-if-exists=.env.local` 또는 문서화한 1개 환경 파일로 구성한다. 사용하는 버전은 구현 시 Node 24/Windows·Vercel 빌드에서 검증한 안정 패치로 잠금 파일에 고정한다. [libSQL JS 클라이언트](https://github.com/tursodatabase/libsql-client-ts) · [Turso TypeScript 레퍼런스](https://docs.turso.tech/sdk/ts/reference)
- 로컬 relative `file:`는 저장소 실행 디렉터리 기준 절대 파일 URI로 변환하고 부모 폴더를 만든다. SQLite 파일 모드에서 `foreign_keys=ON`, WAL 및 지원되는 busy timeout을 적용하고 두 연결 동시성 테스트에서 동작을 확인한다. Cloud는 클라이언트 세대당 하나의 모듈 캐시를 연결 재사용에만 쓰며, 연결 캐시를 잠금으로 사용하지 않는다. 서버/에이전트 DB 토큰과 설정은 브라우저 번들에서 접근할 수 없어야 한다.
- 드라이버 API는 `execute({sql,args})`, `batch(statements,'read'|'write')`, `readSnapshot(fn)`, `writeTx(fn)`로 통일한다. 위치 매개변수로 바인딩한다. `readSnapshot`은 동일 DB snapshot에서 settings/checkpoint/rows를 읽은 뒤 tx를 닫고 외부에서 DTO 계산, `writeTx`는 `transaction('write')` 후 `await commit/rollback`, `finally close`. 예상치 못한 commit 응답 실패 후 전체 쓰기를 무조건 재실행하지 않는다. 일괄 독립 SQL은 `batch`, read–merge–write나 ACK/lease 판정은 제한된 쓰기 트랜잭션을 쓴다. V1의 sqlite transaction 중첩·동기 호출을 서비스까지 제거하고 내부 repository 함수에는 열린 executor를 전달한다. DB 커서를 둔 상태에서 파일 읽기, API 호출, sleep, Blob 업로드를 기다리지 않는다.
- 정수는 드라이버에서 `intMode:'bigint'`로 받고 mapper 경계에서 안전 범위를 검사한다. 비용 합계의 BigInt 규칙은 V1 유지, API에는 정확히 6자리 소수 USD 문자열을 사용한다. 생성열 `date_kst`는 읽기 전용이며 역직렬화에서 원래 KST 문자열을 유지한다. DB 아래의 Busy/잠금/연결 오류는 공통 `DB_BUSY`/`SERVICE_UNAVAILABLE`로 정규화하고 SQL·연결 URL·토큰을 반환하지 않는다. 안전하게 판정 가능한 충돌만 짧은 지터 재시도로 처리한다.
- 기존 `db/migrations/001_init.sql`은 보존한다. 새 빈 DB에는 001→002→003 순으로 실행하고 기존 SQLite는 `PRAGMA user_version=1`과 필수 스키마를 확인한 뒤 002→003만 실행한다. `STRICT`, generated column, JSON CHECK, WAL 파일 import, 금액/정수/시간대 동등성을 local libSQL과 분리된 검증용 Turso 양쪽에서 검증한다. 각 migration DDL 및 `PRAGMA user_version=N`을 같은 write transaction에서 적용하고, 기존 경우에는 잠금 획득 후 version을 다시 본다. Cloud는 배포 전 `npm run db:migrate`(명시된 target)로 준비한다. 앱 요청/빌드가 Cloud DDL을 자동 실행하지 않으며, schema가 해당 배포의 요구 버전에 맞지 않으면 503을 반환한다. 배포 시 schema 전환은 002(Phase 4)·003(Phase 5)의 단계별 migration으로 수행한다. Local은 부팅 시 같은 마이그레이션을 실행할 수 있다. 기존 로컬 DB를 시험할 때에는 WAL이 일관되게 포함된 SQLite 백업 복사본을 사용한다.
- 클라우드는 새 DB에서 시작하고 에이전트의 최초 안전 스캔으로 아직 남아 있는 로그를 이전한다. 삭제돼 PC DB에만 남은 기존 기록과 기존 로컬 설정/목표는 PC DB에 보존한다. 원격 DB에 로컬 DB 전부를 복사하면 경로·체크포인트까지 넘어가므로 이 배포 절차는 정규화된 에이전트 전송만 지원한다. 앱 로컬 UI와 에이전트는 서로의 DB·오프셋을 수정하지 않는다.
- 공식 동기화의 수동 endpoint와 Cron은 Cloud에서 같은 `run_leases('official_sync')`를 사용한다. DB 시각으로 소유자 UUID 및 증가 fencing token을 발급한다. `expires_at<=unixepoch()`일 때만 원자적으로 획득, 300초 만료, 내부 동기화 최대 225초(각 provider 최대 65초, 남은 시간에 의해 추가 제한), route `maxDuration=300`. 매 checkpoint/정식 publish/오류 상태 쓰기는 같은 tx에서 `owner+fence+만료`를 검사한다. 소유권을 잃은 인스턴스는 기록을 중단한다. 해제는 같은 소유자를 조건으로 만료값만 갱신해 fence를 재사용하지 않는다. Local은 현재의 프로세스 mutex를 보존하고 DB write transaction 제약을 함께 사용한다. Cloud의 설정·ingest·로그인 쓰기는 각자의 짧은 DB tx로 보호하고, 공식 동기화 중에도 계속 허용한다.
- 공식 응답 캡과 지연 정책은 V1을 출발점으로 한다. 모든 페이지의 형식과 범위를 검증한 결과만 갱신한다. Cloud의 대량 스냅샷은 `staged_usage`에 200행씩 적재한 뒤, 같은 write tx에서 fence 재검사 → 허용 범위의 기존 행 DELETE → staging에서 일괄 INSERT…SELECT → checkpoint/상태 반영을 실행한다. 하나라도 실패할 경우 공개 행은 기존 버전을 유지한다. 최대 100,000행 상한에 도달하면 조용히 자르지 않고 `UPSTREAM_LIMIT`을 반환한다. 트랜잭션 시간 한도를 넘긴 경우 기존 스냅샷을 유지하고 오류를 표시한다.


### 2.3 모드별 인증, 설정 및 API 규격

**실행 모드.** Cloud에서 `APP_ORIGIN`은 단일 HTTPS origin이다. 외부에서 쓰는 배포 도메인과 포트까지 일치하며 path/query/userinfo를 포함하지 않는다. Cloud 요청 Host는 이 값으로 검증한다. forwarded hostname으로 도메인 검증을 우회하지 않는다. 브라우저 변경 요청은 `Origin===APP_ORIGIN`, JSON 입력을 요구한다(누락·다른 origin 403). Local에서는 V1 loopback host와 same-origin 정책을 유지한다. `VERCEL=1` 환경에서 Cloud 모드·자격증명·원격 DB 필수값이 올바르지 않으면 503으로 닫는다. 퍼블릭/Preview 배포가 무인증 Local 모드로 내려가지 않는다. Preview를 사용할 경우 독립된 origin과 DB·자격증명·세션 비밀값을 구성한다.

**브라우저 로그인.** `DASHBOARD_PASSWORD`는 배포 설정에서 제공되는 UTF-8 16~256바이트 비밀번호다. 공백과 대소문자를 보존한다. `AUTH_SECRET`은 별도의 최소 32바이트 난수 base64url이다. 목적 문자열을 분리해 로그인 비교, 세션 서명, rate-limit 식별자 키를 파생한다. 비밀번호는 양쪽을 동일한 도메인의 HMAC-SHA256 고정 길이 digest로 바꿔 `timingSafeEqual`로 비교한다. 실패 결과는 모든 시도에 동일한 코드·문구를 사용한다. 비밀번호, 비교값, 본문, 쿠키 원문을 출력하지 않는다.

- Cloud `/login`은 미인증 상태에서 열리며 로그인 성공 시 `/`로 이동한다. 보호 페이지(초기 페이지, 직접 URL, 인증 전 prefetch/RSC 포함)는 서버에서 세션을 확인하고 실패 시 `/login`으로 redirect한다. 보호 Route Handler는 사용량·설정 조회 및 쓰기 전에 세션을 확인하고, 인증 실패 시 401 JSON을 반환한다. `/login`의 미인증 표시, 정적 asset, 정확한 머신 endpoint만 예외다. 자식 서버 컴포넌트도 민감 데이터 조회 직전에 인증된 컨텍스트를 사용한다. layout 검사 하나에 의존하지 않는다. Local에서 일반 UI는 인증을 요구하지 않으며 `/login`은 `/`로 이동한다.
- Cookie 이름 `aud_session`. token은 `base64url(utf8(JSON.stringify([1,sid,iat,exp]))) + "." + base64url(HMAC-SHA256(sessionKey, APP_ORIGIN + "\n" + payloadB64))`. `sid`는 32바이트 난수 base64url, 초 단위 `iat`/`exp`, 유효기간 12시간 고정. 정확한 세그먼트 수·canonical base64url·버전·길이·서명·시간(미래 허용 60초, 만료 확인)을 먼저 검증하고 `sha256(sid)`로 Turso 세션 행의 동일 만료/미폐기를 확인한다. `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`, Domain 미설정. AUTH_SECRET 회전 시 기존 쿠키는 무효다. 유효 서명을 검사한 후에만 세션 상태를 읽으며 DB 불가시 미인증 공개 모드로 전환하지 않는다.
- 로그인 요청마다 동일 write transaction으로 **IP bucket(15분 5회)** 및 **공통 bucket(1분 30회)**을 예약한다. 이 제한은 성공 여부 판정 이전에 적용한다. DB 시각 기준 고정 창으로 카운트하며 여러 함수 인스턴스가 동일 테이블을 사용한다. Vercel 런타임이 삽입한 `x-vercel-forwarded-for`에서 유효한 단일 IP 하나를 사용한다. 일반 `x-forwarded-for`, 프록시 미검증 값과 여러 IP는 사용하지 않는다. 확인 불가시 공통 `unknown-ip` bucket을 적용한다. DB 키는 목적 분리 HMAC이며 원본 IP·비밀번호를 저장하지 않는다. 초과 응답은 429와 `Retry-After`, 비밀번호 실패 응답은 예약 후 최소 300ms 지연한다(트랜잭션 밖). 세션·rate-limit 만료 행의 cleanup은 인증 endpoint의 소량 batch 또는 인증된 운영 작업에서만 실행한다. [Vercel 요청 헤더](https://vercel.com/docs/headers/request-headers)
- 로그아웃은 같은 origin POST에서 유효 세션을 먼저 DB 폐기한 뒤 동일 속성으로 Max-Age=0을 내려준다. 폐기한 쿠키 사본은 다른 함수 인스턴스에서도 사용할 수 없어야 한다. 쿠키가 이미 없거나 만료되면 멱등 성공으로 정리한다. DB 쓰기 실패는 503이며 로그아웃 성공 화면을 보여 주지 않는다. 보호 페이지·API·RSC 응답에 `Cache-Control: private, no-store`를 적용하고 정적 prerender/ISR 및 CDN 공유 캐시를 하지 않는다.

**GCP 인증.** 공식 GCP 스트림 설정이 유효한 경우 Cloud는 `GCP_SERVICE_ACCOUNT_JSON`을 최대 32 KiB UTF-8 JSON 문자열로 읽어 서비스 계정 유형, `client_email`, PEM `private_key`, 존재하는 `project_id` 형식을 검증한다. JSON 구문 검증 이후 PEM의 literal `\n`이 남았으면 개행으로 정규화하고 키를 파싱해 형식을 검사한다. 검증된 이메일·키만 `GoogleAuth({credentials:{client_email,private_key},projectId,scopes:[monitoring.read API scope]})`에 넘긴다. JSON의 클라이언트 지정 URL·external account 실행 설정은 전달하지 않는다. 로컬에서는 JSON이 있으면 우선하며 없으면 V1의 ADC/`GOOGLE_APPLICATION_CREDENTIALS`를 사용한다. Cloud는 JSON 누락 시 해당 provider가 미설정이다. 설정된 값이 불량하면 일반 설정 오류만 표시하고 fallback하지 않는다. 토큰 발급도 공식 sync timeout/abort 범위에 넣는다. 접근 권한은 대상 프로젝트의 Monitoring 읽기 권한으로 한정한다. 자격증명 키 발급이나 실제 연결 실행은 이 명세 작성 범위 밖이다. [Google Auth Library](https://github.com/googleapis/google-auth-library-nodejs)

**Route 규격.** V1의 JSON envelope를 유지한다. 정상 `{ok:true,data:T}`, 실패 `{ok:false,error:{code,message,retryable,retryAfterSec?,expectedSequence?,provider?,stream?}}`. `expectedSequence`는 유효한 ingest machine 인증을 받은 충돌 응답에만 사용한다. 모든 JSON body는 UTF-8/`application/json`, Zod strict, 실제 stream 바이트 상한 검증, raw body 내 중복 키의 해석은 JSON 표준 파서의 단일 규칙을 사용한다. 내용 원문을 오류에 추가하지 않는다. 성공과 오류 모두 `private, no-store`. 브라우저/머신 endpoint 간 토큰은 재사용할 수 없다.

| API | 모드·인증 | 입력 및 바이트 상한 | 성공 |
| --- | --- | --- | --- |
| `POST /api/login` | Cloud·same Origin | `{password:string}` 정확히 한 필드, 1 KiB | 새 세션 발행 후 200 `{authenticated:true,expiresAtUtc:number}` |
| `POST /api/logout` | Cloud·same Origin | `{}`, 1 KiB | 세션 폐기/쿠키 만료 후 200 `{authenticated:false}` |
| `GET /api/usage[/{provider}]`, `GET /api/settings` | Cloud 세션 / Local loopback | V1 query 및 응답 유지, Cloud 설정 DTO는 아래 계약 적용 | 200 |
| `PATCH /api/settings`, `POST /api/settings/test`, `POST /api/sync` | Cloud 세션+Origin / Local loopback+Origin | V1 32 KiB. Cloud의 `localRoots` 수정 및 `local_cli`의 probe/sync 지정은 400 `MODE_UNSUPPORTED`. 전체 Cloud sync는 공식 스트림만 대상으로 한다. | V1 200 응답 및 부분 결과 |
| `POST /api/ingest` | Cloud·`Authorization: Bearer $INGEST_SECRET` | §2.5 strict union, 512 KiB 및 operation당 최대 200행 | 200 ACK·상태 응답 |
| `POST /api/cron/sync` | Cloud·`Authorization: Bearer $CRON_SECRET` | empty body 또는 JSON `{}`, 1 KiB. filter query 금지. | 200 V1 sync 응답(공식 API만). native GET 호환은 §2.7 참조. |

- 머신 요청의 `Authorization`은 하나의 Bearer 값만 허용하고, `INGEST_SECRET`/`CRON_SECRET`은 각각 최소 32바이트 난수(base64url)다. 고정 길이 digest를 상수 시간 비교한다. 머신 경로도 Cloud Host를 요구하며 브라우저 세션으로 대신할 수 없다. `Origin`이 있다면 configured origin과 일치해야 한다. CORS, query/token URL, HTTP redirect 전송 및 gzip 요청은 지원하지 않는다. Local의 머신 경로는 404다. Cloud에서도 feature secret 미설정이면 404이며, 활성화된 endpoint의 잘못된 인증은 401이다.
- 신규 공개 오류는 `401 UNAUTHORIZED`(세션/토큰/비밀번호), `403 ORIGIN_FORBIDDEN`, `429 LOGIN_RATE_LIMITED`, `400 MODE_UNSUPPORTED/INVALID_INPUT`, `409 INGEST_SEQUENCE_GAP/INGEST_SEQUENCE_CONFLICT/INGEST_SEQUENCE_OLD/INGEST_REBUILD_CONFLICT`, `409 SYNC_IN_PROGRESS`, `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, `503 SERVICE_UNAVAILABLE/DB_BUSY`, 수집 오류 `UPSTREAM_DATA_NOT_READY`(재시도 가능)다. 동일 시퀀스에 다른 본문, staging 충돌, 보안·형식 위반은 자동 재시도로 덮지 않는다. 로그인 제한의 `Retry-After`는 제한 창 종료까지의 양의 초, DB/네트워크 5xx는 재시도 가능. V1 provider 오류 코드는 보존한다.
- Settings DTO V2는 `deploymentMode: 'local'|'cloud'`, `agent: {lastPushAtUtc,lastCommittedScanUtc,health} | null`을 추가한다. Local은 `localRoots` 기존 형태, Cloud는 `localRoots:null`이다. Cloud UI는 로컬 경로 입력 대신 에이전트 마지막 성공 푸시·스캔과 스트림별 상태를 보여 준다. 공식 키·JSON·DB/머신 비밀·로컬 위치는 Cloud HTML/RSC/API에 나타나지 않는다. Demo 선택은 기존 app_settings.demo_enabled에 보존하는 화면 표시 모드다. Cloud의 수동 공식 수집·연결 테스트와 ingest/cron은 표시 모드와 독립이고, Demo DTO에는 합성 데이터만 들어간다. Local Demo의 수동 실동기화 제한은 V1대로 유지한다.


### 2.4 영속 스키마와 트랜잭션 단위

V1의 `usage_buckets`, `quota_configs`, `sync_checkpoints`, `app_settings`를 재사용한다. `sync_checkpoints`는 Local의 파일/owner/stream과 양쪽의 공식 수집 및 probe에 사용한다. Cloud PC 수집 상태는 별도 테이블로 분리한다. 마이그레이션 SQL은 아래 최소 스키마를 적용하고, 파일 DB 테스트에서 CHECK/키/rollback을 검증한다.

**002** (Phase 4, 앱 DB)

```sql
CREATE TABLE auth_sessions (
  sid_hash TEXT PRIMARY KEY CHECK(length(sid_hash)=64),
  issued_at_utc INTEGER NOT NULL CHECK(issued_at_utc>=0),
  expires_at_utc INTEGER NOT NULL CHECK(expires_at_utc>issued_at_utc),
  revoked_at_utc INTEGER CHECK(revoked_at_utc>=issued_at_utc)
) STRICT;
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at_utc);

CREATE TABLE auth_login_windows (
  bucket_key TEXT NOT NULL CHECK(length(bucket_key)=64),
  window_start_utc INTEGER NOT NULL CHECK(window_start_utc>=0),
  expires_at_utc INTEGER NOT NULL CHECK(expires_at_utc>window_start_utc),
  attempts INTEGER NOT NULL CHECK(attempts>0),
  PRIMARY KEY(bucket_key,window_start_utc)
) STRICT;
CREATE INDEX auth_login_expiry ON auth_login_windows(expires_at_utc);

CREATE TABLE run_leases (
  name TEXT PRIMARY KEY,
  owner TEXT,
  fence INTEGER NOT NULL CHECK(fence>=0),
  expires_at_utc INTEGER NOT NULL CHECK(expires_at_utc>=0)
) STRICT;

CREATE TABLE staged_usage_jobs (
  stage_id TEXT PRIMARY KEY CHECK(length(stage_id)=36),
  kind TEXT NOT NULL CHECK(kind IN ('official','codex')),
  writer_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('gemini','claude','gpt')),
  stream TEXT NOT NULL,
  scope_key TEXT NOT NULL CHECK(length(scope_key)=64),
  session_key TEXT CHECK(session_key IS NULL OR length(session_key)=64),
  range_start_utc INTEGER,
  range_end_utc INTEGER,
  expected_rows INTEGER NOT NULL CHECK(expected_rows BETWEEN 0 AND 100000),
  expected_parts INTEGER NOT NULL CHECK(expected_parts BETWEEN 0 AND 100000),
  next_part INTEGER NOT NULL DEFAULT 0 CHECK(next_part BETWEEN 0 AND expected_parts),
  actual_rows INTEGER NOT NULL DEFAULT 0 CHECK(actual_rows BETWEEN 0 AND expected_rows),
  state TEXT NOT NULL CHECK(state IN ('active','published','aborted')),
  touched_at_utc INTEGER NOT NULL CHECK(touched_at_utc>=0),
  CHECK((kind='official' AND session_key IS NULL
      AND range_start_utc IS NOT NULL AND range_end_utc IS NOT NULL AND range_end_utc>range_start_utc)
     OR (kind='codex' AND provider='gpt' AND stream='codex_rollout'
      AND session_key IS NOT NULL AND range_start_utc IS NULL AND range_end_utc IS NULL))
) STRICT;
CREATE UNIQUE INDEX one_active_codex_stage ON staged_usage_jobs(writer_id)
  WHERE kind='codex' AND state='active';
CREATE INDEX staged_usage_cleanup ON staged_usage_jobs(state,touched_at_utc);

CREATE TABLE staged_usage_rows (
  stage_id TEXT NOT NULL REFERENCES staged_usage_jobs(stage_id) ON DELETE CASCADE,
  row_id TEXT NOT NULL CHECK(length(row_id)=64),
  row_json TEXT NOT NULL CHECK(json_valid(row_json) AND json_type(row_json)='object'),
  PRIMARY KEY(stage_id,row_id)
) STRICT;
```

**003** (Phase 5, 앱 DB)

```sql
CREATE TABLE ingest_agent_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  agent_id TEXT NOT NULL UNIQUE CHECK(length(agent_id)=36),
  last_sequence INTEGER NOT NULL CHECK(last_sequence>=0),
  last_body_sha256 TEXT CHECK(last_body_sha256 IS NULL OR length(last_body_sha256)=64),
  last_ack_json TEXT CHECK(last_ack_json IS NULL OR json_valid(last_ack_json)),
  last_push_at_utc INTEGER,
  last_heartbeat_utc INTEGER,
  last_scan_finished_utc INTEGER,
  CHECK((last_sequence=0 AND last_body_sha256 IS NULL AND last_ack_json IS NULL)
     OR (last_sequence>0 AND last_body_sha256 IS NOT NULL AND last_ack_json IS NOT NULL))
) STRICT;

CREATE TABLE ingest_stream_status (
  stream TEXT PRIMARY KEY CHECK(stream IN
    ('claude_transcript','codex_rollout','gemini_chat','antigravity_transcript')),
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  state TEXT NOT NULL CHECK(state IN
    ('not_configured','not_synced','ready','empty','receiving','partial','stale','error')),
  last_scan_utc INTEGER,
  last_success_utc INTEGER,
  last_push_utc INTEGER NOT NULL CHECK(last_push_utc>=0),
  error_code TEXT,
  warning_counts_json TEXT NOT NULL CHECK(json_valid(warning_counts_json)
    AND json_type(warning_counts_json)='object')
) STRICT;
```

**쓰기 경계.** Cloud migration/active stage publish는 DB round trip을 최소화하고 libSQL의 짧은 interactive tx 제한을 지킨다. 현재 문서의 5초 interactive write 제한을 전제로, 행 루프당 원격 `execute`를 피한다. 행 조회·병합은 최대 200개 ID를 `json_each(?)` 한 번으로 조회하고, 검증된 정규화 묶음을 단일 JSON parameter의 set-based SQL로 upsert한다. 이 JSON은 바인딩하고 SQL에 문자열 삽입하지 않는다. staged publish에는 `json_extract`로 명시된 열만 복사하고 생성열은 제외한다. 행 범위·type·scope, 집계 조건과 개수를 검증한다. 동시 실행 중 current 소유권·순번·scope 검사와 실제 반영을 같은 write tx에 둔다. 관리·정리 작업은 활성 Codex stage를 지우지 않으며, 완료된 stage나 lease를 잃은 공식 stage만 제한된 batch로 정리한다. [Turso 트랜잭션 문서](https://docs.turso.tech/sdk/ts/reference#interactive-transactions)

### 2.5 Cloud ingest 프로토콜

**설정 및 인증.** Cloud의 `INGEST_AGENT_ID`는 지정된 단일 PC 배포용 UUID v4다. 에이전트에 같은 값을 구성한다. 값과 `INGEST_SECRET`이 둘 다 필요하며 토큰은 인증 수단, ID는 작동할 writer 식별자다. 첫 유효한 mutating 요청에서 singleton row를 초기화한다. 이미 등록된 ID와 환경 설정이 충돌하면 fail closed하고 수신자는 자동 재등록하지 않는다. 같은 PC에서 토큰만 회전할 때 ID와 ACK 상태는 보존한다. 새 PC 이전 등 저장소 소유권을 옮기는 작업은 기존 에이전트 중지·상태 DB 백업 및 이전이 포함된 별도 운영 절차다.

**요청.** `schemaVersion:1`, `agentId:UUIDv4`가 공통이다. `op='status'`만 별도 read-only 메시지다. 나머지는 공통 `sequence` 양의 안전 정수이며 필드가 명시된 개별 Zod strict object이다. 모든 hash는 소문자 hex 64자리, `stageId`는 UUIDv4. `stream`은 네 로컬 스트림만 허용한다. 정수·시각·배열 범위는 전송 전에 검증한다. 세션 ID hash와 row ID hash는 서로 별개이며 서버에서 raw ID를 역추적할 정보는 받지 않는다.

| op | 나머지 필드 | 적용 단위 |
| --- | --- | --- |
| `status` | 없음(sequence 없음) | 현재 수신기 순번·마지막 body digest·활성 rebuild와 마지막 푸시 시각 반환. 초기라면 seq 0/나머지 null. 쓰기·heartbeat 전진 없음. |
| `rows` | `stream, rows: WireRow[1..200]` | 한 스트림의 델타 upsert. 상충하는 중복 ID 또는 다른 세션/스트림으로 기존 ID를 옮기는 요청 거부. |
| `rebuild_begin` | `stageId, sessionKey, totalRows:0..100000, totalParts:0..100000` | 같은 Codex 세션 전체 교체 준비. 0행이면 0파트, 그 외 `ceil(totalRows/200)<=totalParts<=totalRows`. writer당 하나의 stage. |
| `rebuild_part` | `stageId, partIndex:0-based, rows:WireRow[1..200]` | 같은 세션 hash의 Codex 행만 staging. 파트 순서·누적 행 수 검증. |
| `rebuild_commit` / `rebuild_abort` | `stageId` | 검증 완료 시 Codex 세션 원자적 교체 또는 임시 stage 폐기. Abort·미완료 stage는 이전 사용량을 유지한다. |
| `heartbeat` | `scanFinishedUtc:number|null, streams:StreamReport[]` | 네 스트림을 중복 없이 한 번씩 전달. idle heartbeat에서 같은 스캔 시각을 반복해도 새로운 스캔으로 취급하지 않는다. |

`WireRow`는 `{id,sessionKey,model,timestampMs,inputUncached,inputCached,inputCacheWrite,outputVisible,outputUnclassified,reasoning,tokensTotal,requestCount,eventVersion}`다. 토큰 세부값과 request count는 안전 정수 또는 명시적 null, `tokensTotal`은 0 이상 필수. 시각은 유효한 epoch ms이고 수신 서버 기준 5분 후까지 허용한다. 관측 시각(기록 파생)과 수신 시각은 별도다. `model`은 V1 안전 모델 이름/`__unknown__`만. 200행·512 KiB를 동시에 적용해 넘으면 미리 분할한다. 서버는 `stream`으로 provider, `source='local_cli'`, `scopeKey=localScopeKey(provider)`, metric, width 0, cost null, coverage full, `bucketStartUtc=floor(timestampMs/1000)`, 서버 수신 시각을 만든다. 관측 세부 토큰 필드의 합이 총량보다 크거나 출력 분해와 미분류 출력이 동시에 있으면 배치 전체를 거부한다. 세 스트림의 requestCount는 1, Codex는 null이다.

- `eventVersion`은 Codex에서 null, 나머지는 `{candidateRank,timestampMs,requestKey,partial}`. timestamp는 행 timestamp와 같고, `requestKey`는 Claude에서만 hash 또는 null이다. 허용 rank는 Claude `[0|1,0|1,nonNegativeInt,epochMs,hex64]`, Gemini CLI `[nonNegativeInt,hex64]`, Antigravity §2.1의 `[0|1,epochMs,hex64]`. rank 내부 시각은 후보 시각이며 최종 행의 최초 시각과 다를 수 있다. 무제한 배열이나 임의 문자열을 받지 않는다. 기존 ID는 V1 `mergeCandidate` 및 Antigravity 정책을 공통 적용해 채택 후보와 최초 시각을 결정한다. 같은 Codex ID의 값이 달라지면 정상 증분으로 덮지 않고 검증된 replay 교체가 필요하다.
- `StreamReport={stream,active,state,lastSuccessUtc,errorCode,warningCounts}`. state는 `not_configured|not_synced|ready|empty|partial|stale|error`, timestamps는 안전 정수 초 또는 null, error/warnings는 V1 로컬 파서·탐색 코드 allowlist이며 카운트는 0~1,000,000. ready/empty는 active이고 유효한 lastSuccessUtc가 있어야 한다. 제공되는 시각은 서버 미래 5분 이내, 스캔 종료보다 늦을 수 없다. 이미 수신한 스캔/성공 시각을 뒤로 돌려 coverage를 완전으로 승격하지 않는다. 과거 행이 있는 스트림의 미발견 보고는 이력을 숨기지 않고 `stale`로 반영한다. 전송 분할 초기에 해당 스트림의 상태를 `receiving`(공개 DTO에서는 partial)으로 기록하며, 검증이 끝난 스캔의 heartbeat까지 `complete`로 승격하지 않는다. 행의 merge 충돌이 있다면 heartbeat도 이를 같은 스캔에서 숨길 수 없다.
- **순서와 ACK.** 요청 raw UTF-8 바이트의 SHA-256을 서버가 계산한다. 클라이언트는 같은 요청을 바이트 그대로 재전송한다. 최초 sequence=1. `seq=last+1`이면 대상 변경과 `ingest_agent_state`의 순번/digest/ACK를 한 write tx에 커밋한다. `seq=last` 및 digest 동일이면 저장된 200 ACK를 재전송한다. 동일 seq에서 본문이 다르면 `INGEST_SEQUENCE_CONFLICT`, 과거는 `INGEST_SEQUENCE_OLD`, 건너뜀은 `INGEST_SEQUENCE_GAP`. ACK는 `{sequence,bodySha256,acceptedAtUtc,writtenRows}`이고 tx 성공 이후만 보낸다. status 응답은 `{lastSequence,lastBodySha256,lastPushAtUtc,activeRebuild:{stageId,sessionKey,nextPart}|null}`이다. 상태 조회는 단일 read snapshot을 쓴다. 브라우저에는 이 프로토콜 식별자나 hash를 반환하지 않는다.
- **Codex replay.** 에이전트는 V1의 대표 파일/prefix와 완전한 같은 세션이라는 조건을 검증하고 `rebuild_begin→part…→commit`을 생성한다. Part index는 0부터 정확히 하나씩 증가하며 중복 row ID와 총량 초과는 트랜잭션 실패다. Commit은 expectedParts/expectedRows와 실제 counts를 검사한 후, 인덱스로 제한한 `provider='gpt' AND source='local_cli' AND stream='codex_rollout' AND scope_key=? AND session_key=?`의 기존 행만 삭제하고 stage를 한 SQL로 삽입한다. 다른 세션이나 공식/다른 로컬 스트림을 교체하지 않는다. 한 tx로 publish 상태와 ACK까지 커밋한다. 평상시 Codex append는 rows로 upsert, active rebuild 중인 같은 세션의 직접 upsert는 충돌이다. 파트 데이터와 이전 projection의 혼합은 UI에 나타나지 않는다. 완료된 stage 정리는 공개 row 교체와 분리한다.
- Vercel 기본 요청·응답 상한보다 작은 512 KiB로 ingest를 제한한다. content-length가 없거나 부정확해도 실제 body를 읽는 동안 제한하고, body/header의 키·토큰·원문은 로그에서 제외한다. [Vercel Functions 제한](https://vercel.com/docs/functions/limitations)


### 2.6 내 PC 실시간 푸시 에이전트

- `scripts/local-push-agent.ts`와 `npm run agent`를 추가한다. npm script는 `node --env-file-if-exists=.env.local --import tsx scripts/local-push-agent.ts`로 정의한다. 입력 환경은 `INGEST_TARGET_URL`(정확히 HTTPS origin + `/api/ingest`, query·fragment·userinfo 없음), `INGEST_AGENT_ID`, `INGEST_SECRET`, 선택 `AGENT_CLAUDE_ROOT`/`AGENT_CODEX_ROOT`/`AGENT_GEMINI_ROOT`. 미지정 root는 §2.1의 홈 경로를 사용한다. Vercel DB 키, 앱 비밀번호, API 공식 키와 별개로 실행한다. HTTP redirect를 거절하고 표준 TLS 검증을 유지한다. 시작 시 PC에서 관측한 정규화 사용량의 전송 대상 origin을 표시한다. 로그는 origin과 소스 별칭·숫자·고정 오류 코드만 기록한다.
- Web 서버와 에이전트가 같은 scanner·JSONL 프레이밍·provider 파서·멱등 병합 로직을 호출한다. Next의 `server-only` import에 의존하지 않는 Node 전용 수집 코어로 옮기고 웹용 감싸는 모듈은 계속 서버 경계를 지킨다. Cloud HTTP 처리에서 file scanner를 호출하지 않는다. Windows의 `fs.watch`는 스캔 시작 신호로만 사용한다. 시작 즉시 증분 스캔, 스트림별 5초 debounce(연속 이벤트가 와도 첫 이벤트 후 15초 이내 한 번 스캔 시작), 60초마다 목록 및 파일 보완 스캔. 감시 등록 실패/overflow/파일명 null/루트 부재 후 생성 시에도 보완 스캔은 지속한다. 전체 스캐너 한 개, 네 스트림에 스캔 예산을 공정하게 나누고 busy 동안 변경은 dirty 플래그에 합친다. 60초 heartbeat에서도 최신 스캔 진행과 통계를 보고한다.
- 에이전트 DB에는 V1 정규화와 파일 checkpoint 스키마를 재사용한다. 별도 agent migration에는 `agent_meta`(고정 agent ID, target origin 해시, 다음 할당 순번, 적용 ACK 순번, 마지막 성공), `agent_outbox`(순번 PK, body BLOB, SHA-256, bytes, 생성 시각, 재시도 횟수, 다음 시각), `agent_checkpoint_journal`(마지막 관련 순번, 로컬 checkpoint key, ACK 때 복제할 state), `agent_acked_checkpoints`(최종 서버 승인 체크포인트), `agent_process_lease`(한 프로세스, 소유권 token/만료) 테이블을 둔다. CHECK로 hash 길이, 양의 순번, byte cap을 확인한다. 로컬 상태 파일의 프로세스 lease는 30초 만료, 10초 갱신, 스캔 커밋·전송 시작 직전 소유권 확인. 두 번째 인스턴스는 실행 중이라고 종료한다.
- **실패 시 체크포인트.** 한 파일의 정규화 변경, scanner의 provisional offset, 전송용 바이트 직렬화, 필요한 모든 outbox 행과 journal을 같은 로컬 write tx에 커밋한다. 변경 사항이 관측됐으면 저장한 본문을 재사용할 수 있어야 offset이 전진한다. 서버 ACK를 받기 전에는 **원격 승인 체크포인트**를 전진시키지 않는다. 파일이 나중에 삭제되거나 감시 이벤트를 잃어도 durable outbox는 남는다. Codex 전체 교체는 begin→모든 part→commit의 마지막 ACK에 파일의 원격 승인 상태를 확정한다. 데이터 메시지 뒤에 그 스캔의 상태 메시지를 배치한다. 로컬 저장 트랜잭션이 실패하면 provisional 상태와 outbox 모두 이전 상태다.
- **전송.** 단일 FIFO sender가 가장 낮은 미확정 순번만 POST한다. 한 번에 요청 한 개, 15초 요청 제한. 서버에서 받은 `sequence`와 `bodySha256`를 대조한 뒤 ACK 순번이 로컬 last_acked_sequence+1인지 확인한 뒤 같은 로컬 tx로 ACK 복제와 outbox 삭제를 수행한다. 전송 중 종료 또는 서버 커밋 후 응답이 유실되면 재시작 후 같은 body를 재보낸다. 네트워크·408·429·5xx는 1초→2→4… 기본 최대 60초의 지수 backoff + 지터, 더 긴 `Retry-After`를 우선한다. 401, 형식 오류, 409 충돌, 413은 sender를 일시 정지하고 outbox를 보존한다. 읽기 전용 `status`로 원격 순번과 stage를 대조한다. 원격이 마지막 미확정 요청과 동일 순번·digest면 해당 요청을 바이트 그대로 재송신해 ACK를 복구한다. 예상에 없는 차이가 있으면 자동으로 로컬 순번을 올리거나 payload를 바꾸지 않는다.
- outbox soft cap은 **10,000개 또는 256 MiB**(둘 중 먼저)다. 파일 단위 계획이 한도를 초과하면 계획을 부분 커밋하지 않고 스캔 진척을 정지하며 `LOCAL_SCAN_LIMIT`을 알린다. 전송을 이어 가고 공간이 생기면 같은 파일부터 재개한다. 지원 범위를 넘는 한 Codex 세션 교체(100,000행)도 이전 remote 세션을 보존하고 경고한다. 이미 정규화해 durable queue에 커밋한 데이터의 재시도 유실 방지가 보장 범위다. 최초 스캔 이전에 삭제된 파일과 상태 DB/원본의 동시 소실은 복구할 수 없다. 상태 DB는 PC 백업에 포함한다. 연결 상태를 잃었을 때 저장된 outbox·로컬 DB를 먼저 복원하고, 같은 ID로 임의의 seq 초기화나 orphan stage 강제 publish를 하지 않는다.
- 신호 종료 시 감시·타이머를 닫고 새 스캔·전송을 중단한다. 진행 중 DB 트랜잭션은 원자적으로 닫히고 provisional/ACK 일관성이 유지된다. 파일 경로 해시와 메타데이터가 필요한 부분은 PC DB 안에 둔다. Cloud에 보내는 본문은 §2.5 allowlist로 만든다. Cloud UI는 스캔 시각/서버 수신 시각을 구분하고, 최근 정상 heartbeat 또는 실제 마감 스캔이 **180초**보다 오래되면 에이전트 상태를 지연됨/오프라인으로 표시한다. 과거 행은 유지하며 해당 스트림의 목표 상태는 자료 부족으로 내린다.


에이전트 DB의 부속 migration은 아래 열을 기준으로 한다. journal은 해당 파일/owner checkpoint 변경을 완결한 데이터 순번을 참조하며, 한 순번이 여러 checkpoint에 관련될 수 있다. 활성 outbox에 없는 과거 승인 상태는 별도 보존한다.

```sql
CREATE TABLE agent_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  agent_id TEXT NOT NULL CHECK(length(agent_id)=36),
  target_key TEXT NOT NULL CHECK(length(target_key)=64),
  next_sequence INTEGER NOT NULL CHECK(next_sequence>0),
  last_acked_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_acked_sequence>=0 AND last_acked_sequence<next_sequence),
  last_success_at_utc INTEGER
) STRICT;
CREATE TABLE agent_outbox (
  sequence INTEGER PRIMARY KEY CHECK(sequence>0),
  body BLOB NOT NULL,
  body_sha256 TEXT NOT NULL CHECK(length(body_sha256)=64),
  bytes INTEGER NOT NULL CHECK(bytes=length(body) AND bytes BETWEEN 1 AND 524288),
  queued_at_utc INTEGER NOT NULL CHECK(queued_at_utc>=0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at_utc INTEGER
) STRICT;
CREATE TABLE agent_checkpoint_journal (
  sequence INTEGER NOT NULL REFERENCES agent_outbox(sequence),
  checkpoint_key TEXT NOT NULL CHECK(length(checkpoint_key)=64),
  checkpoint_json TEXT NOT NULL CHECK(json_valid(checkpoint_json) AND json_type(checkpoint_json)='object'),
  PRIMARY KEY(sequence,checkpoint_key)
) STRICT;
CREATE TABLE agent_acked_checkpoints (
  checkpoint_key TEXT PRIMARY KEY CHECK(length(checkpoint_key)=64),
  acked_sequence INTEGER NOT NULL CHECK(acked_sequence>0),
  checkpoint_json TEXT NOT NULL CHECK(json_valid(checkpoint_json) AND json_type(checkpoint_json)='object')
) STRICT;
CREATE TABLE agent_process_lease (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  owner TEXT NOT NULL CHECK(length(owner)=36),
  expires_at_utc INTEGER NOT NULL CHECK(expires_at_utc>=0)
) STRICT;
```

ACK 트랜잭션은 journal 내용을 승인 체크포인트에 upsert한 뒤 journal을 제거하고 outbox를 제거한다. 이 순서는 외래키 및 원자성을 지킨다. 새 작업은 순번 할당과 outbox 저장을 동일 트랜잭션에서 처리한다. agent meta 초기화 시 target fingerprint는 HTTPS origin과 경로로 계산하고, 이후 변경은 다른 전송 대상으로 기존 outbox를 잘못 보내지 않도록 중단 사유다.

### 2.7 웹 자동 갱신 및 공식 API 스케줄러

**UI 폴링.**

- `/`와 `/providers/[provider]`는 서버 초기 DTO를 받은 다음 공통 브라우저 Poll Controller를 사용한다. Cloud 기본 켜짐, Local 기본 꺼짐. 사용자의 선택을 브라우저 `localStorage`의 동일 key로 보존한다. SSR·초기 hydration과 맞도록 클라이언트 mount 이후 읽고 저장이 막힌 환경에서는 세션 메모리로 동작한다. 데이터 및 자격증명을 localStorage에 넣지 않는다.
- 켜짐·`document.visibilityState==='visible'`·인증 유효일 때만 15초 cadence로 기존 GET API(현재 period/source/provider, 상세 첫 페이지 limit 유지)를 호출한다. 한 요청이 진행 중이면 겹치는 tick을 건너뛴다. 숨김/꺼짐/언마운트/필터·provider 변경 시 타이머 정리 및 `AbortController.abort()`, 이전 generation 응답 무시. 다시 켜짐/visible이 되면 즉시 한 번 갱신하고 15초 cadence로 복귀한다. 브라우저 fetch `cache:'no-store'`.
- 결과가 정상일 때 최신 DTO를 적용한다. 상세 첫 페이지의 행 목록이 바뀐 경우 기존 cursor 결과와 섞지 않고 첫 페이지로 리셋한다. provider·period·source·모드·조회 시작 시각과 첫 페이지 행이 모두 같으면 이미 펼친 목록과 cursor를 유지한다. KST 날짜 경계나 조회 범위 변경 시 cursor를 재설정한다. 사용자가 ‘더 보기’를 누른 실행 중에는 해당 테이블의 자동 초기화를 보류하되, 변한 첫 페이지 뒤에는 stale cursor를 재사용하지 않는다. 실패 시 이전 DTO와 마지막 성공 시각 유지, 인증 401은 폴링 중지 후 `/login` 이동, 기타 실패는 상태 표시 후 15/30/60초 간격(서버 Retry-After가 더 크면 우선)으로 재시도한다. Demo도 동일 조회 형식과 격리를 적용한다.
- 상단에 접근 가능한 On/Off 스위치와 마지막 화면 갱신 시각을 표시한다. 데이터의 관측 기준 시각과 에이전트 마지막 스캔/수신 시각을 별도로 유지한다. 작은 화면에서 페이지 가로 스크롤 없이 상태·필터·로그아웃·그래프에 접근한다. 넓은 표는 표 컨테이너에서만 가로 스크롤한다.

**공식 API 스케줄러.**

- canonical 인터페이스는 `POST /api/cron/sync`. 등록된 제공사의 공식 스트림 전체를 `runOfficialSync`로 호출한다. Local 스트림·머신 ingest·Demo 표시와 독립이다. route duration/분산 lease는 §2.2와 공유한다. 경합 409를 받은 스케줄러는 다음 주기로 넘기고, 결과에는 시도별 요약만 남긴다. 호출자의 종료/재시도가 결제·모델 호출을 발생시키지 않도록 읽기 전용 API만 사용한다.
- Vercel 내장 Cron은 **GET**을 보낸다. 기본 `CRON_TRANSPORT=post`에서는 외부 스케줄러가 위 POST를 호출하며 GET 405다. 별도로 `CRON_TRANSPORT=vercel`을 선택한 배포만 동일 경로의 GET을 지원한다. GET에도 같은 bearer/Host 검증·lease·no-store를 적용하고 User-Agent를 인증으로 사용하지 않는다. Vercel 운영자가 Production 환경 변수 이름을 `CRON_SECRET`로 설정하고 Vercel cron이 활성화된 경우 아래 선택적 설정을 배포에 포함한다. 내장 스케줄의 실제 production 호출 호스트는 APP_ORIGIN과 같아야 한다. 사용자 지정 도메인 때문에 두 호스트가 다르면 구성된 origin에 외부 POST를 사용한다.

```json
{ "crons": [{ "path": "/api/cron/sync", "schedule": "0 0 * * *" }] }
```

- 이 예시는 UTC 00:00(09:00 KST) 하루 한 번이다. Hobby는 실행 시각 정밀도가 시간 단위다. 시급 갱신은 승인·구성된 외부 scheduler가 HTTPS POST를 호출하도록 운영한다. GitHub Actions를 쓰는 경우 `CRON_SECRET`을 저장소 secret에, origin은 별도 변수에 두고 Authorization 원문 없이 상태 코드만 남긴다. 15초 화면 Polling은 스케줄러를 호출하지 않는다. [Vercel Cron 호출 방식](https://vercel.com/docs/schedules/cron-jobs) · [Cron 인증](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs) · [Hobby 제한](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

### 2.8 V1 공식 데이터 결함의 전환 기준

Cloud 화면이 같은 결함을 추가로 노출하지 않도록 해당 로직을 이관하며 다음 재현을 회귀로 고정한다. 과거 적재 데이터의 잘못된 값은 다음 검증된 정정 sync 범위에서 교체한다.

- Anthropic `data_refreshed_at:null`은 해당 조회 창에 집계본이 없거나 활동이 0건인 과거 구간일 때 나타날 수 있다. V2에서는 (a) 반환 `data` 배열에 행이 존재하는데 `data_refreshed_at:null`이거나, (b) 전체 조회 범위의 모든 페이지·chunk에서 유효한 `data_refreshed_at` 타임스탬프가 하나도 없이 명시적인 `null`만 관측된 경우, 빈 성공 스냅샷으로 기존 데이터를 지우지 않고 이전 행·coverage 전부를 보존하며 `UPSTREAM_DATA_NOT_READY`(재시도 가능)로 보고한다(이전 데이터가 없으면 미가용 표시). 반면 일부 과거 빈 chunk만 `data:[], data_refreshed_at:null`이고 다른 chunk에서 유효한 `data_refreshed_at`이 확인된 경우에는 빈 구간(0행)으로 정상 허용하되, 확인된 유효 watermark까지만 범위 행을 교체하고 그 이후 범위의 기존 행은 교체하지 않는다(`data_refreshed_at` 필드 자체가 생략된 합성 테스트 응답은 V1 기본 규칙 유지). ms가 있는 합법적 RFC3339 refresh timestamp는 초 단위 버킷으로 내리되 사용량 bucket 경계 검증은 엄격하게 유지한다. [Anthropic Analytics 레퍼런스](https://platform.claude.com/docs/en/api/http/beta/organization/analytics/usage/list)
- OpenAI Costs에서 동일 UTC 날짜 버킷이 두 페이지에 오면 정규화 금액이 같을 때 한 번만 저장한다. 값이 다르면 `UPSTREAM_SCHEMA`로 전체 교체를 거부한다. UTC 일 원본 및 KST 15시간·9시간 배분, 비용 예측 제한은 V1 계약을 유지한다. [OpenAI Costs 레퍼런스](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs/)
- Google Monitoring metrics scope가 다른 프로젝트를 포함할 수 있으므로 Vertex 및 Developer 쿼리의 모든 시계열 조회에 명시적으로 `project="<GCP_PROJECT_ID>"`를 결합한다. 같은 모델의 다른 프로젝트를 합산하지 않는다. Gemini Developer의 요청 전용 행은 `/providers/gemini` 상세 표에 `모델 미분류`로 나타나며 토큰 값은 null이다. [Google Monitoring project selector](https://docs.cloud.google.com/monitoring/api/v3/filters#project-selector)
- 선택 기간과 확인된 coverage가 겹치지 않는 경우 값을 null로 표시한다. 로그 부분 스캔으로 관측이 불완전하면 잔여율·예측은 자료 부족이다. 공급자 워터마크의 단순 지연과 스캔 누락을 구분한다. 유효하게 관측한 사용량이 이미 주 목표를 초과했으면 즉시 초과 표시한다. 예측값 자체는 6시간 이후부터 제시한다.


## 3. 수정 허용 범위 및 변경 금지 영역

| 영역 | 구현 파일/경계 |
| --- | --- |
| 공통 수집 | `src/server/adapters/local/{index,scanner,common,jsonl,antigravity}.ts` 및 Node 수집 코어, `src/server/sync/{local,run,streams}.ts` |
| DB·설정 | `src/server/db/*`, `src/server/context.ts`, `src/server/env.ts`, `db/migrations/002_*.sql`·`003_*.sql`, 별도 agent migration, `scripts/db-migrate.ts` |
| 인증·Cloud | `src/server/auth/*`, `src/server/security.ts`, `src/server/http.ts`, 보호 화면 및 Route Handlers, `src/app/login/page.tsx`, `/api/login`·`/api/logout`·`/api/ingest`·`/api/cron/sync`, 공식 동기화의 검증·커밋 경계 |
| 에이전트·UI | `scripts/local-push-agent.ts`, poll controller 및 대시보드/상세 페이지 사용부, 기존 설정 화면 분기와 Cloud 상태 표시 |
| 운영·검증 | `package*.json`, `next.config.ts`, 필요시 `tsconfig.json`·테스트 설정, `.env.example`, `.gitignore`, `README.md`, 테스트 및 합성 fixture. `vercel.json`은 내장 GET Cron을 선택하는 배포에만 포함한다. |

- V1의 `docs/SPEC.md`와 `docs/SPEC_V2_DRAFT.md`는 기준·근거로 보존한다. 기존 실데이터 파일·원본 로그·프로젝트 공유 설정은 보존한다. 실제 배포/DB 생성/키 발급/스케줄 활성화는 별도 승인된 운영 환경을 사용한다.
- Local은 기존 UX, DB 파일과 설정, quota/source/period 계약 및 포맷을 유지한다. 단일 사용자 모드, 네 로컬 수집 스트림, 3사 공식 API 범위에 한정한다. 새 계정 시스템, 공급사 구독 잔액, 에이전트 자동 설치·부팅 등록, WebSocket/SSE, 원격 CLI 파일 브라우저는 V2 범위 밖이다.
- `.env.example`은 변수명·빈 키·안전한 모드 예시를 포함한다. Local app, Cloud server, 로컬 agent의 필수값을 분리해 안내한다. `.gitignore`에 실제 환경 파일, 앱·에이전트 DB/sidecar, 원본 로그, credential JSON, 테스트 로컬 상태가 제외돼야 한다.
- V1에서 Windows Turbopack 실패와 webpack 성공을 재현한 결과를 반영해 V2의 생산 빌드 스크립트 `npm run build`는 `next build --webpack`으로 명시한다. 로컬 dev/start는 loopback 유지, Vercel은 Node.js Runtime과 프로젝트 설정 Node 24.x를 사용한다. 운영 비밀값은 서버 Production 환경에서 관리한다. [Vercel Node.js 버전](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)

## 4. 필수 검증 테스트 케이스 및 Milestones

기존 V1 15개 테스트 스위트(기준 182개 케이스)를 기능적으로 보존한다. 비동기 임시 DB로 fixture를 이관할 수 있지만 기존 사례를 제거하지 않는다. 단계마다 `npm ci`, lint, typecheck, Vitest, production build를 실행한다. 임시 DB·합성 로그·고정 시계/주입 fetch를 사용한다. Windows symlink/junction fixture에 필요한 권한이 없으면 제한 사유를 기록하고, 권한이 있는 별도 실행에서 해당 사례를 통과해야 한다.

### Phase 4 — Antigravity, libSQL, Cloud 로그인

| Vitest suite | 통과 기준 |
| --- | --- |
| `antigravity-transcript.test.ts` | 관측 형식·type 생략 호환, non-model·미완료·불명확 type 제외. 입력 100 / cache 30 / 출력 20은 150토큰·요청 1. cache 생략 0, 음수·정수 범위 초과 reject. 첫 관측이 KST 23:59:59이고 같은 step의 수정이 00:00 이후에 도착해도 한 행·첫 날짜. 원문 비노출. |
| `multi-root-scanner.test.ts` | canonical Antigravity 파일만 처리, full·chunks·symlink·경로 이탈 거부, Gemini CLI와 Antigravity 동시 사용 및 사용자 지정 Gemini root 통과. Antigravity만 있는 PC에서 complete와 미사용 CLI의 not_configured, 채택된 다른 스트림 실패 시 partial/목표 자료 부족. CRLF/UTF-8 tail, 동작 중 파일 교체/크기 제한 및 재시작 후 체크포인트 검증. |
| `libsql-migrations.integration.test.ts` | 깨끗한 file DB 설치, V1 SQLite 파일 복사본 업그레이드, 목표·행·offset·event_version 보존. migration 두 번과 충돌 시 안전, 복수 연결 snapshot 및 write rollback. unsafe integer와 비용 micros round-trip, date_kst 경계와 외래키/CHECK. Cloud의 schema 불일치 503. |
| `deployment-auth.integration.test.ts` | Local 정상 loopback 및 세 페이지 접근. Cloud 보호 페이지·직접 URL·RSC·API 차단, 로그인·cookie 보안 속성·만료·위변조·서버 재시작 뒤 유효성, 로그아웃 뒤 사본 거부. 다른 Origin·Host 차단 및 잘못된 모드 503. 두 인스턴스가 로그인 한도를 공유하고 raw IP·password·cookie는 공개 내용에 없다. |
| `cloud-official-regressions.test.ts` | GCP JSON credential 주입·유효성·원문 미노출, ADC 로컬 호환. Anthropic null watermark에서 기존 행 보존, OpenAI 반복 비용 1.25→1.25, GCP 여러 project 중 A=100만, Gemini 요청 42건 모델 미분류. 지연/불완전 관측과 주초 초과 알림 확인. 가짜 시계로 provider budget·staging 실패 rollback·lease fencing 확인. |

Phase 4 완료 조건은 Phase 4 DB 버전에서 Local과 Cloud 로그인/읽기/수동 공식 sync까지 검증하는 것이다. Phase 5의 머신 endpoint와 원격 PC 전송은 schema 003 적용 전까지 활성화하지 않는다.

### Phase 5 — 머신 ingest, 실시간 전송·화면, Cron

| Vitest suite | 통과 기준 |
| --- | --- |
| `ingest.contract.test.ts` | 인증 교차 사용·틀린 origin/host/환경, 미지원 stream/scope/unknown 필드, 200행/512 KiB 초과 거절. 정상 순번, 동일 재전송 ACK, 변형 replay·gap·old 거절. 서버 commit과 ACK를 같은 tx에서 검증하며 두 인스턴스 동시 수신 결과는 한 번 반영. |
| `ingest-projection.integration.test.ts` | Claude 스트리밍과 두 Gemini 스트림의 결정적 merge·최초 시각. Codex 200행을 넘는 교체 분할, 마지막 part 전 장애·순서 오류·count/ID 충돌·commit 직전 실패에서 이전 projection 보존. 성공 후 같은 세션만 원자 교체. Stage와 공식 snapshot/다른 세션 격리. heartbeat 지연에서 기존 행 보존·partial 및 노출 payload 안전성. |
| `local-push-agent.integration.test.ts` | 합성 네 스트림, 시작 backfill/디바운스/폴링 복구, watcher/파일 교체/Windows 권한 오류. 로컬 DB offset과 outbox rollback, 응답 유실 후 재시작 및 같은 바이트 재전송, 네트워크 장애 중 파일 삭제해도 outbox 복구, staging 마지막 ACK 전 원격 checkpoint 불변, queue 상한과 복구, 두 인스턴스 실행 제어. |
| `live-polling.test.tsx` | fake timers로 15초, no-overlap, 토글/저장, 숨김과 복귀, race·지연 응답·AbortSignal, 401 redirect, 5xx에서 이전 데이터 보존. 선택 필터 및 상세 pagination 유지. |
| `cron-and-cloud-security.integration.test.ts` | 같은 DB에서 manual/POST/조건부 GET 경합 하나만 실행, lease 인계 후 늦은 writer 거절, ingest와 공식 sync가 동시에 원천을 침범하지 않음. Cron의 Local scan 경로 차단. 잘못된/다른 머신 token 거절, 민감정보 canary가 HTML/RSC/JSON/정적 번들/서버 공개 로그에 나타나지 않음. Cloud에서 로컬 경로 정보·폼을 숨기고 클라이언트 변경 요청을 거절한다. |

**통합 인수 확인.** Windows 로컬 V1 DB 복사본의 호환성을 확인한다. 승인된 검증용 Turso/Vercel 환경에서 스키마 적용, 두 분리 인스턴스의 mutation/lease, 실제 HTTPS 로그인·로그아웃, 작은 화면(예: 390×844)의 필터·상태·읽기, 합성 PC 로그 1건의 push→commit→15초 갱신, 탭 background 정지, 승인된 스케줄 경로 1회를 확인한다. 접근 범위가 있는 공급사의 실제 공식 연결 테스트와 조회 비교를 추가한다. 자격증명이나 승인된 원격 환경이 없으면 그 항목과 이유를 `미실행`으로 기록한다.
