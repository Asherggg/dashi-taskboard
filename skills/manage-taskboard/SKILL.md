---
name: manage-taskboard
description: Manage taskboard work with taskctl. Use for e-taskboard prompts, issue IDs from any project, status sync, or comments.
---

# Manage Taskboard

Use `taskctl` for every project, issue, relation, and comment operation. Consume its JSON output. Use the exact issue identifier returned by the taskboard or supplied in the prompt. Never assume, derive, or rewrite an identifier prefix.

Open only the relevant section of [references/cli.md](references/cli.md) when command syntax is needed.

## Core workflow

1. Resolve the project with `taskboard_context_current_project`, which uses the MCP roots advertised by the client, then read `taskboard_context_brief` before acting. Never pass or publish a device path as model-visible tool input; use an explicit project id when roots are unavailable.
2. For an existing issue, run `issue get` and `comment list` before acting; then search shared context with the issue title, labels, and important description terms. Treat comments as current requirements, including returned work, and treat current `requirement`, `constraint`, `decision`, and `risk` entries as work constraints. If context conflicts, report entry ids, sources, and update times instead of silently choosing one.
3. For a new durable requirement, use the resolved project and search existing project issues before creating one; search shared context at the same time. Update a matching issue instead of creating a duplicate. Do not track trivial requests.
4. Before starting or resuming work, read the issue again and move it to `in_progress` with its current `version`. Stop if the status changed or the write conflicts.
5. Execute only the requested work in the issue's branch or worktree when one is bound.
6. Verify the requested operation path. Add a comment with the changes, verification result, outcome, and remaining risks. Read the issue again, then move it to `in_review` with its current `version`.
7. Publish shared context only when it is durable and appropriate: confirmed decisions, stable constraints, current state, risks, handoffs, and next steps. Use a stable `idempotencyKey`; mark Codex inference as `sourceType: agent`. Never publish raw chat, full command output, temporary diagnostics, credentials, private keys, complete environment data, or device absolute paths. Do not automatically publish potentially sensitive information unless the user requested sharing.
8. Move an issue to `done` only after the user explicitly accepts it or asks to complete it. Use `blocked` when work cannot continue and `canceled` when it will not continue.

## Other operations

- Preserve existing issue scope when adding requirements or acceptance details.
- Add only relations that the work requires. Use parent for contained work, blocks or blocked_by for dependencies, and related for close association.
- Let `taskctl` read `CODEX_THREAD_ID` for writes. Outside Codex, pass the exact conversation ID with `--thread-id`.
- Use the latest returned `version` with `--if-version` for concurrent updates. On conflict, read the issue again and reconcile before retrying.
- Treat every shared context `sourceThreadId` as attribution only; never use it to resume another device's Codex conversation.
- Download and inspect an inline `![alt](api/attachments/<id>/content)` image only when it is needed to understand the requirement.
