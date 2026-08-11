import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { createTaskboardServer } from "../server/index.mjs";
import { createCloudWorkerHarness } from "./helpers/cloud-worker-harness.mjs";

const resources = [];

afterEach(async () => {
  while (resources.length) await resources.pop()();
});

async function localHarness() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-context-"));
  const app = createTaskboardServer({ dataDirectory: directory });
  const address = await app.listen({ port: 0 });
  const origin = `http://127.0.0.1:${address.port}`;
  resources.push(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    projectId: "local",
    async request(pathname, { json, ...init } = {}) {
      const headers = new Headers(init.headers);
      if (json !== undefined) headers.set("content-type", "application/json");
      const response = await fetch(`${origin}${pathname}`, {
        ...init,
        headers,
        body: json === undefined ? init.body : JSON.stringify(json),
      });
      const text = await response.text();
      return { response, body: text ? JSON.parse(text) : undefined };
    },
  };
}

async function cloudHarness(projectId = "context-parity") {
  const cloud = await createCloudWorkerHarness();
  resources.push(() => cloud.dispose());
  const created = await cloud.request("/api/projects", {
    method: "POST",
    actorName: "Alice",
    json: { id: projectId, name: "Context parity", workspacePath: "C:\\device-only\\repo" },
  });
  assert.equal(created.response.status, 201);
  return {
    cloud,
    projectId,
    request(pathname, options = {}) {
      return cloud.request(pathname, { actorName: "Alice", ...options });
    },
  };
}

function normalizeEntry(entry) {
  const { id, projectId, createdAt, updatedAt, authorId, authorName, ...stable } = entry;
  return stable;
}

async function exerciseContextApi(harness) {
  const input = {
    kind: "requirement",
    title: "Shared release rule",
    body: "Ship only after review.",
    tags: ["release", "api"],
    sourceType: "manual",
    sourceId: null,
    sourceThreadId: "thread-attribution-only",
    pinned: false,
    idempotencyKey: "create-1",
  };
  const pathname = `/api/projects/${harness.projectId}/context`;
  const created = await harness.request(pathname, { method: "POST", json: input });
  assert.equal(created.response.status, 201);
  const initial = created.body.entry;
  assert.equal(initial.version, 1);

  const replay = await harness.request(pathname, { method: "POST", json: input });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.body.entry.id, initial.id);

  const updated = await harness.request(`/api/context/${initial.id}`, {
    method: "PATCH",
    json: { version: 1, title: "Shared release gate", pinned: true, idempotencyKey: "update-1" },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.entry.version, 2);

  const updateReplay = await harness.request(`/api/context/${initial.id}`, {
    method: "PATCH",
    json: { version: 1, title: "Shared release gate", pinned: true, idempotencyKey: "update-1" },
  });
  assert.equal(updateReplay.response.status, 200);
  assert.equal(updateReplay.body.entry.version, 2);

  const stale = await harness.request(`/api/context/${initial.id}`, {
    method: "PATCH",
    json: { version: 1, title: "Stale" },
  });
  assert.equal(stale.response.status, 409);
  assert.deepEqual(stale.body.error.details, { expectedVersion: 1, actualVersion: 2 });

  const archived = await harness.request(`/api/context/${initial.id}/archive`, {
    method: "POST",
    json: { version: 2, idempotencyKey: "archive-1" },
  });
  assert.equal(archived.response.status, 200);
  assert.equal(archived.body.entry.version, 3);
  assert.ok(archived.body.entry.archivedAt);

  const archiveReplay = await harness.request(`/api/context/${initial.id}/archive`, {
    method: "POST",
    json: { version: 2, idempotencyKey: "archive-1" },
  });
  assert.equal(archiveReplay.response.status, 200);
  assert.equal(archiveReplay.body.entry.version, 3);

  const restored = await harness.request(`/api/context/${initial.id}/restore`, {
    method: "POST",
    json: { version: 3, idempotencyKey: "restore-1" },
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.entry.version, 4);
  assert.equal(restored.body.entry.archivedAt, null);

  const revisions = await harness.request(`/api/context/${initial.id}/revisions`);
  assert.equal(revisions.response.status, 200);
  assert.deepEqual(revisions.body.revisions.map((revision) => revision.version), [4, 3, 2, 1]);

  const listed = await harness.request(`${pathname}?query=release&tag=api&limit=1`);
  assert.equal(listed.response.status, 200);
  assert.equal(listed.body.entries.length, 1);

  const brief = await harness.request(`${pathname}/brief?maxChars=2048`);
  assert.equal(brief.response.status, 200);
  assert.deepEqual(brief.body.brief.includedEntryIds, [initial.id]);
  assert.match(brief.body.brief.text, /Shared release gate/);
  assert.match(brief.body.brief.text, /Source: manual \/ thread-attribution-only/);

  const paginationKinds = [
    "decision", "risk", "handoff", "summary", "constraint",
    "requirement", "decision", "risk", "handoff",
  ];
  const paginationEntryIds = [];
  for (const [index, kind] of paginationKinds.entries()) {
    const extra = await harness.request(pathname, {
      method: "POST",
      json: {
        kind,
        title: `Pagination entry ${index + 1}`,
        body: `Stable page ${index + 1}.`,
        tags: ["pagination"],
        sourceType: "agent",
        idempotencyKey: `pagination-${index + 1}`,
      },
    });
    assert.equal(extra.response.status, 201);
    paginationEntryIds.push(extra.body.entry.id);
  }
  const paginationPath = `${pathname}?tag=pagination&limit=2`;
  const firstPage = await harness.request(paginationPath);
  assert.equal(firstPage.response.status, 200);
  assert.equal(firstPage.body.entries.length, 2);
  assert.ok(firstPage.body.nextCursor);
  const cursorPayload = JSON.parse(Buffer.from(firstPage.body.nextCursor, "base64url").toString("utf8"));
  assert.match(cursorPayload.filtersHash, /^sha256:[a-f0-9]{64}$/);

  const malformedCursor = Buffer.from(JSON.stringify({
    ...cursorPayload,
    after: { updatedAt: 3, id: [] },
  })).toString("base64url");
  const malformedCursorResponse = await harness.request(
    `${paginationPath}&cursor=${encodeURIComponent(malformedCursor)}`,
  );
  assert.equal(malformedCursorResponse.response.status, 400);
  assert.equal(malformedCursorResponse.body.error.code, "INVALID_CURSOR");

  const traversedIds = [];
  let page = firstPage.body;
  while (true) {
    assert.ok(page.entries.length <= 2);
    traversedIds.push(...page.entries.map((entry) => entry.id));
    if (page.nextCursor === null) break;
    const nextPage = await harness.request(
      `${paginationPath}&cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    assert.equal(nextPage.response.status, 200);
    page = nextPage.body;
  }
  assert.equal(traversedIds.length, paginationEntryIds.length);
  assert.equal(new Set(traversedIds).size, paginationEntryIds.length);
  assert.deepEqual(new Set(traversedIds), new Set(paginationEntryIds));
  assert.equal(page.nextCursor, null);

  const mismatchedCursor = await harness.request(`${pathname}?limit=2&kind=decision&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`);
  assert.equal(mismatchedCursor.response.status, 400);
  assert.equal(mismatchedCursor.body.error.code, "INVALID_CURSOR");
  const invalidCursor = await harness.request(`${pathname}?cursor=not-base64-json`);
  assert.equal(invalidCursor.response.status, 400);
  assert.equal(invalidCursor.body.error.code, "INVALID_CURSOR");

  const leakedPath = await harness.request(pathname, {
    method: "POST",
    json: { ...input, idempotencyKey: "path-1", title: "Local C:\\Users\\alice\\repo" },
  });
  assert.equal(leakedPath.response.status, 400);
  assert.equal(leakedPath.body.error.code, "INVALID_FIELD");

  return { initial, final: restored.body.entry };
}

test("local SQLite and cloud D1 context APIs preserve the same durable mutation contract", async () => {
  const local = await localHarness();
  const cloud = await cloudHarness();
  const [localResult, cloudResult] = await Promise.all([
    exerciseContextApi(local),
    exerciseContextApi(cloud),
  ]);
  assert.deepEqual(normalizeEntry(localResult.final), normalizeEntry(cloudResult.final));
});

test("a failed D1 revision insert rolls back the context update and global revision", async () => {
  const harness = await cloudHarness("context-atomicity");
  const created = await harness.request(`/api/projects/${harness.projectId}/context`, {
    method: "POST",
    json: {
      kind: "decision",
      title: "Atomic decision",
      body: "Keep entry and history together.",
      tags: [],
      sourceType: "manual",
    },
  });
  assert.equal(created.response.status, 201);
  const entry = created.body.entry;
  const beforeRevision = await harness.request("/api/revisions?since=0");

  await harness.cloud.db.prepare(`
    CREATE TRIGGER fail_context_revision BEFORE INSERT ON project_context_revisions
    WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'forced revision failure'); END;
  `).run();
  const failed = await harness.request(`/api/context/${entry.id}`, {
    method: "PATCH",
    json: { version: 1, title: "Must roll back" },
  });
  assert.equal(failed.response.status, 500);

  const unchanged = await harness.request(`/api/context/${entry.id}`);
  assert.equal(unchanged.body.entry.version, 1);
  assert.equal(unchanged.body.entry.title, "Atomic decision");
  const afterRevision = await harness.request(`/api/revisions?since=${beforeRevision.body.revision}`);
  assert.equal(afterRevision.body.changed, false);
  assert.equal(afterRevision.body.revision, beforeRevision.body.revision);
});

test("concurrent D1 context patches return one success and one version conflict", async () => {
  const harness = await cloudHarness("context-concurrency");
  const created = await harness.request(`/api/projects/${harness.projectId}/context`, {
    method: "POST",
    json: {
      kind: "decision",
      title: "Initial decision",
      body: "Only one concurrent writer may replace this body.",
      tags: ["concurrency"],
      sourceType: "manual",
    },
  });
  assert.equal(created.response.status, 201);
  const entry = created.body.entry;
  const beforeRevision = await harness.request("/api/revisions?since=0");

  const contenders = [
    { title: "Winner A", body: "A won the optimistic update." },
    { title: "Winner B", body: "B won the optimistic update." },
  ];
  const results = await Promise.all(contenders.map((patch) => harness.request(`/api/context/${entry.id}`, {
    method: "PATCH",
    json: { version: 1, ...patch },
  })));

  assert.deepEqual(results.map(({ response }) => response.status).sort(), [200, 409]);
  const conflict = results.find(({ response }) => response.status === 409);
  assert.equal(conflict.body.error.code, "VERSION_CONFLICT");
  assert.deepEqual(conflict.body.error.details, { expectedVersion: 1, actualVersion: 2 });

  const winner = results.find(({ response }) => response.status === 200).body.entry;
  const readback = await harness.request(`/api/context/${entry.id}`);
  assert.equal(readback.response.status, 200);
  assert.equal(readback.body.entry.version, 2);
  assert.equal(readback.body.entry.title, winner.title);
  assert.equal(readback.body.entry.body, winner.body);

  const revisions = await harness.request(`/api/context/${entry.id}/revisions`);
  assert.equal(revisions.response.status, 200);
  assert.deepEqual(revisions.body.revisions.map((revision) => revision.version), [2, 1]);
  assert.equal(new Set(revisions.body.revisions.map((revision) => revision.version)).size, 2);
  assert.equal(revisions.body.revisions[0].title, winner.title);
  assert.equal(revisions.body.revisions[0].body, winner.body);

  const afterRevision = await harness.request(`/api/revisions?since=${beforeRevision.body.revision}`);
  assert.equal(afterRevision.body.changed, true);
  assert.equal(afterRevision.body.revision, beforeRevision.body.revision + 1);
});
