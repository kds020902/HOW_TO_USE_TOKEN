# AI Usage Dashboard 최종 구현 명세

확정일 2026-11-27 · 대상 Windows 로컬 단일 사용자 · 구현 담당 Claude Code

## 1. 목표 및 수용 기준

- Gemini(`gemini`), Anthropic Claude(`claude`), OpenAI GPT(`gpt`)의 관측 사용량을 `/`에 표시하고 제공사별 모델과 사용 패턴을 `/providers/[provider]`에서 분석한다. 설정과 수동 동기화는 `/settings`에서 제공한다.
- 공식 개발자 API, 로컬 CLI 로그, 데모를 지원한다. API 키가 없거나 단일 제공사만 연결된 경우에도 세 페이지가 동작한다. 빈 데이터, 연결 미설정, 부분 데이터, 실패 후 보존된 데이터, 보고된 0을 구분한다.
- 기간 필터는 `오늘`, `최근 7일`, `이번 달`이다. 별도로 월요일 시작 KST 달력 주를 제공사 카드의 주간 값과 주간 목표 및 소진 예측에 사용한다. 모든 토큰·요청 집계와 차트는 KST 기준이다. OpenAI 비용의 원천 단위와 KST 추정 방식은 `2.3에 명시한다.
- 할당량은 사용자가 정한 목표다. 공식 API의 비용은 별도 지표로 표시한다. 소비자 웹 세션, 쿠키, 비공개 OAuth, 구독 잔량·잔액 조회, 로컬 토큰 과금 환산은 범위 밖이다.
- Phase 1→2→3 순서로 구현하고 각 단계에서 `4의 자동 검증을 통과한다. 이 명세가 초안과 다른 경우 이 파일을 구현 기준으로 사용한다. `5에 변경 근거를 기록했다.

## 2. 입출력 및 제약

### 2.1 저장 모델과 정규화

- 저장 단위는 실제 관측 자료별 행이다. `metric=usage`는 토큰 또는 요청, `metric=cost`는 비용 전용이다. 비용 행의 `model`은 보고된 모델 또는 `__unattributed__`(모델 미배정), 사용 행은 보고된 모델 또는 `__unknown__`이다. 표시명만 변환한다. 시계열 `bucket_start_utc`는 Unix 초이며 `bucket_width_sec`는 3600/86400, 로컬 이벤트는 0이다.
- 아래의 토큰 필드는 서로 배타적이다. `input_uncached`는 캐시 읽기와 쓰기를 제외한 입력, `input_cached`는 캐시 읽기, `input_cache_write`는 캐시 생성, `output_visible`는 추론을 제외한 출력이다. `output_unclassified`는 출력 총량은 확인되지만 일반 출력과 추론을 분리할 수 없는 경우에만 사용한다. `reasoning`은 독립 집계 가능할 때만 채운다. `tokens_total`은 관측 범위 내 총량이다. 모델, 소스, 기간을 합칠 때 `tokens_total`을 합산한다.
- `null`은 제공되지 않았거나 분류 불가임을 뜻한다. 스키마가 특정 제공사에 대해 명시적으로 생략값을 0으로 정의하는 경우만 0으로 보정한다. total을 정확히 보고하면서 일부 세부 분류를 미제공한 경우 total은 보존한다. `token_coverage='input_only'`는 quota에서 관측된 입력의 일부, `full`은 해당 사용량 스트림에서 제공하는 입력과 출력 범위, `none`은 토큰 미제공을 뜻한다. 각 값은 JS 안전 정수로 검증한다. 다양한 계정의 동일 스트림을 혼합하지 않도록 `scope_key`는 환경에서 명시한 계정 별칭/GCP 프로젝트 ID로부터 `sha256`을 만든다. 키 교체 시 같은 계정은 별칭을 유지하고, 계정 변경 시 새 별칭을 사용한다. 실데이터 조회는 현재 공식 scope만 포함한다.
- 해시 입력은 UTF-8 `JSON.stringify` 배열이다. 해시 출력은 소문자 64자리 hex. 식별에 필요한 session/message ID는 해시 입력에만 쓰고, 프롬프트·응답·도구 입력과 출력은 저장하지 않는다. `model`은 BOM 없는 길이 1~128의 `[A-Za-z0-9._:/-]` 이름만 허용한다. 공백/제어문자/길이 초과는 `__unknown__`으로 처리한다. 외부에서 이 문서의 예약 모델 ID를 제공하면 `__unknown__`으로 취급한다.
- 비용은 부호 있는 USD 마이크로 단위(1 USD = 1,000,000)를 사용한다. 정규화 시 십진수 문자열로 해석하여 half-away-from-zero 방식으로 한 번 반올림한다. 집계는 정수 상태에서 한다. 잘못된 통화나 안전 범위 초과는 해당 공식 스트림 오류로 처리한다. 설정 한도는 양수이며 최대 소수점 6자리다. DTO 금액은 `costUsd` 등 USD 십진 문자열(정확히 6자리) 또는 `null`이다. 합계는 BigInt로 누적하고 카운트 DTO의 JS 안전 정수 초과는 `DATA_RANGE_EXCEEDED`로 처리한다.

#### SQLite 마이그레이션 001

```sql
CREATE TABLE usage_buckets (
  id TEXT PRIMARY KEY CHECK(length(id) = 64),
  provider TEXT NOT NULL CHECK(provider IN ('gemini','claude','gpt')),
  source TEXT NOT NULL CHECK(source IN ('official_api','local_cli','mock')),
  stream TEXT NOT NULL CHECK(length(stream) BETWEEN 1 AND 64),
  scope_key TEXT NOT NULL CHECK(length(scope_key) = 64),
  metric TEXT NOT NULL CHECK(metric IN ('usage','cost')),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 128),
  bucket_start_utc INTEGER NOT NULL CHECK(bucket_start_utc >= 0),
  bucket_width_sec INTEGER NOT NULL CHECK(bucket_width_sec IN (0,3600,86400)),
  date_kst TEXT GENERATED ALWAYS AS (
    strftime('%Y-%m-%d', bucket_start_utc, 'unixepoch', '+9 hours')
  ) STORED NOT NULL,
  token_coverage TEXT NOT NULL CHECK(token_coverage IN ('full','input_only','none')),
  input_uncached INTEGER CHECK(input_uncached >= 0),
  input_cached INTEGER CHECK(input_cached >= 0),
  input_cache_write INTEGER CHECK(input_cache_write >= 0),
  output_visible INTEGER CHECK(output_visible >= 0),
  output_unclassified INTEGER CHECK(output_unclassified >= 0),
  reasoning INTEGER CHECK(reasoning >= 0),
  tokens_total INTEGER CHECK(tokens_total >= 0),
  request_count INTEGER CHECK(request_count >= 0),
  cost_usd_micros INTEGER,
  session_key TEXT CHECK(session_key IS NULL OR length(session_key) = 64),
  observed_at_utc INTEGER NOT NULL CHECK(observed_at_utc >= 0),
  CHECK((source = 'local_cli' AND bucket_width_sec = 0 AND session_key IS NOT NULL)
     OR (source <> 'local_cli' AND bucket_width_sec IN (3600,86400) AND session_key IS NULL)),
  CHECK((metric = 'cost' AND source <> 'local_cli' AND cost_usd_micros IS NOT NULL
          AND request_count IS NULL AND token_coverage = 'none')
     OR (metric = 'usage' AND cost_usd_micros IS NULL
          AND (request_count IS NOT NULL OR tokens_total IS NOT NULL))),
  CHECK((tokens_total IS NULL AND token_coverage = 'none'
          AND input_uncached IS NULL AND input_cached IS NULL AND input_cache_write IS NULL
          AND output_visible IS NULL AND output_unclassified IS NULL AND reasoning IS NULL)
     OR (tokens_total IS NOT NULL AND token_coverage <> 'none'
          AND tokens_total >= coalesce(input_uncached,0) + coalesce(input_cached,0)
            + coalesce(input_cache_write,0) + coalesce(output_visible,0)
            + coalesce(output_unclassified,0) + coalesce(reasoning,0))),
  CHECK(output_unclassified IS NULL OR (output_visible IS NULL AND reasoning IS NULL))
) STRICT;

CREATE INDEX usage_by_source_time ON usage_buckets(source, provider, bucket_start_utc, metric);
CREATE INDEX usage_by_stream_range ON usage_buckets(provider, source, stream, scope_key, bucket_start_utc);
CREATE INDEX usage_by_session ON usage_buckets(provider, source, stream, session_key);

CREATE TABLE quota_configs (
  provider TEXT NOT NULL CHECK(provider IN ('gemini','claude','gpt')),
  source_scope TEXT NOT NULL CHECK(source_scope IN ('all','official_api','local_cli')),
  period TEXT NOT NULL CHECK(period IN ('day','week','month')),
  metric TEXT NOT NULL CHECK(metric IN ('tokens','usd')),
  limit_value INTEGER NOT NULL CHECK(limit_value BETWEEN 1 AND 9007199254740991),
  updated_at_utc INTEGER NOT NULL CHECK(updated_at_utc >= 0),
  PRIMARY KEY(provider, source_scope, period, metric),
  CHECK(metric <> 'usd' OR (source_scope = 'official_api' AND provider <> 'gemini'))
) STRICT;

CREATE TABLE sync_checkpoints (
  provider TEXT NOT NULL CHECK(provider IN ('gemini','claude','gpt')),
  source TEXT NOT NULL CHECK(source IN ('official_api','local_cli')),
  stream TEXT NOT NULL CHECK(length(stream) BETWEEN 1 AND 64),
  scope_key TEXT NOT NULL CHECK(length(scope_key) = 64),
  item_key TEXT NOT NULL CHECK(length(item_key) = 64),
  status TEXT NOT NULL CHECK(status IN ('ok','partial','error')),
  error_code TEXT,
  last_attempt_utc INTEGER NOT NULL CHECK(last_attempt_utc >= 0),
  last_success_utc INTEGER CHECK(last_success_utc >= 0),
  coverage_start_utc INTEGER,
  coverage_end_utc INTEGER,
  file_identity TEXT,
  offset_bytes INTEGER CHECK(offset_bytes >= 0),
  file_size_bytes INTEGER CHECK(file_size_bytes >= 0),
  mtime_ns TEXT,
  prefix_sha256 TEXT CHECK(prefix_sha256 IS NULL OR length(prefix_sha256) = 64),
  parser_version INTEGER CHECK(parser_version >= 1),
  state_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(state_json) AND json_type(state_json) = 'object'),
  PRIMARY KEY(provider, source, stream, scope_key, item_key),
  CHECK((coverage_start_utc IS NULL AND coverage_end_utc IS NULL)
     OR (source = 'official_api' AND coverage_start_utc IS NOT NULL AND coverage_end_utc IS NOT NULL
         AND coverage_start_utc >= 0 AND coverage_end_utc > coverage_start_utc)),
  CHECK((source = 'official_api' AND file_identity IS NULL AND offset_bytes IS NULL
         AND file_size_bytes IS NULL AND mtime_ns IS NULL AND prefix_sha256 IS NULL AND parser_version IS NULL)
     OR (source = 'local_cli' AND ((offset_bytes IS NULL AND file_size_bytes IS NULL AND prefix_sha256 IS NULL)
         OR (offset_bytes IS NOT NULL AND file_size_bytes IS NOT NULL AND offset_bytes <= file_size_bytes
             AND prefix_sha256 IS NOT NULL AND parser_version IS NOT NULL))))
) STRICT;

CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  demo_enabled INTEGER NOT NULL CHECK(demo_enabled IN (0,1)),
  claude_root TEXT,
  codex_root TEXT,
  gemini_root TEXT
) STRICT;

INSERT INTO app_settings(id, demo_enabled) VALUES (1, 0);
```

- `app_settings`는 데모 토글과 수동 경로의 재시작 후 복원용이다. API 자격증명은 환경에만 둔다. `null` 경로는 자동 감지다. 로컬 전체 경로는 설정 화면에서만 보여 주고, 로그 경로나 upstream 원문은 다른 DTO에 포함하지 않는다.
- `db/migrations/001_init.sql`을 `BEGIN IMMEDIATE` 트랜잭션에서 적용하고 `PRAGMA user_version=1`을 설정한다. 연결에서 `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`을 설정한다. `data/usage.db` 단일 파일을 사용한다. 테스트는 임시 파일과 주입한 시계를 사용한다. 마이그레이션 반복 실행은 `user_version` 검사로 건너뛴다.
- 공식 행 ID는 `sha256([1,provider,'official_api',scopeKey,stream,startUtc,width,model])`이다. 스트림별·동일 scope 내 완전한 조회 범위를 모두 내려받아 검증한 뒤, `[start,end)` 기존 행을 삭제하고 새 스냅샷과 체크포인트를 같은 트랜잭션에 반영한다. 빈 성공 스냅샷도 이전 범위의 행을 제거한다. 실패한 스트림은 기존 행·coverage를 보존하고 마지막 시도/오류만 갱신한다. 여러 스트림 중 하나의 실패가 다른 스트림의 성공을 막지 않는다.
- 로컬 `scope_key`는 `sha256([1,provider,'device'])`이다. `session_key`는 `sha256([1,provider,sessionId])`이다. `item_key`는 `sha256([1,provider,canonicalPath])`이다. 동일 경로의 레코드 순번·바이트 오프셋은 체크포인트이고, 행 ID 구성에는 사용하지 않는다. `INSERT ... ON CONFLICT(id) DO UPDATE`에서 값은 더하지 않고 교체한다. 제공사별 교체 조건은 `2.5를 따른다.

### 2.2 기간, 잔여 목표, 소진 속도

하나의 요청·동기화마다 서버에서 `nowMs`를 한 번 고정한다. KST 이동 `tK = tUtc + 9h` 후 UTC 달력 연산으로 날짜·월·요일을 구하고, KST 경계를 UTC로 돌릴 때 9h를 뺀다. 시스템 시간대와 무관하다. 모든 기간은 `[start,end)`이며 읽기 종료는 `min(end,now)`다.

| 식별자 | 기간 | 사용처 |
| --- | --- | --- |
| `today` | KST 오늘 00:00 ~ 다음 00:00 | 필터, 일간 목표 |
| `last7` | KST 오늘 포함 직전 7일, 오늘-6일 00:00 ~ 내일 00:00 | 추이 및 사용량 KPI |
| `month` | KST 이번 달 1일 00:00 ~ 다음 달 1일 00:00 | 필터, 월간 목표 |
| `week` | KST 이번 주 월요일 00:00 ~ 다음 월요일 00:00, 604800초 | 카드, 주간 목표 및 예측 |

- 시간 사용 행은 시작 시각을 사용한다. UTC 1시간 경계는 KST 정시에 일치한다. 로컬 이벤트는 실제 시각을 사용한다. UTC 86400초 비용 행의 `date_kst`는 원본 시작의 색인용 값이다. KST 비용은 `2.3의 배분으로 계산한다. `last7` 화면의 주간 목표 박스에 `이번 주 (월–일)` 및 날짜 범위를 표시한다. 카드의 오늘·이번 주는 글로벌 기간과 별개이며 소스 필터를 따른다.
- 소스 열거형은 `all|official_api|local_cli`. Live `all`은 두 소스의 관측 합이다. 동일 작업이 양쪽에 잡힐 수 있음을 표시하고 공통 거래 ID가 없는 소스 간 중복 제거는 시도하지 않는다. Demo는 synthetic 행만 사용한다. Demo에서 하위 소스 필터와 테스트·실동기화 버튼은 비활성이고 `source=all`로 정규화한다.
- KPI `tokensTotal`은 관측 값 합 또는 `null`이다. `coverage`는 `complete|partial|unavailable`. 하나 이상의 스트림만 유효하거나 토큰 관측 범위가 `input_only`이면 `partial`이다. 공식 데이터는 `coverage_start/end`로 시간 범위를 판단한다. Local coverage는 파일 스캔 성공 여부 및 파서 오류에 기반하며, CLI 보존 범위 밖의 미수집 사용량은 알 수 없다는 안내를 표시한다. 완전히 스캔한 빈 경로나 공식 성공 범위의 빈 결과는 해당 지표를 제공하는 스트림에서 0으로 표시할 수 있다. 미설정·미지원은 `null`이다. 부분 합계에는 범위와 부분 배지를 표시한다.
- 토큰 목표(`metric='tokens'`)는 `(provider, source_scope, period, 'tokens')`의 정확한 키로 조회하며 `all`, API, CLI의 토큰 한도를 독립 설정한다. USD 한도(`metric='usd'`)는 DB에 `source_scope='official_api'`로만 저장하며, 화면 필터가 `all` 또는 `official_api`일 때 모두 `(provider, 'official_api', period, 'usd')` 키를 조회해 API 비용과 비교 노출한다(`local_cli` 보기에서는 숨김). Gemini는 비용 스트림을 제공하지 않으므로 USD 목표는 UI와 API, DB 제약 모두에서 허용하지 않는다. Demo는 고정 목표를 사용한다. 설정 미지정은 `no_limit`이다. 선택된 소스 중 연결·활성화된 스트림이 실패했거나 해당 목표에 필요한 관측값을 완성하지 못하면 `insufficient_data`로 표시하고 백분율/예측은 `null`이다. 공식 집계의 최신 미완결 버킷은 `asOfUtc`로 명시하고 `2.3 규칙에 따라 지연을 반영한다.
- 목표 값 `L>0`, 관측 사용량 `U`에 대해 `usedPct=100*U/L`, `remainingPct=clamp(100-usedPct,0,100)`, `remaining=max(L-U,0)`, `exceeded=(U>L)`. USD 원천의 음수 조정은 비용 KPI에 유지하고, 목표 비교의 `U`에만 `max(0, netCost)`를 적용한다. 화면 소수점 한 자리 반올림은 표시 시점에만 적용한다.
- 통합 토큰 잔여율은 비교 가능한 설정이 있는 제공사 집합 `Q`의 `clamp(100*(1-SUM(U_Q)/SUM(L_Q)),0,100)`이다. 비교 불가 제공사가 빠지면 `N/3 제공사`와 이름을 표시한다. 미설정 제공사의 사용량을 분자에 포함하지 않는다. `Q`가 비어 있으면 `null`. USD와 토큰 한도를 합산하지 않는다.
- 주간 burn-rate는 목표와 같은 소스/단위로 산출한다. 데이터 기준 시각 `A`는 해당 목표에 필요한 연결 스트림 중 가장 늦게까지 일관된 관측을 갖는 공통 종료 시각(최솟값)이며 `now`로 상한을 둔다. `U`도 반드시 `[weekStart,A)`에서 재집계한다. `E=A-weekStart`. `E≥21600`이고 목표 및 자료가 유효할 때 `perDay=U*86400/E`, `projected=U*604800/E`, `projectedPct=100*projected/L`, `pace=projected/L`이다. 알림은 현재 관측 `U>L`이면 즉시 `exceeded`, 그 외에 `projected>L`이면 `at_risk`, 이외 `on_track`. 자료 부족이면 `insufficient_data`, 목표 없음은 `no_limit`. 데모는 고정된 공통 관측 종료 시각으로 항상 재현 가능하게 한다. 이 계산은 일정한 소비 속도 가정의 예측이다.
- 기준 예시에서 월요일 00:00 KST부터 수요일 00:00 KST까지 400토큰, 주간 한도 1000이면 잔여 60%, 일 200, 주 1400, 예상 140%, `at_risk`다. `U=L`은 0% 잔여, 소비 초과는 아니다.

### 2.3 비용과 지연

- OpenAI costs의 UTC 날짜 버킷 원본을 한 행으로 보존한다. 마감된 UTC 일만 적재한다. 손실 없이 KST 날짜에 배분하는 V1 추정은 UTC 일의 첫 15시간을 첫 KST 날짜에, 나머지 9시간을 다음 KST 날짜에 배정한다. 첫 몫은 `roundHalfAway(micros*15/24)`, 둘째 몫은 원본에서 첫 몫을 뺀 값이다. 시간 블록이 기간 경계에 걸릴 때는 전체 금액 분할 기준을 먼저 고정하고 포함되는 KST 날짜 몫만 합한다. `costBasis='estimated_utc_daily'`와 `UTC 일 비용 시간 비례 추정`을 KPI·USD 목표에 표시한다. 이 비용은 시간대별 차트 및 주간 burn-rate에서 빼고, OpenAI USD 주간 burn-rate는 `insufficient_data`로 반환한다. 공식 일 비용의 전체 원본 합과 KST 추정치가 다른 기간을 설명할 때 UTC 보조 범위를 표시한다.
- Claude Analytics 비용은 보고된 1시간 버킷을 그대로 KST 날짜로 매핑한다. Gemini 공식 비용은 `null`이다. 소스 `local_cli`의 전체 비용은 `null`이다. `all`/API 비용은 확인된 API 비용만 합산하며 빠진 제공사를 표시한다. 정확한 비용 행만 있으면 `costBasis='reported_hourly'`, 추정분 포함 시 `estimated_utc_daily`, 데모 `demo`, 전체 비용 부재 `null`.
- 처리할 공식 종료 시각 `floorToBucket(now)`, 최초 요청 범위는 KST 오늘-35일 00:00부터다. OpenAI 비용 시작만 더 이른 UTC 자정으로 내린다. Claude 조회 가능 최솟값은 `2026-01-01T00:00Z`와 `now-365일` 중 늦은 정시 경계다. 실패 시 과거 캐시는 화면에 보존한다. Stream coverage의 최신 시각은 조회 성공 경계와 상류 확정 지연 중 작은 값이다. 부분 자료 판단과 예측은 동일한 coverage를 사용한다.
- 지연 기준은 앱에서 정한 보수적 표시 정책이다. OpenAI 사용량은 요청 종료보다 2시간 앞까지, 비용은 최근 닫힌 UTC 날짜를 포함한 조회 범위에서 UTC 현재 자정까지만 사용하고 동기화 후 변경될 수 있음을 표시한다. Anthropic은 관측 기준 시각(`asOfUtc`)을 `floorHour(min(queryEnd, data_refreshed_at ?? (queryEnd-1h)))`로 두어 오늘(일간)·주간 목표 및 burn-rate 계산이 영구 `insufficient_data`에 빠지지 않게 하되, 확정(`complete`) 워터마크는 `floorHour(min(queryEnd, data_refreshed_at ?? queryEnd)-24h)`로 두어 최근 24시간 이내 버킷이 포함되면 `coverage='partial'`(24h 정산 지연 가능 안내)로 표시한다. Google은 `queryEnd-1h`까지다. 동기화 매번 최근 35일 범위를 다시 받아 소급 정정을 반영한다. 현재 값이 확정 범위보다 최신이면 `partial`인 관측값으로 표시한다. 오늘 범위 시작 이후 유효한 관측 자료(`asOfUtc` 기준)가 일부라도 있으면 목표 수치는 `asOfUtc`까지로 표시할 수 있다. 그 이전 범위를 빠짐없이 덮어야 하며, 자료가 전혀 없으면 `insufficient_data`다. OpenAI USD 잔여율은 배분이 가능한 닫힌 UTC 일과 겹치는 KST 날짜 몫을 사용하고 지연 경계 및 추정 배지를 표시한다.


### 2.4 공식 어댑터 및 동기화 계약

```ts
type Provider = 'gemini' | 'claude' | 'gpt';
type SourceFilter = 'all' | 'official_api' | 'local_cli';
type Range = { startUtc: number; endUtc: number };
type OfficialStream =
  | 'openai_completions' | 'openai_costs'
  | 'anthropic_usage' | 'anthropic_cost'
  | 'google_vertex' | 'google_developer_requests' | 'google_developer_input';
type CollectCtx = {
  nowUtc: number;
  signal: AbortSignal;
  fetch: typeof fetch;
};
type Snapshot = {
  rows: NormalizedRow[];
  range: Range;
  coverage: Range | null;
  upstreamWatermarkUtc: number | null;
};
interface OfficialAdapter {
  provider: Provider;
  streams(): readonly OfficialStream[];
  collect(stream: OfficialStream, range: Range, ctx: CollectCtx): Promise<Snapshot>;
  probe(stream: OfficialStream, ctx: CollectCtx): Promise<'available' | 'empty'>;
}
```

`NormalizedRow`는 `usage_buckets`의 camelCase 타입이며 생성열 `dateKst`는 쓰기에서 제외한다. `probe`는 최근 완결 1개 버킷(일 비용은 직전 UTC 일)에서 목록 쿼리로 검증한다. 공식 endpoint를 호출하는 것 외에는 쓰기·과금 발생 작업을 하지 않는다. `probe`는 연결 검증 행(원래 item과 별도)을 갱신하며 usage나 동기화 watermark에 영향을 주지 않는다.

| 어댑터 | 요청과 페이지 | 매핑 |
| --- | --- | --- |
| OpenAI usage | `GET https://api.openai.com/v1/organization/usage/completions`. `Authorization: Bearer $OPENAI_ADMIN_KEY`. Unix 초 `start_time` 포함, `end_time` 배제, `bucket_width=1h`, `group_by=model`, `limit=168`, 7일 이하 chunk. `data[].{start_time,end_time,results}`, `has_more/next_page→page`. | `input=input_tokens`, `cached=input_cached_tokens ?? 0`, `write=input_cache_write_tokens ?? null`. `uncached`는 응답에 `input_uncached_tokens`가 있으면 우선 사용하고, 없으면 `input - cached - coalesce(write, 0)`으로 계산한다(음수면 `UPSTREAM_SCHEMA` 오류, `write` 미제공 시 `write`만 `null` 유지). 모델별 `num_model_requests`. `output_tokens`는 `output_unclassified`이며 `total=input+output`. |
| OpenAI cost | `GET https://api.openai.com/v1/organization/costs`. 동일 인증, `start_time,end_time,bucket_width=1d,limit=31`, 그룹화 없음. UTC 날짜 단위로 조회. 비용 `results[].amount.{value,currency}`. | `currency=usd`, `value`는 USD 단위. 결과를 UTC 날짜 안에서 합쳐 비용 전용 행 한 개로 저장. 반환 행이 없으면 성공 범위 내 0, 금액 누락 행은 스키마 오류. 모델은 `__unattributed__`. |
| Anthropic usage | `GET https://api.anthropic.com/v1/organizations/analytics/usage`. `x-api-key: $ANTHROPIC_ADMIN_KEY`, `anthropic-version: 2026-10-21`, `anthropic-beta: analytics-usage-cost-2026-08-24`. RFC 3339 `starting_at,ending_at`, `time_bucket_width=1h`, `group_by[]=model`, `limit=1000`, 범위 31일 이하, chunk 최대 7일. flat `data[].{starting_at,ending_at,group,usage}`, `has_more/next_page→page`. | `uncached=usage.uncached_input_tokens`, `cached=usage.cache_read_input_tokens`, `write=sum(usage.cache_creation.ephemeral_1h_input_tokens, ephemeral_5m_input_tokens)`, `output_unclassified=usage.output_tokens`, `requests=usage.requests`, `total=usage.total_tokens`. 보고 total이 구성요소보다 작으면 오류이며 더 크면 분류되지 않은 차이를 보존한다. `group.model=null`은 `__unknown__`. |
| Anthropic cost | `GET https://api.anthropic.com/v1/organizations/analytics/cost`. usage와 동일 헤더·기간·시간 단위 및 `group_by[]=model`. flat `data[].cost.{amount,currency}`. | 통화 `USD`, `amount`는 **fractional cents**. `41280.000000` → `412.800000 USD`. 할인 후·크레딧 전 비용만 보존한다. `list_amount`와 `cost.requests`는 집계에 쓰지 않는다. `group.model=null`은 `__unattributed__`. |
| Gemini Vertex | `GET https://monitoring.googleapis.com/v3/projects/{GCP_PROJECT_ID}/timeSeries`. ADC(`google-auth-library`, scope `https://www.googleapis.com/auth/monitoring.read`, 프로젝트 `roles/monitoring.viewer`). `view=FULL`, `interval.startTime/endTime` RFC 3339, `aggregation.alignmentPeriod=3600s`, `aggregation.perSeriesAligner=ALIGN_SUM`. 단일 `metric.type` 및 `resource.type=aiplatform.googleapis.com/PublisherModel`, `resource.labels.publisher=google`. `publisher/online_serving/token_count`와 `publisher/online_serving/model_invocation_count`를 각각 전체 접두사 `aiplatform.googleapis.com/`로 조회한다. `nextPageToken→pageToken`. | `resource.labels.model_user_id`의 `gemini-` 모델만. `metric.labels.type=input/output`에서 입력·출력 총량. 세분화 미제공으로 `tokens_total=input+output`, `output_unclassified=output`, 입력은 원천 total에서 복원해 UI에 제공(세부 입력 필드는 `null`). 요청 지표는 독립적으로 합해 `request_count`. 같은 시각·모델에 대해 입력/출력/요청 세 범주를 outer join. 토큰 포인트가 하나라도 있으면 해당 입력/출력의 시계열이 비어 있는 쪽을 0으로 본다. 요청만 있는 버킷의 토큰은 `null`. 두 metric 조회 중 하나가 실패하면 Vertex 스냅샷을 갱신하지 않는다. |
| Gemini Developer | 동일 Monitoring REST·ADC·시간 집계. 요청은 `serviceruntime.googleapis.com/api/request_count`, `resource.type=consumed_api`, `resource.labels.service=generativelanguage.googleapis.com`, `resource.labels.project_id={GCP_PROJECT_ID}`. | 모델 미제공 요청 카운트를 `__unknown__`으로 저장. 제공하는 카운트는 서비스 API 호출이며 Vertex 모델 호출 카운트와 범위가 다르다. 토큰·비용은 기본 미제공. |
| Gemini Developer 입력(옵션) | `GCP_DEVELOPER_INPUT_METRIC`이 설정되면 `generativelanguage.googleapis.com/quota/generate_content_paid_tier_2_input_token_count/usage` 또는 `.../quota/generate_content_paid_tier_3_input_token_count/usage` 중 구성한 하나를 조회한다. `resource.type=generativelanguage.googleapis.com/Location`, `metric.labels.limit_name={GCP_DEVELOPER_LIMIT_NAME}` 한 가지를 필수로 고정한다. | `metric.labels.model`과 aligned DELTA `int64Value`를 사용한다. `tokens_total=input`, `token_coverage=input_only`. 총 토큰/완전한 입력으로 표현하지 않는다. 한 모델에 여러 limit을 동시에 합산하지 않고 미설정 시 이 스트림은 비활성이다. 한도 및 초과 메트릭은 목표 계산에 영향을 주지 않는다. |

공식 문서 링크와 적용 근거는 `5에 있다. OpenAI 비용에는 모델 그룹화가 없고 Anthropic 비용 단위는 USD 본체가 아닌 미국 센트 분수다. OpenAI와 Anthropic은 Console 조직 Admin 키만 사용한다. Anthropic legacy는 자동 fallback 시 응답·범위가 달라 V1에서 호출하지 않는다. Beta/버전 오류는 독립 상태로 노출한다. Google은 `GCP_MONITORING_MODE=vertex|developer` 한 가지만 선택하며 활성 scope 해시의 구성에 프로젝트·모드 및 옵션 metric/limit을 포함한다. 이유는 현재 활성 scope의 서로 다른 계량 정의를 혼합하지 않기 위해서다.

**공통 검증.** 공식 JSON에서 Zod로 소비 필드만 검증한다. 미지 필드는 폐기한다. span·정시 경계·페이지 형식 및 expected currency를 확인한다. 동일 응답 버킷·행이 다시 나오면 정규화 값이 같은 경우만 중복을 무시하며 충돌하면 `UPSTREAM_SCHEMA`. OpenAI cost는 모델 대신 provider 일 합계만 보존하므로 원본 일 버킷 내 결과 합을 만든 뒤 버킷 중복을 비교한다. Anthropic refresh timestamp는 모든 페이지/청크 중 가장 이른 유효 값으로 계산하며, HTTP 410 cursor 만료는 해당 chunk를 첫 페이지부터 한 번 재시작한다. 이후에도 실패하면 전체 스트림 스냅샷을 폐기한다. 불완전하거나 반복 cursor는 오류다. 한 stream은 최대 200페이지/10만 정규화 행을 허용하고 초과 시 `UPSTREAM_LIMIT`. 본문은 페이지당 16 MiB 상한. 페이지 수치는 중복·재시도를 포함해 카운트한다.

Google aligned 포인트는 `point.interval.endTime`−3600을 bucket start로 사용하고 `startTime`이 있으면 같은 시각인지 확인한다. `endTime`이 정시이면서 `range.start<endTime≤range.end`인 포인트만 집계한다. `value.int64Value`는 범위 검증 후 정수로 변환한다. series 식별은 metric/resource type 및 각 labels(키 정렬)와 point endTime을 함께 쓰고 중복은 제거한다. region·modality 등 별개 series만 모델·시간에 합산한다. `executionErrors`, `unreachable` 등 응답의 부분 오류가 있으면 성공 처리하지 않는다. Google project와 limit 필터 문자열은 허용 문자를 검증하고 JSON 문자열 리터럴로 인코딩한다. 모니터링 빈 성공으로 전체 연결 오류를 만들지 않으며 요청/토큰 범위는 화면에 표시한다.

**동기화 실행.** `POST /api/sync`만 Live 읽기/수집을 시작한다. 단일 앱 프로세스 운영을 기본으로 하며 하나의 프로세스 수준 mutex를 sync·probe·설정 쓰기가 공유한다. 요청이 진행 중이면 `409/SYNC_IN_PROGRESS`. DB 트랜잭션 내에서 네트워크/파일을 기다리지 않는다. API 기본 GET은 고정 HTTPS origin, redirect 거절, 페이지당 15초 제한, 전체 공식 provider 90초/전체 동기화 5분 상한. HTTP 429/5xx·일시 네트워크 실패만 최초 1회+최대 2회(500ms, 1000ms 이후, `Retry-After`가 있으면 그 기한 이후, 남은 예산을 넘기면 즉시 실패). 파일 스캔의 작업 예산 및 보존 규칙은 `2.5에 있다. 클라이언트 요청 중단 시 신규 I/O 중지, 완료 트랜잭션은 유지한다.

### 2.5 로컬 CLI 파서 및 파일 체크포인트

```ts
type LocalStream = 'claude_transcript' | 'codex_rollout' | 'gemini_chat';
type FileCheckpoint = {
  canonicalPathKey: string;
  fileIdentity: string | null;
  offsetBytes: number;
  sizeBytes: number;
  mtimeNs: string;
  prefixSha256: string;
  parserVersion: number;
  state: LocalParserState;
};
interface LocalParser {
  stream: LocalStream;
  scan(input: {
    bytes: AsyncIterable<Uint8Array>;
    mode: 'append' | 'replay';
    checkpoint: FileCheckpoint | null;
    signal: AbortSignal;
  }): Promise<{ rows: NormalizedRow[]; state: LocalParserState;
                nextOffsetBytes: number; warnings: ParserWarning[] }>;
}
```

- 시작 홈은 `os.homedir()`를 쓰고 테스트는 주입한다. 기본 root `.claude`, `.codex`, `.gemini`. 설정 키 `gpt`는 `app_settings.codex_root`에 매핑한다. 수동 경로는 각각 같은 root 구조를 가리킨다. Claude는 `projects/**` 아래의 `.jsonl`(subagents 포함), Codex는 `sessions/YYYY/MM/DD`의 `rollout-*.jsonl`, Gemini는 `tmp/{project}/chats`와 하위 `agents` 폴더의 `session-*.json`/`.jsonl`을 읽는다. Codex `archived_sessions`와 다른 타사 로그는 V1 범위 밖이다. 재귀 깊이 16, 한 번에 정렬된 목록 최대 10,000개, 초과 시 부분 수집으로 표시한다.
- 입력 root의 권한은 현재 OS 사용자로 한정한다. Windows 드라이브 절대경로 또는 해당 OS의 절대경로를 받는다. UNC/장치 경로/상대경로·NUL·환경변수 표현을 받지 않는다. `realpath`로 root와 파일을 확인해 path boundary를 검사한다. root 아래 심볼릭 링크·junction·reparse 경로는 따라가지 않는다. Windows 경로는 realpath를 비교용으로 대소문자 정규화한다. 파일을 열린 핸들에서 읽고 stat의 size, mtimeNs, ctimeNs, 가능하면 dev/ino를 비교한다. stat 및 동일 prefix 검사로 읽는 중 교체·수정이 감지되면 해당 파일을 커밋하지 않고 다음 sync에서 다시 읽는다.
- JSONL 프레이밍은 UTF-8 바이트 기준 LF(옵션 CRLF), 시작 BOM 1회 허용, invalid UTF-8은 손상 레코드다. `offset_bytes`는 커밋한 마지막 LF 직후다. LF 없는 끝은 다음 스캔까지 보류하며 `FILE_PENDING_TAIL`을 기록한다. 커밋한 prefix SHA-256을 새 파일의 `[0,offset_bytes)`와 비교한다. 오프셋까지 동일하면 suffix만 역직렬화하고 metadata와 hash는 다시 검증한다. 파일 축소/동일 길이 수정/새 파일 identity/parser version 변경/prefix 불일치는 byte 0 재파싱. Gemini `.json`은 파일 전체를 해시하고 변경 시 전체 재파싱하며 JSON 오류면 이전 스냅샷 유지.
- JSONL 한 줄 상한 8 MiB, 파일 상한 128 MiB, Gemini JSON 파일 32 MiB, 한 sync에서 읽는 총 바이트(검증 포함) 512 MiB. 예산이 부족하면 새 파일을 시작하지 않는다. 대기 파일은 다음 sync의 첫 파일이 되도록 순회 지점을 남긴다. 초과한 레코드·파일은 경고와 부분 수집으로 표시하며 다음 호출이 동일 파일에서 반복 정체되지 않도록, 범위 내 완료 레코드 진척을 유지하고 root 상태에 다음 파일 순회 지점(경로 해시) 및 재개 여부를 기록한다. 파일 단위 malformed 완료 줄은 건너뛰고 정책상 누락으로 기록한다. 무관한 레코드 유형·필드 무시, 알려진 usage 레코드의 ID, offset 포함 ISO timestamp, 정수 토큰 필드 오류는 샘플 없이 경고 집계한다. 파일명·mtime만으로 사용 날짜를 채우지 않는다.
- 로컬 행과 해당 파일의 offset, 상태, prefix hash는 같은 트랜잭션으로 저장한다. 트랜잭션 실패 또는 파서 전체 오류는 성공 체크포인트를 전진시키지 않는다. 파일이 삭제·보존 만료·다른 폴더로 이동한 경우 기존 합계·체크포인트 보존. 수동 root 변경은 이전 파일 이력과 합산하면서 동일 session 이벤트는 해시로 한 번만 센다. 새 파일의 UUID/세션이 다르면 새 이벤트로 기록한다. Local root 상태의 별도 checkpoint item은 마지막 완결 스캔/부분 사유를 보존한다. 파일이 사라진 사실만으로 원래 집계가 삭제되지 않는다.
- `state_json`은 스트림 버전 및 안전한 scalar/해시만 포함한다. 모든 로컬 항목 공통 `{v:1,sessionKey?:string,warningCounts:Record<string,number>}`. Codex는 아래의 `lastCumulative, currentModel, hasGap, ownerItemKey`, Gemini JSONL은 현재 sessionKey만 추가한다. Claude/Gemini 재업서트 비교는 DB의 `event_version`에 저장된 랭크·발생 시각을 사용한다. 충돌 입력 처리에 쓰는 밀리초 정확도/랭크는 `bucket_start_utc` 정규화 전에 필요하므로 아래 원칙대로 비교한다.

**Claude Code (`claude_transcript`).** `type=assistant`이고 `message.usage`가 있는 레코드에서 `sessionId,timestamp,message.id,message.model,requestId`를 읽는다. 행 ID는 `sha256([1,'claude','message',sessionId,message.id])`. `requestId`나 outer `uuid`는 스트리밍 중복 해제의 대체 키로 쓰지 않는다. 한 세션에서 같은 ID에 서로 다른 요청 ID가 확인되면 해당 ID를 중복으로 더하지 않고 `DUPLICATE_EVENT_CONFLICT`와 부분 상태를 남긴다. 구현은 로컬 `usage_buckets` 부속 열(아래 SQL의 `event_version`)에 선택 근거를 저장한다. 후보 우선순위는 `[message.stop_reason이 non-null이면 1 else 0, 해당 후보의 input 세 종류 합이 양수이면 1 else 0, output_tokens, timestampMs, normalizedPayloadHash]`의 사전식 최대이다. 이 정책은 완료 표지가 없거나 CRLF replay에서도 결정론적이다. 행의 집계 timestamp는 같은 ID에서 확인된 가장 이른 유효 시각으로 유지하고 ms를 초로 내린다(다음날 도착한 완료 조각이 날짜를 바꾸지 않음). `input_tokens`는 uncached, `cache_read_input_tokens`는 cached, `cache_creation_input_tokens`는 write. cache TTL 상세와 write 총량을 동시에 더하지 않는다. 구버전에서 cache 필드가 없으면 unknown으로 두고 존재하는 항목만 합하며 total coverage를 부분으로 표시한다. `output_tokens`는 unclassified, `requests=1`은 고유 assistant message의 수(확인 가능한 요청의 근사치)다. `message.model`이 합성 `<synthetic>`인 레코드는 제외한다.

**Codex CLI (`codex_rollout`).** `session_meta.payload.id`로 식별하고 `turn_context.payload.model`을 최근 모델로 추적한다. `type=event_msg,payload.type=token_count` 및 non-null `payload.info.total_token_usage`만 소비한다. `payload.info.last_token_usage`와 `last_usage_includes_reasoning`은 사용량 합산의 입력이 아니다. 벡터 `[input_tokens,cached_input_tokens,cache_write_input_tokens?,output_tokens,reasoning_output_tokens,total_tokens]`를 정규화한다. `total_tokens=input+output`(지원하는 현지 형식), `cached<=input`, `reasoning<=output`. cache-write 제공 시 `cached+write<=input`이며 input에 포함된 부분으로 취급한다. cache-write 미제공은 별도 분류 불가다. delta의 total·캐시·추론도 같은 제약을 지켜야 한다. 빈 info와 rate-limit 전용 행, 이전과 동일한 누적 벡터는 무시한다. 첫 정상 누적은 파일 처음부터 메타를 검증했고 누락 의심이 없는 경우 0에서 뺀다. 이후에는 현재−직전 누적의 delta만 이벤트 시각에 기록한다. 필드 전체가 0인데 total만 context window 값인 합성 레코드나 감소/손상/형식 변경은 `COUNTER_DISCONTINUITY`로 본다. 그 이벤트는 적재하지 않는다. 감소했지만 유효한 벡터는 새 기준선, 그 외에는 다음 유효한 벡터를 기준선으로만 사용한다. 잘못된 JSONL 줄 이후에도 직전 baseline으로 소급 배분하지 않는다. 모델은 가장 최근 turn context의 값, 없으면 unknown이다. `request_count=null`. ID는 `sha256([1,'gpt','counter',sessionId,eventTimestampMs,normalizedCumulativeVector])`. 별개의 정상 증가 이벤트가 timestamp를 공유해도 벡터가 달라 구분된다.

Codex는 세션별 대표 rollout을 유지한다. `sync_checkpoints`의 별도 `item_key=sha256([1,'codex-owner',sessionKey])`에 최초 유효 경로의 `ownerItemKey`와 마지막 커밋의 prefix 해시 및 offset을 저장하고 파일 checkpoint와 함께 갱신한다. 같은 경로가 다른 session ID로 교체되더라도 이전 세션의 소유권 기록을 보존한다. 동일 세션의 새 경로가 나타나면 기존 경로가 있을 때 기존 경로만 읽는다. 기존 경로가 없고 새 파일이 이전 커밋 prefix를 그대로 포함하면 소유권을 이동해 append한다. 동일 세션의 기존 소유 경로 자체가 바뀌었을 때 파일을 전체 replay한다. 전체 파일이 유효하고 적재된 canonical 세션 ID가 같으면 그 세션의 기존 Codex 행 전체를 정상 replay의 결과로 교체한다. 손상·부분·열린 tail이 있는 replay는 이전 세션과 checkpoint를 유지한다. 새 세션 ID면 기존 세션 행을 보존한 채 해당 파일의 checkpoint를 신규 세션으로 교체한다. 기존 소유 경로가 사라지고 다른 경로에서 동일 세션을 찾았지만 prefix가 불일치하면 기존 이력을 보존하고 `DUPLICATE_EVENT_CONFLICT`로 표시한다.

**Gemini CLI (`gemini_chat`).** JSON `{sessionId,messages[]}`와 JSONL metadata header `{sessionId,...}` + 개별 메시지/`$set.messages`(구버전 checkpoint)를 지원한다. `type=gemini`이며 `tokens`가 있는 메시지의 `id,timestamp,model,tokens`만 읽는다. `$patch`와 `$rewindTo`는 대화 수정이며 실제 소비를 되돌리지 않는다. 해당 레코드에서 텍스트를 추출하지 않는다. $set.messages 반복은 message ID로 dedup한다. `id=sha256([1,'gemini','message',sessionId,message.id])`. `uncached=input-cached+tool`, `cached=cached`, `write=null`, `output_visible=output`, `reasoning=thoughts`, `total=tokens.total`. `cached`는 `input`에 포함된다. `thoughts/tool`이 없으면 지원 형식에서 0으로 해석하며 `total=input+output+thoughts+tool`을 검사한다. 불일치면 `UNSUPPORTED_LOG_SCHEMA`, 수치 겹침을 추측하지 않는다. `requests=1`은 토큰-bearing Gemini 기록 수이며 실제 호출 수와 다를 수 있다. 동일 ID snapshot의 수정 버전 선택은 `[total,normalizedPayloadHash]` 최대, 집계 timestamp는 최초 유효 시각이다.

**Migration 001 후반.** 위 CREATE 문들의 동일 마이그레이션에 다음 열을 붙인다. 로컬 사용 상세 DTO에는 노출하지 않는다. JSON의 `candidateRank`를 비교할 때 숫자는 숫자로 비교한다. `timestampMs`는 최초 관측 시각, `requestKey`는 requestId 존재 시 `sha256([1,requestId])`, `partial`은 행 단위 세부 관측 제약이다.

```sql
ALTER TABLE usage_buckets ADD COLUMN event_version TEXT
  CHECK(event_version IS NULL OR (json_valid(event_version) AND json_type(event_version) = 'object'));
```


### 2.6 API 계약 및 오류 규격

모든 응답은 JSON, `Cache-Control: no-store`. 성공 `{ok:true,data:T}`, 실패 `{ok:false,error:{code,message,retryable,provider?,stream?,retryAfterSec?}}`. `message`는 코드별 고정 한국어 문구이고 원격 메시지, 응답 원문, 절대경로, 키를 포함하지 않는다. 성공 부분 결과의 오류 항목도 같은 스키마를 사용한다. 서버는 Zod strict로 query/body 헬퍼를 공유한다. API와 서버 페이지는 같은 service 함수를 호출한다. 최초 페이지 SSR이 자기 HTTP route를 호출할 필요가 없다.

| Method / 경로 | 입력 | 출력·상태 |
| --- | --- | --- |
| `GET /api/usage` | `period=today\|last7\|month` 기본 `today`, `source=all\|official_api\|local_cli` 기본 `all`. | `DashboardDto`. 초기 빈 상태도 200. |
| `GET /api/usage/[provider]` | 위와 같은 필터, `limit` 1~100 기본 20, `cursor` 옵션. | `ProviderDto`. provider 형식 오류/미등록 ID는 404 `PROVIDER_NOT_FOUND`. cursor는 base64url JSON `[1,provider,period,source,demo,rangeStart,lastStart,id]`, 512자 이하. 미등록 필터/기간·모드가 다른 cursor는 400. DB 정렬은 `bucket_start_utc DESC,id DESC`. Sync 중에는 각 요청 단위 DB snapshot에서 읽고 성공 후 상세 목록을 첫 페이지로 재설정한다. |
| `GET /api/settings` | 없음. | `SettingsDto`.  |
| `PATCH /api/settings` | `{demoEnabled?,localRoots?:Partial<Record<Provider,string|null>>,quotas?:QuotaPatch[]}`. `QuotaPatch`는 `{provider,sourceScope,period:'day'\|'week'\|'month',metric:'tokens'\|'usd',limit:number\|string\|null}`. `null`은 해당 목표 제거. 토큰 값은 양의 안전 정수 숫자, USD 값은 양의 십진 문자열(1~6자리 소수 허용). 중복 키, 빈 patch, 관계없는 필드는 400. | 한 트랜잭션에서 변경 후 `SettingsDto`. 존재하지 않는 절대경로는 저장할 수 있고 화면에 `LOG_ROOT_MISSING`을 표시한다. 설정 UI에는 한도 활성/삭제와 자동 root 복원 입력을 제공한다. |
| `POST /api/sync` | `{provider?:Provider,source?:'official_api'\|'local_cli'}`. 생략 시 전부. body는 JSON 객체. | `{status:'ok'\|'partial'\|'failed'\|'skipped',startedAtUtc,finishedAtUtc,results:SyncResult[]}`. 일괄 호출의 소스 실패는 `results`에 남기고 200. 전체가 미설정 또는 Demo면 `skipped`. 경합은 409. |
| `POST /api/settings/test` | `{provider:Provider,source:'official_api'\|'local_cli'}`. | `{statuses:SourceStatus[]}` 및 200. `GET /api/settings`의 `probeStatuses`에도 최신 검증 결과를 반환한다. 로컬 test는 root 탐색 가능 여부만 확인하고 파일 usage를 소비하지 않는다. Demo면 기존 상태와 `disabled_demo` 결과를 반환한다. |

```ts
type Coverage = 'complete' | 'partial' | 'unavailable';
type Value = { value: number | null; coverage: Coverage; asOfUtc: number | null };
type Cost = { costUsd: string | null; coverage: Coverage; asOfUtc: number | null;
  basis: 'reported_hourly' | 'estimated_utc_daily' | 'demo' | null;
  coveredProviders: Provider[] };
type Quota = {
  metric: 'tokens' | 'usd'; period: 'day' | 'week' | 'month';
  window: Range; asOfUtc: number | null; limit: number | string | null;
  used: number | string | null; remaining: number | string | null;
  usedPct: number | null; remainingPct: number | null;
  status: 'no_limit' | 'insufficient_data' | 'within_limit' | 'exceeded';
  costBasis: Cost['basis'];
};
type Burn = {
  metric: Quota['metric']; status: 'no_limit' | 'insufficient_data' | 'on_track' | 'at_risk' | 'exceeded';
  window: Range; asOfUtc: number | null;
  perDay: number | string | null; projected: number | string | null;
  projectedPct: number | null; pace: number | null;
};
type SourceStatus = {
  provider: Provider; source: 'official_api' | 'local_cli'; stream: string;
  state: 'not_configured' | 'not_synced' | 'ready' | 'empty' | 'partial' | 'error' | 'stale' | 'disabled_demo';
  lastAttemptUtc: number | null; lastSuccessUtc: number | null;
  coverage: Range | null; error: PublicError | null;
};
type SyncResult = SourceStatus & { writtenRows: number; skippedRecords: number };
type CountBreakdown = {
  inputTotal: Value; uncachedInput: Value; cachedInput: Value; cacheWriteInput: Value;
  visibleOutput: Value; unclassifiedOutput: Value; reasoning: Value;
  unclassifiedTokens: Value; cacheEfficiencyPct: number | null;
};
type DayPoint = { dateKst: string; byProvider: Record<Provider, Value> };
type Card = { provider: Provider; today: Value; week: Value; goals: Quota[];
  weeklyBurn: Burn[]; connections: SourceStatus[] };
type DashboardDto = {
  filter: { period: 'today' | 'last7' | 'month'; source: SourceFilter; demo: boolean };
  timezone: 'Asia/Seoul'; window: Range; quotaWindow: Range; generatedAtUtc: number;
  tokens: Value; cost: Cost;
  combinedRemaining: { percent: number | null; includedProviders: Provider[] };
  cards: Card[]; history: DayPoint[];
};
type ProviderDto = {
  provider: Provider; filter: DashboardDto['filter']; window: Range; tokens: Value;
  cost: Cost; goals: Quota[]; weeklyBurn: Burn[]; connections: SourceStatus[];
  models: { model: string; tokens: Value; requests: Value; sharePct: number | null }[];
  breakdown: CountBreakdown;
  hourly: { hourKst: number; tokens: Value }[];
  weekdays: { isoWeekday: number; tokens: Value }[];
  rows: { id: string; source: 'official_api' | 'local_cli' | 'mock';
    granularity: 'event' | 'hour' | 'utc_day'; startUtc: number; model: string;
    metric: 'usage' | 'cost'; tokens: number | null; costUsd: string | null;
    requests: number | null; sessionRef: string | null }[];
  nextCursor: string | null;
};
type SettingsDto = {
  demoEnabled: boolean;
  localRoots: Record<Provider, { configured: string | null; effective: string; detected: boolean }>;
  officialConfigured: Record<Provider, boolean>;
  sourceStatuses: SourceStatus[];
  probeStatuses: SourceStatus[];
  quotas: (Omit<QuotaPatch,'limit'> & {limit:number|string; updatedAtUtc:number})[];
};
```

`range`의 수치는 Unix 초, 화면 포맷은 `Intl.DateTimeFormat`에 시간대를 명시한다. `sessionRef`는 session hash 앞 12자리, 비용/공식의 경우 `null`이다. Settings에서 자격증명이 있을 때 문자열 고정 마스크 `••••••••`와 상태만 표시한다.

- Demo 서비스는 현재 시계에 맞춰 최근 35개 KST 날짜와 오늘 시간대의 mock usage/cost 행을 메모리에서 만든다. 각 provider마다 2개 이상의 모델과 고정 quota를 둔다. 같은 시각 입력에 같은 행·ID를 반환하며 ID는 `sha256([1,'mock',provider,metric,start,width,model])`이다. 실데이터 repository에는 기록하지 않는다.
- `goals`에는 선택 `today→day`, `last7→week`, `month→month`의 토큰 목표 하나 및 `local_cli`가 아닐 때 지원 provider의 USD 목표 하나를 넣는다. `weeklyBurn`은 기간 필터와 관계없이 week 목표를 사용한다. `quotaWindow`는 선택 목표의 달력 범위다. 동시 DB 조회의 모든 DTO 필드는 하나의 read transaction에서 산출한다.
- Ready는 수집 성공 및 이전 데이터 사용 가능, empty는 정상 범위의 빈 자료, partial은 일부 필드·범위만 확인, error는 마지막 시도가 실패했고 과거 성공 없음, stale은 마지막 sync 실패와 이전 성공이 공존하는 상태다. 시간 기준 시각이 지났다는 이유만으로 연결 상태를 오류로 바꾸지 않는다. 최신 연결 test 결과와 수집 상태를 UI에서 별도 요소로 제공한다.
- 입력 오류 `INVALID_INPUT`(400), 제공사 경로 `PROVIDER_NOT_FOUND`(404), `ORIGIN_FORBIDDEN`(403), `UNSUPPORTED_MEDIA_TYPE`(415), `PAYLOAD_TOO_LARGE`(413), `SYNC_IN_PROGRESS`(409), `DB_BUSY`(503/retryable), `DATA_RANGE_EXCEEDED`(500), `INTERNAL`(500). body 32 KiB 상한. 알 수 없는 예외는 `INTERNAL`. 사용자에게 출력하는 문구는 아래 의미를 사용한다.
- 수집 오류·경고 코드는 `NOT_CONFIGURED`(자격증명/설정 필요), `INVALID_CREDENTIALS`(401 또는 명시적인 잘못된 credential), `PERMISSION_DENIED`(403 또는 명시적인 권한 부족), `API_VERSION_UNSUPPORTED`(Anthropic의 확인된 beta/version 거절), `METRIC_UNAVAILABLE`(구성 metric을 사용할 수 없음), `RATE_LIMITED`(429), `UPSTREAM_TIMEOUT`, `UPSTREAM_UNAVAILABLE`(5xx, DNS/통신), `UPSTREAM_BAD_REQUEST`(기타 4xx), `UPSTREAM_SCHEMA`(형식·불완전 페이지), `UPSTREAM_LIMIT`(상한 초과), `LOG_ROOT_MISSING`, `LOG_ACCESS_DENIED`, `INVALID_LOG_RECORD`, `UNSUPPORTED_LOG_SCHEMA`, `FILE_PENDING_TAIL`, `FILE_CHANGED`, `LOCAL_SCAN_LIMIT`, `DUPLICATE_EVENT_CONFLICT`, `COUNTER_DISCONTINUITY`다. Anthropic beta/version 거절과 일반 400/403을 구분할 때 제한된 provider error type/message를 서버에서 분류에만 쓰고 그대로 출력·저장하지 않는다. Rate limit, upstream timeout/unavailable, DB busy, file changed/pending 및 local scan limit만 retryable로 설정한다. 명시된 Retry-After 초 또는 HTTP-date를 검증해 남은 양의 초를 공개한다.
- 현재 조회 시간·범위·로그 보존 정보를 표시한다. 사용량 행이 있으나 cache breakdown 등이 일부만 있으면 확인 가능한 partial subtotal을 표시하고, 도넛에 없는 토큰은 `tokensTotal−분해된 세부 지표 합`을 `분류 미제공` 조각으로 포함한다. 음수 분류 잔차는 데이터 무결성 오류다. `cacheEfficiencyPct=100*SUM(cached)/SUM(totalInput)`. 분자와 동일한 행 집합에 완전한 입력 분모가 있고 분모가 양수일 때만 계산한다. Vertex 입력은 저장하는 `tokens_total−output_unclassified`로 복원한다. 전체 입력은 cache write와 Gemini tool 입력을 포함한다.
- 최근 행은 기간·source가 실제로 겹치는 원본을 보여 준다. UTC 일 비용은 UI 원본 버킷 범위를 UTC로 병기하고 대시보드 추정 비용 합산과 혼동되지 않게 한다. 모델 비율 `100*modelTokens/totalTokens`, 분모 0/null은 null. 모델 목록은 토큰 내림차순, 동률은 모델 ID 오름차순, 양수 토큰이 없는 모델은 마지막에 같은 정렬. 차트는 날짜 오름차순/24시간 00→23/요일 월→일. 자료가 없는 시계열 점은 coverage에 따라 0 또는 null로 표시한다.

### 2.7 화면 컴포넌트 입출력

공통 레이아웃에 `오늘/최근 7일/이번 달`, `전체/공식 API/로컬 CLI`와 설정 이동을 둔다. 선택은 `?period=&source=`로 유지한다. 사용자 locale은 `ko-KR`. 로딩은 skeleton과 접근 가능한 상태, 부분 오류는 각 제공사·소스 card 안, DB 전체 실패는 페이지 오류 화면과 재시도 버튼, 비어 있으면 `/settings` 링크를 제공한다.

| 화면 | 컴포넌트와 입력 | 결과 및 이벤트 |
| --- | --- | --- |
| `/` | `UsageFilters(filter)`, `SummaryCards(tokens,cost,combinedRemaining,quotaWindow)`, `ProviderCard(card)`, `UsageStackedChart(history)`, `BurnAlerts(cards[].weeklyBurn)` | URL 필터를 바꾸고 서비스 재조회. 각 provider 카드는 기간 선택에 관계없이 일간+달력 주 사용량, 선택 기간 목표, 연결 상태를 표시하고 필터를 전달해 상세로 이동한다. 차트 legend/tooltip/대체 데이터 표를 제공한다. |
| `/providers/[provider]` | `ProviderHeader(provider,tokens,cost,connections)`, `ModelShareChart(models)`, `TokenBreakdown(breakdown)`, `UsagePatternCharts(hourly,weekdays)`, `RecentUsageTable(rows,nextCursor)` | 모델별 토큰/요청 및 비중, 입력/캐시/출력/추론, cache 효율, 00–23시·ISO 요일 패턴. `더 보기`는 cursor로 통합 조회하고 실패 시 기존 목록을 유지한다. URL provider 미등록이면 Next `notFound()`. |
| `/settings` | `ApiConnectionPanel(officialConfigured,sourceStatuses,probeStatuses)`, `LogRootsForm(localRoots)`, `QuotaForm(quotas)`, `DemoToggle(demoEnabled)`, `SyncControls(sourceStatuses,demoEnabled)` | 키 안내 및 연결 테스트, 로컬 자동·사용자 경로, 일/주/월 토큰·USD 목표 저장, Demo 토글, 전체/제공사별 동기화. 수정 중 상태·실패·성공 표시. 동기화 성공/부분 결과 후 settings와 사용 페이지 데이터를 갱신한다. |

## 3. 수정 허용 범위 및 변경 금지 영역

### 확정 기술 스택

- 런타임은 Node.js 24 LTS(`v24.19.0` 확인), npm 11(`11.17.0` 확인), Windows x64 기준. `next@16` App Router, `react@19`, `react-dom@19`, TypeScript 5.9 strict, Tailwind CSS 4, Recharts 3, Lucide React 0.x. SQLite는 `better-sqlite3@12` 또는 `@13`(Windows x64 Node 24용 prebuilt 바이너리가 즉시 설치되는 최신 안정 버전)과 SQL 마이그레이션을 사용한다.
- 런타임 `dependencies`는 `next`, `react`, `react-dom`, `better-sqlite3`, `recharts`, `lucide-react`, `zod@4`, `google-auth-library@10`, `server-only@0.0.1`. Google auth는 Phase 3에서 추가한다. OpenAI/Anthropic 전용 SDK는 사용하지 않으며 Node `fetch`와 공급자별 Zod 계약을 쓴다.
- `devDependencies`는 `typescript@5.9`, `@types/node@24`, `@types/react@19`, `@types/react-dom@19`, `@types/better-sqlite3@7`, `tailwindcss@4`, `@tailwindcss/postcss@4`, `postcss@8`, `eslint@9`, `eslint-config-next@16`, `vitest@4`, `@testing-library/react@16`, `@testing-library/jest-dom@6`, `@testing-library/dom@10`, `@testing-library/user-event@14`, `jsdom@27`. Phase 1에서 지정 라인의 최신 안정 호환 patch를 `--save-exact`로 확정하고 `package-lock.json`을 커밋한다. Next와 eslint-config-next는 동일 버전, React와 React DOM 동일 버전. 매 단계 `npm ci`로 lock 검증.
- `serverExternalPackages: ['better-sqlite3']`, `runtime='nodejs'`. 동적 dashboard/settings 앱 페이지와 API는 정적 캐시를 비활성화한다. DB, secrets, 로컬 파일 및 native adapter 모듈은 `import 'server-only'`. Vitest의 server-only alias는 테스트 전용 설정에서 빈 모듈로 매핑한다. npm scripts `dev: next dev --hostname 127.0.0.1`, `start: next start --hostname 127.0.0.1`, `build: next build`, `lint: eslint .`, `typecheck: tsc --noEmit`, `test: vitest run`. Lighthouse 점수나 외부 배포는 단계 조건에 포함하지 않는다.

```text
ai-usage-dashboard/
  AGENTS.md
  README.md
  .env.example
  .gitignore
  package.json / package-lock.json / tsconfig.json
  next.config.ts / postcss.config.mjs / eslint.config.mjs / vitest.config.ts
  docs/                         # RESEARCH_FACTS.md, SPEC_DRAFT.md, SPEC.md 보존
  db/migrations/001_init.sql
  data/                        # 런타임 생성, Git 제외
  src/
    app/
      layout.tsx / globals.css / page.tsx / error.tsx / not-found.tsx
      providers/[provider]/page.tsx
      settings/page.tsx
      api/
        usage/route.ts
        usage/[provider]/route.ts
        settings/route.ts
        settings/test/route.ts
        sync/route.ts
    components/                # `2.7 화면 컴포넌트
    domain/                    # 타입, KST, 사용량·quota 집계
    server/
      db/                      # 초기화, repository, 마이그레이션
      usage/                   # dashboard, provider, 설정 service
      sync/                    # 범위 계획, 실행, 오류 매핑, 상태 저장
      adapters/official/       # openai, anthropic, google-monitoring
      adapters/local/          # scanner, claude, codex, gemini
      mock/                    # 고정 synthetic fixtures 및 Demo 조회
  tests/
    domain/ / db/ / routes/ / ui/
    adapters/official/ / adapters/local/
    fixtures/                  # 코드로 만든 synthetic 데이터만
```

- 환경 선언은 `OPENAI_ADMIN_KEY`, `OPENAI_ACCOUNT_ALIAS`, `ANTHROPIC_ADMIN_KEY`, `ANTHROPIC_ACCOUNT_ALIAS`(키 설정 시 해당 alias 필수), `GCP_PROJECT_ID`, `GCP_MONITORING_MODE`, 선택적 `GOOGLE_APPLICATION_CREDENTIALS`, Developer 입력 옵션 두 값 `GCP_DEVELOPER_INPUT_METRIC`/`GCP_DEVELOPER_LIMIT_NAME`. 실제 ADC는 읽기 전용 서비스 계정 권한을 사용한다. 옵션 metric과 limit은 함께 설정해야 하며, 공식 key에 alias가 없으면 해당 provider를 설정 미완료로 표시한다. `.env.example`은 변수명과 빈 값만 포함하며 주석으로 설정을 설명한다.
- Loopback만 바인딩한다. 설정/sync/연결 test의 모든 unsafe method에서 loopback Host 및 `Origin`이 요청의 scheme+host+port와 일치해야 한다. 허용 호스트 이름은 `localhost`, `127.0.0.1`, `[::1]`이며 `Origin` 누락도 거절한다. API GET에서도 loopback Host를 검증한다. proxy forwarded 헤더 무시, 외부 CORS 미허용. 설정 원문과 env는 원격 네트워크로 전송하지 않으며 공식 adapter 요청만 고정 origin으로 보낸다.
- `.gitignore`는 기존 규칙을 유지하며 `data/`, `.env*`(빈 `.env.example` 제외), `*.db`와 journal/WAL/SHM, `sample-logs/`, `*.log`, 서비스 계정 키를 포함한다. 실제 샘플·원격 응답 본문·요청 Authorization·GCP JSON·CLI 프롬프트는 테스트와 앱 로그에 보관하지 않는다.
- `AGENTS.md`, `docs/RESEARCH_FACTS.md`, `docs/SPEC_DRAFT.md`는 증거와 초안으로 보존한다. 구현 작업은 위 트리와 실제 필요한 빌드 설정으로 한정한다. 프로젝트 외 로그/설정 파일은 읽기만 한다. 공식 어댑터는 모델 추론 호출, 사용자 계정 변경, 비공개 내부 endpoint, Cloud Billing Export에 의존하지 않는다. 자동 백그라운드 동기화, 다중 사용자, 공개 배포는 범위 밖이다.


## 4. Milestones 및 필수 검증

각 단계는 변경된 파일과 Vitest 테스트명을 보고하고 `npm ci` → `npm run lint` → `npm run typecheck` → `npm test` → `npm run build` 순서로 통과한다. 전체 테스트는 로컬 임시 디렉터리·DB, 고정 시계, 합성 fixture와 주입 fetch를 사용한다. 기존 Phase의 테스트는 계속 통과해야 한다.

### Phase 1 — SQLite·집계·Demo·화면

| Vitest suite | 통과 기준 |
| --- | --- |
| `sqlite.integration.test.ts` | migration 두 번 실행해도 테이블 및 설정 한 행 유지, 실제 제약과 generated date 검증. provider/source/음수 토큰/cost payload 위반은 거부. 계정 scope와 비용/usage key 분리, quota patch 전체 rollback 및 재시작 후 보존. 같은 ID upsert는 기존 100을 120으로 교체. |
| `kst-periods.test.ts` | 2026-11-29 14:59:59Z는 일요일 23:59:59 KST, 15:00:00Z는 월요일 00:00 KST. 서로 다른 day/week. 11월→12월, 해 넘김, leap day, 7일 rolling과 달력 주 불일치. 지금과 정확히 같은 순간의 버킷 제외. 호스트 TZ를 UTC/미주로 바꿔도 결과 동일. |
| `quota-burn.test.ts` | `2.2의 `400/1000` 케이스와 equality, 초과, 목표 없음, 6시간 미만, 동일 as-of로 재집계, 비용 조정 음수, 일부 소스 실패, 설정 없는 provider 제외. 한도 100/900에 사용량 100/0이면 통합 잔여 90%. |
| `cost-allocation.test.ts` | UTC 일 24 USD → 15·9 USD, UTC 15:00 경계·KST 월 경계, -1 micro 및 +1 micro 원본 합 보존, Gemini/CLI 비용 null, 분모 0과 일부 cache breakdown 처리. |
| `routes-and-ui.test.tsx` | 세 페이지의 빈 상태·Demo·필터·unknown provider·설정 오류. 데모 날짜는 요청 시계에 상대적인 합성 데이터이며 실데이터에서 격리된다. API input validation, page별 DTO shape, Origin/Host 검증, DB 오류/중복 동기화의 HTTP 상태를 확인한다. 이전 단계에 없는 어댑터 소스는 `not_configured`로 표시한다. |

완료 수동 확인은 `npm run dev`에서 폴더나 키 설정 없이 세 페이지 진입과 데모 토글 및 필터를 각각 한 번 실행하는 것이다.

### Phase 2 — 로컬 CLI 3종, 증분 파싱, 동기화

| Vitest suite | 통과 기준 |
| --- | --- |
| `claude-transcript.test.ts` | 반복 스트리밍/완료 레코드가 1건이며 다시 읽어도 동일. out-of-order 완료·미완료, UTC 15시 넘긴 완료 이벤트의 최초 KST 날짜, cache TTL 이중 합산 방지, 충돌 requestId를 부분 상태로 표시. |
| `codex-rollout.test.ts` | cumulative [100,160,160,190] → [100,60,30] 및 합 190, reasoning/캐시가 중복되지 않음. reset/합성 context·손상 후 baseline 및 모델 전환. 세션 복제·이름 변경·경로가 바뀐 복사본에 대해 한 번만 기록. 정상 same-session rewrite는 새 결과로 교체하고 malformed rewrite는 기존 데이터 보존. |
| `gemini-chat.test.ts` | JSON 및 JSONL, `$set.messages`의 반복, patch/rewind, 캐시 subset·tool·thought, 삭제 및 파일을 못 읽을 때 SQLite 보존. input 100, cached 20, tool 5, output 25, thoughts 15 → uncached 85, 총 145. |
| `local-sync.integration.test.ts` | 파일을 같은 동기화에서 2회 실행해도 행/합계 동일. UTF-8 멀티바이트·BOM·CRLF·불완전 tail을 마지막 LF 이후 재개. append 시 기존 줄은 재파싱하지 않고 prefix 수정/축소/replacement/version 변경은 replay. 틀린 stem, 경로 탈출 및 symlink/junction 거부. 파일 중간 실패를 다른 provider와 격리. commit 직전 의도적 실패에서 offset과 데이터가 함께 rollback. root 없음/권한 없음/스캔 상한 표시 및 재개. |
| `local-dashboard.integration.test.ts` | 세 CLI 가운데 하나만 있는 환경, 키 0개, Local→All, 중복 읽기 및 보존 만료 후 KPI/상태·요약 확인. 로그 본문/경로/식별자 노출 금지(regression canaries). |

완료 수동 확인은 현재 로그인한 사용자가 승인한 로컬 경로 중 하나를 지정해 파일을 수동 동기화한 뒤 두 번째 동기화의 토큰 합계가 같은지 보는 것이다. 실제 fixture 생성과 전송은 필요 없다.

### Phase 3 — 공식 API 3종과 부분 실패 복구

| Vitest suite | 통과 기준 |
| --- | --- |
| `openai-adapter.test.ts` | URL/auth/`group_by`/1h·1d·range 경계, 페이지·epoch/unit 검증. `$1.25` → 1,250,000 micros. usage와 비용 합산 키가 충돌하지 않음. cost 모델 미배정, 일 비용 KST 추정 표시. |
| `anthropic-adapter.test.ts` | 날짜 헤더 두 개, x-api-key, 그룹·flat schema, 두 TTL·cache read·입력 분리. fractional cents `41280` → 412.800000 USD, 금액 반올림, cursor 410 한 번 재시작, 24h 지연, Beta 거절에서 기존 cache 보존. |
| `google-monitoring.test.ts` | ADC 주입 + read-only scope, `FULL`/`ALIGN_SUM`, 시간 종료 포인트 매핑, `int64Value`, series 중복 제거. 타 publisher 제외, Vertex token+invocation, Developer 요청 전용, 선택 input quota에서 하나의 limit만, 지원되지 않는 비용/캐시와 reasoning unknown. 모델당 두 region을 합산하되 동일 series point 중복은 한 번. |
| `official-sync.integration.test.ts` | 잘못된 두 번째 페이지·401/403/429/5xx·timeout/oversize·반복 cursor에서 기존 행/coverage가 보존됨. 성공 빈 스냅샷은 교체, 부분 실패한 provider와 성공한 provider 격리, retry 상한 및 최신 정정. 동일 응답을 반복해도 향후 토큰/비용 합계 동일. 계정 alias 전환 시 과거 scope 숨김 및 재전환 시 재사용. |
| `secret-boundary.test.ts` | 합성 Admin key/Auth canary/GCP private key 및 upstream 원문이 page rendered HTML/RSC/API JSON/서버 공개 로그에서 제외된다. 빌드 후 `.next/static` 및 브라우저가 요청한 chunk를 합성 문구로 검사하고, mutation의 교차 origin 요청은 403. |

실제 공식 키를 할당받은 provider에 대해서만 연결 테스트와 수동 sync를 한 뒤 콘솔 관측 범위·단위를 비교한다. 계정이나 키가 없다면 `미실행(자격증명 없음)`으로 기록한다. Vitest와 합성 fixture 검증은 이 여부에 관계없이 필수다.

## 5. 교차검증 근거와 V1 결정

- **OpenAI.** 공식 사용량은 시간별 모델 집계가 가능하며 총 입력에 캐시가 들어간다. 비용은 UTC 일 버킷과 금액 통화를 보고하고 모델 그룹을 지원하지 않는다. 명세는 비용행을 별도로 저장하고 KST는 이름이 붙은 추정으로 표시한다. [OpenAI Completions Usage](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions/) · [OpenAI Cost API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs/) · [OpenAI Admin APIs](https://developers.openai.com/api/docs/guides/admin-apis)
- **Anthropic.** 현재 Analytics API는 시간 버킷·차원을 행으로 반환하고 별도 analytics beta를 사용한다. 보고된 비용은 미국 센트의 분수다. 비용 정규화의 테스트값 412.800000은 reference example의 41280.000000 minor units에서 계산했다. [Analytics Guide](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) · [Usage Reference](https://platform.claude.com/docs/en/api/http/beta/organization/analytics/usage/list) · [Cost Reference](https://platform.claude.com/docs/en/api/http/beta/organization/analytics/cost/list) · [API 버전](https://platform.claude.com/docs/en/api/versioning)
- **Google.** Developer API quota의 일부 입력과 Vertex의 모델별 input/output은 별도 표면이다. Developer 요청은 소비 API 카운트이고, Developer quota 두 후보는 공식 지표 카탈로그에 있는 ALPHA DELTA다. 가용 여부는 연결 테스트에서 확인한다. [Cloud Monitoring TimeSeries](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list) · [Vertex 메트릭](https://docs.cloud.google.com/monitoring/api/metrics_gcp_a_b) · [Gemini API 메트릭](https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h) · [Service Runtime 메트릭](https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z) · [Monitored Resources](https://docs.cloud.google.com/monitoring/api/resources)
- **로컬 필드.** 2026-11-27 로컬 PC에서 제한된 범위의 Claude 5개 파일, Codex 4개 파일을 구조만 검사했다. Claude usage 레코드 178개에서 동일 message ID 관측 92회를, Codex 누적 usage 레코드 137개에서 동일 벡터 반복 3회를 확인했다. reasoning 양수이고 `total=input+output`인 Codex 레코드 129개를 확인했다. Gemini 세션 파일 샘플은 이 PC에서 발견하지 못해 공개 구현의 JSON/JSONL 타입과 기록 코드를 기준으로 명세했다. 실제 Claude/GPT/Gemini 원격 인증 요청은 수행하지 않았다. [Codex rollout fixture](https://github.com/openai/codex/blob/main/codex-rs/app-server/tests/common/rollout.rs) · [Codex usage 코드](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs) · [Gemini 타입](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts) · [Gemini 세션 recorder](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingService.ts)
- **런타임.** Node runtime 및 native SQLite의 App Router external package 설정은 공식 Next 문서에 맞췄다. [Next.js 설치](https://nextjs.org/docs/app/getting-started/installation) · [Next.js serverExternalPackages](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages) · [Tailwind Next.js](https://tailwindcss.com/docs/installation/framework-guides/nextjs) · [Vitest 4](https://v4.vitest.dev/guide/)
- **Antigravity 독립 교차검증 보정 (2026-11-27).** (1) `quota_configs`의 `source_scope='all'` 필터 시 USD 목표 조회 키(`official_api` 고정) 충돌 해결 및 Gemini USD 금지 DB `CHECK` 추가, (2) Anthropic `now-24h` 지연으로 인해 KST `today` 목표가 영구 `insufficient_data`가 되는 문제를 방지하기 위해 `asOfUtc`와 확정(`complete`) 워터마크를 분리, (3) OpenAI completions usage에서 `input_uncached_tokens` 우선 매핑 및 `input_cache_write_tokens` 생략 시 `uncached` 복원 규칙 명시, (4) 로컬 Node `v24.19.0` Windows x64 환경에서 prebuilt 설치 호환성을 위해 `better-sqlite3` `12/13` 최신 안정 라인을 허용.
