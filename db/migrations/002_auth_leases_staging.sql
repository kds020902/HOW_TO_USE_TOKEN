-- Migration 002 (V2 Phase 4): 인증 세션 · 로그인 rate-limit · 분산 lease · 스테이징 스냅샷
-- docs/SPEC_V2.md 2.4. 러너가 BEGIN IMMEDIATE(write) 트랜잭션 안에서 적용하고 PRAGMA user_version=2 설정.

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
