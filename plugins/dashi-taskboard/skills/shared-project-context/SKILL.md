---
name: shared-project-context
description: Read, search, publish, update, or archive durable Taskboard project context through the bundled MCP tools. Use before implementing a project task and when confirmed decisions, constraints, risks, handoffs, or summaries should be shared with collaborators.
---

# Shared Project Context

Use the bundled `taskboard_context_*` MCP tools. They talk only to the local Taskboard companion; never access Codex internal databases, rollout files, or chat storage.

## Before work

1. Call `taskboard_context_current_project`. The MCP server resolves the project from the standard roots advertised by the client; do not pass a device path as tool input.
2. Call `taskboard_context_brief` for that project.
3. Search with the task title, labels, and important description terms.
4. Treat `requirement`, `constraint`, `decision`, and `risk` entries as project constraints.
5. If entries conflict, report their ids, sources, and `updatedAt` values. Do not silently choose one.

`sourceThreadId` is attribution only. Never use it to resume or open a conversation on another device.

## After work

Publish only durable information: confirmed decisions, stable constraints, current state, risks, handoffs, and next steps. Do not publish raw chat transcripts, full command output, temporary diagnostics, cookies, tokens, passwords, private keys, authorization headers, environment dumps, or device absolute paths.

- Use a stable `idempotencyKey` for every retryable publish.
- Omit `projectId` to resolve from the MCP client's advertised roots, or pass a known `projectId` explicitly. If the client does not support MCP roots, use the explicit project id; never put an absolute path in tool arguments.
- Mark model-generated inference with `sourceType: agent`; do not present it as a user-confirmed fact.
- Do not automatically publish potentially sensitive information unless the user explicitly asked to share it.
- Use the current `version` for update/archive. On `VERSION_CONFLICT`, read the latest entry, preserve the user's proposed text, and report the conflict before retrying.
