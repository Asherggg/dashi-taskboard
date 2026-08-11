CREATE TABLE IF NOT EXISTS project_context_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('requirement','decision','constraint','fact','risk','handoff','summary')),
  title TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) <= 65536),
  tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  source_type TEXT NOT NULL CHECK (source_type IN ('manual','issue','comment','thread_summary','agent')),
  source_id TEXT,
  source_thread_id TEXT,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','agent')),
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  archived_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS project_context_idempotency
  ON project_context_entries(project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS project_context_project_updated
  ON project_context_entries(project_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS project_context_project_archive
  ON project_context_entries(project_id, archived_at, pinned, updated_at DESC);
CREATE INDEX IF NOT EXISTS project_context_project_tags
  ON project_context_entries(project_id, tags);

CREATE TABLE IF NOT EXISTS project_context_revisions (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES project_context_entries(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(entry_id, version)
);
CREATE INDEX IF NOT EXISTS project_context_revisions_entry
  ON project_context_revisions(entry_id, version DESC, id DESC);

CREATE TABLE IF NOT EXISTS project_context_mutations (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create','update','archive','restore')),
  request_json TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES project_context_entries(id) ON DELETE CASCADE,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS project_context_mutations_entry
  ON project_context_mutations(entry_id, created_at DESC);

CREATE TRIGGER IF NOT EXISTS project_context_revision_insert AFTER INSERT ON project_context_entries BEGIN
  UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS project_context_revision_update AFTER UPDATE ON project_context_entries BEGIN
  UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1;
END;
