-- Migration 001: SPEC.md 2.1 (usage_buckets / quota_configs / sync_checkpoints / app_settings)
-- + 2.5 'Migration 001 후반' event_version 열. 러너가 BEGIN IMMEDIATE 트랜잭션 안에서 적용하고 PRAGMA user_version=1 설정.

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

ALTER TABLE usage_buckets ADD COLUMN event_version TEXT
  CHECK(event_version IS NULL OR (json_valid(event_version) AND json_type(event_version) = 'object'));
