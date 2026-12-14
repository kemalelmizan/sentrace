export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount?: number | null;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  connect?(): Promise<PgPoolClientLike>;
  end?(): Promise<void>;
  on?(event: "error", listener: (err: unknown) => void): unknown;
}

export interface PgPoolClientLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  release(): void;
}

export const SENTRACE_SCHEMA_SQL = `-- Sentrace PostgreSQL Schema (compatible with sentrace RubyGem migrations)
CREATE TABLE IF NOT EXISTS sentrace_projects (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS index_sentrace_projects_on_slug
  ON sentrace_projects (slug);

CREATE TABLE IF NOT EXISTS sentrace_project_keys (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES sentrace_projects(id) ON DELETE CASCADE,
  public_key VARCHAR(64) NOT NULL,
  secret_digest VARCHAR(255),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS index_sentrace_project_keys_on_project_id
  ON sentrace_project_keys (project_id);
CREATE UNIQUE INDEX IF NOT EXISTS index_sentrace_project_keys_on_public_key
  ON sentrace_project_keys (public_key);

CREATE TABLE IF NOT EXISTS sentrace_issues (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES sentrace_projects(id) ON DELETE CASCADE,
  fingerprint VARCHAR(64) NOT NULL,
  status SMALLINT NOT NULL DEFAULT 0,
  level SMALLINT NOT NULL,
  exception_type VARCHAR(255),
  message VARCHAR(1024),
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  event_count BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS index_sentrace_issues_on_project_fingerprint
  ON sentrace_issues (project_id, fingerprint);
CREATE INDEX IF NOT EXISTS index_sentrace_issues_on_project_status_last_seen
  ON sentrace_issues (project_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS index_sentrace_issues_on_last_seen_at_id
  ON sentrace_issues (last_seen_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS sentrace_events (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES sentrace_projects(id) ON DELETE CASCADE,
  issue_id BIGINT NOT NULL REFERENCES sentrace_issues(id) ON DELETE CASCADE,
  event_id CHAR(32) NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  environment VARCHAR(64),
  release VARCHAR(128),
  platform VARCHAR(32),
  level SMALLINT NOT NULL,
  logger VARCHAR(128),
  culprit VARCHAR(512),
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS index_sentrace_events_on_project_event_id
  ON sentrace_events (project_id, event_id);
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_project_occurred_at
  ON sentrace_events (project_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_issue_occurred_at
  ON sentrace_events (issue_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_occurred_at
  ON sentrace_events (occurred_at);
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_received_at
  ON sentrace_events (received_at);
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_issue_platform
  ON sentrace_events (issue_id, platform)
  WHERE platform IS NOT NULL;
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_issue_release
  ON sentrace_events (issue_id, release)
  WHERE release IS NOT NULL;
CREATE INDEX IF NOT EXISTS index_sentrace_events_on_request_id
  ON sentrace_events (((event_data -> 'tags') ->> 'request_id'))
  WHERE ((event_data -> 'tags') ->> 'request_id') IS NOT NULL;

CREATE TABLE IF NOT EXISTS sentrace_mcp_tokens (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  token_prefix VARCHAR(16) NOT NULL,
  token_digest VARCHAR(64) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  scopes VARCHAR(255) NOT NULL DEFAULT 'read',
  project_id BIGINT REFERENCES sentrace_projects(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS index_sentrace_mcp_tokens_on_token_digest
  ON sentrace_mcp_tokens (token_digest);
`;

export async function ensureSchema(pool: PgPoolLike): Promise<void> {
  await pool.query(SENTRACE_SCHEMA_SQL);
}
