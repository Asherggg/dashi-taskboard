# QM Lite Project Shared Context

## Purpose and boundary

QM Lite shares durable project knowledge: requirements, decisions, constraints,
facts, risks, handoffs, and summaries. It is not a Codex conversation-sync
feature. A `sourceThreadId` records attribution only; another device must not
attempt to resume it.

The implementation never reads, writes, copies, or merges `~/.codex` SQLite,
JSONL, rollout, or thread files. AI Chat, native Codex threads, worktrees, and
execution environments remain on the device where they were created.

## Data flow

```mermaid
flowchart LR
  C["Codex plugin: Skills + stdio MCP"] --> M["Local Taskboard companion"]
  U["Taskboard Context UI / taskctl"] --> M
  M -->|"local mode"| L["Local SQLite"]
  M -->|"cloud mode: one HTTPS request"| W["Cloudflare Worker"]
  W --> D["D1 project context"]
  W --> R["Private R2 attachments"]
```

The MCP server calls only the loopback companion HTTP API. It does not open a
database or send device mappings to the Worker. The companion maps each local
checkout to a shared project ID. In cloud mode, a failed upstream request is
reported as an error; the companion does not fall back to SQLite or double
write.

`project_context_entries` stores the current entry and
`project_context_revisions` stores full immutable versions. Creation, update,
archive, and restore also append a project-scoped idempotency record. Local
SQLite creates this schema idempotently during startup. Cloudflare D1 applies
`cloud/migrations/0006_project_context.sql`; `0002` through `0005` already
exist and must not be renamed or reordered. D1 triggers advance
`global_revision`, which lets open cloud boards refresh after a context change.

## API and consistency

The local and D1 endpoints expose the same camelCase entry shape and support
list/search/cursor pagination, deterministic bounded briefs, read, optimistic
update, archive/restore, and revision history. All writes use `version`; stale
writes return `409 VERSION_CONFLICT` with expected and actual versions. Archive
is the only deletion behavior in this phase.

Briefs are model-free and deterministic: pinned entries first, then
requirements/constraints/decisions, risks/handoffs, and summaries. They return
`includedEntryIds`, `truncated`, and a character limit so callers cannot infer
unbounded project memory.

## Security and attribution

- Cloud context APIs use the existing HTTPS Basic Authentication middleware.
  The Basic username is a display attribution, not verified identity, RBAC, or
  proof of ownership.
- Actor fields are derived from the request actor. Client-supplied author
  fields, unknown fields, credentials, environment fields, and device absolute
  paths are rejected or stripped before persistence.
- The MCP result sanitizer removes passwords, Authorization values, tokens,
  device paths, workspace mappings, and full environment values.
- Local/LAN mode remains unauthenticated for trusted networks only. Keep its
  existing warning visible and do not expose it directly to the public internet.
- Markdown is rendered through `react-markdown` without raw HTML execution.

## Plugin and Skills

The source plugin manifest is `.codex-plugin/plugin.json` with inline MCP
registration and `skills/`. `npm run plugin:package` emits the installable,
self-contained copy under `plugins/dashi-taskboard/`, which the repo
marketplace references. The optional CDP iframe injector is still a UI
compatibility path; it is not the plugin integration.

`shared-project-context` resolves the current project, reads a brief, and
searches relevant entries before work. `manage-taskboard` additionally reads an
issue and comments, reports context conflicts with source and update time, and
only publishes non-sensitive durable outcomes with an idempotency key. Agent
inferences use `sourceType: agent` and never impersonate confirmed user facts.

## Not supported in phase one

This release deliberately does not implement complete session sharing, central
Codex App Server thread replay, OIDC, verified user identity, membership
scopes, personal/team/organization scopes, ACLs, audit export, Slack, cron, or
shared sandboxes. Those are second-phase proposals, not implicit guarantees of
the shared-password project model.
