import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { createContextMcpServer } from "../mcp/server.mjs";
import { createTaskboardServer } from "../server/app.mjs";

test("bundled executable completes the MCP stdio initialize handshake", async () => {
  const pluginRoot = path.resolve("plugins/dashi-taskboard");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["./mcp/server.mjs"],
    cwd: pluginRoot,
  });
  const client = new Client({ name: "context-mcp-stdio-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 7);
    assert.ok(listed.tools.some((tool) => tool.name === "taskboard_context_brief"));
  } finally {
    await client.close();
  }
});

async function freePort() {
  const server = createHttpServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function withMcpCompanion(callback, { roots = true } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dashi-mcp-"));
  const port = await freePort();
  const companion = createTaskboardServer({
    databasePath: path.join(directory, "taskboard.sqlite"),
    clientStoragePath: path.join(directory, "client-storage.json"),
    cloudConfigPath: path.join(directory, "cloud-companion.json"),
    attachmentsDirectory: path.join(directory, "attachments"),
  });
  await companion.listen({ host: "127.0.0.1", port });
  const previousUrl = process.env.CODEX_TASKBOARD_URL;
  process.env.CODEX_TASKBOARD_URL = `http://127.0.0.1:${port}`;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = createContextMcpServer();
  const client = new Client({ name: "context-mcp-test", version: "1.0.0" }, roots ? {
    capabilities: { roots: { listChanged: true } },
  } : undefined);
  if (roots) {
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(directory).href }],
    }));
  }
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await callback({ client, companion, directory, port });
  } finally {
    await client.close();
    await mcp.close();
    await companion.close();
    if (previousUrl === undefined) delete process.env.CODEX_TASKBOARD_URL;
    else process.env.CODEX_TASKBOARD_URL = previousUrl;
    await rm(directory, { recursive: true, force: true });
  }
}

test("MCP initialize/list exposes strict context tools and maps the advertised root without leaking it", async () => {
  await withMcpCompanion(async ({ client, companion, directory }) => {
    const projectResponse = await fetch(`http://127.0.0.1:${companion.server.address().port}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "mapped", name: "Mapped", workspacePath: directory }),
    });
    assert.equal(projectResponse.status, 201);

    const listed = await client.listTools();
    const expected = [
      "taskboard_context_current_project",
      "taskboard_context_brief",
      "taskboard_context_search",
      "taskboard_context_get",
      "taskboard_context_publish",
      "taskboard_context_update",
      "taskboard_context_archive",
    ];
    assert.deepEqual(listed.tools.map((tool) => tool.name), expected);
    for (const tool of listed.tools) {
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must reject unknown input fields`);
      assert.ok(tool.outputSchema, `${tool.name} must declare an output schema`);
      assert.equal(tool.annotations.openWorldHint, false);
    }
    const currentProjectTool = listed.tools.find((tool) => tool.name === "taskboard_context_current_project");
    assert.equal(currentProjectTool.inputSchema.required, undefined);
    for (const tool of listed.tools) assert.equal(JSON.stringify(tool.inputSchema).includes("workspacePath"), false);
    assert.equal(listed.tools.find((tool) => tool.name === "taskboard_context_archive").annotations.destructiveHint, false);

    const current = await client.callTool({
      name: "taskboard_context_current_project",
      arguments: {},
    });
    assert.equal(current.structuredContent.ok, true);
    assert.equal(current.structuredContent.data.project.id, "mapped");
    assert.doesNotMatch(JSON.stringify(current), /workspacePath|gitWorktreePath|dashi-mcp-/i);
  });
});

test("MCP reports an explicit unsupported-roots error instead of accepting a device path", async () => {
  await withMcpCompanion(async ({ client }) => {
    const brief = await client.callTool({ name: "taskboard_context_brief", arguments: {} });
    assert.equal(brief.isError, true);
    assert.equal(brief.structuredContent.error.status, 404);
    assert.equal(brief.structuredContent.error.code, "ROOTS_UNSUPPORTED");
    assert.doesNotMatch(JSON.stringify(brief), /workspacePath|[A-Za-z]:[\\/]/i);
  }, { roots: false });
});

test("MCP read/write tools preserve envelopes, idempotency, and 409 conflicts", async () => {
  await withMcpCompanion(async ({ client }) => {
    const publishArgs = {
      projectId: "local",
      kind: "decision",
      title: "Use a shared API",
      body: "The companion is the only database boundary.",
      tags: ["architecture"],
      sourceType: "agent",
      idempotencyKey: "mcp-decision-1",
    };
    const created = await client.callTool({ name: "taskboard_context_publish", arguments: publishArgs });
    assert.equal(created.isError, undefined);
    assert.equal(created.structuredContent.ok, true);
    assert.equal(created.structuredContent.data.entry.version, 1);
    assert.match(created.content[0].text, /Published decision/);

    const replay = await client.callTool({ name: "taskboard_context_publish", arguments: publishArgs });
    assert.equal(replay.structuredContent.data.entry.id, created.structuredContent.data.entry.id);
    assert.equal(replay.structuredContent.data.entry.version, 1);

    const entryId = created.structuredContent.data.entry.id;
    const search = await client.callTool({ name: "taskboard_context_search", arguments: { projectId: "local", query: "companion" } });
    assert.equal(search.structuredContent.data.entries[0].id, entryId);
    const fetched = await client.callTool({ name: "taskboard_context_get", arguments: { id: entryId } });
    assert.equal(fetched.structuredContent.data.entry.id, entryId);

    const updated = await client.callTool({
      name: "taskboard_context_update",
      arguments: { id: entryId, version: 1, body: "The companion remains the only database boundary.", idempotencyKey: "mcp-update-1" },
    });
    assert.equal(updated.structuredContent.data.entry.version, 2);

    const conflict = await client.callTool({
      name: "taskboard_context_update",
      arguments: { id: entryId, version: 1, body: "stale edit" },
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.error.status, 409);
    assert.equal(conflict.structuredContent.error.code, "VERSION_CONFLICT");
    assert.match(conflict.content[0].text, /VERSION_CONFLICT/);

    const brief = await client.callTool({ name: "taskboard_context_brief", arguments: { projectId: "local" } });
    assert.deepEqual(brief.structuredContent.data.brief.includedEntryIds, [entryId]);

    const archived = await client.callTool({ name: "taskboard_context_archive", arguments: { id: entryId, version: 2 } });
    assert.equal(archived.structuredContent.data.entry.archivedAt !== null, true);
  });
});

test("MCP errors retain 404, 409, authentication, and cloud-failure codes without leakage", async () => {
  const server = createHttpServer((request, response) => {
    const route = new URL(request.url, "http://127.0.0.1").pathname;
    const status = route.endsWith("/missing") ? 404 : route.endsWith("/remote") ? 502 : 401;
    const code = route.endsWith("/missing") ? "CONTEXT_NOT_FOUND" : route.endsWith("/remote") ? "REMOTE_UNAVAILABLE" : "UNAUTHORIZED";
    const payload = { error: { code, message: "Authorization: Basic super-secret C:\\Users\\private\\db", details: { authorization: "Basic super-secret", path: "C:\\Users\\private" } } };
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const previousUrl = process.env.CODEX_TASKBOARD_URL;
  process.env.CODEX_TASKBOARD_URL = `http://127.0.0.1:${server.address().port}`;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = createContextMcpServer();
  const client = new Client({ name: "context-mcp-errors", version: "1.0.0" });
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const missing = await client.callTool({ name: "taskboard_context_get", arguments: { id: "missing" } });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.status, 404);
    assert.equal(missing.structuredContent.error.code, "CONTEXT_NOT_FOUND");

    const remote = await client.callTool({ name: "taskboard_context_get", arguments: { id: "remote" } });
    assert.equal(remote.isError, true);
    assert.equal(remote.structuredContent.error.status, 502);
    assert.equal(remote.structuredContent.error.code, "REMOTE_UNAVAILABLE");

    const unauthorized = await client.callTool({ name: "taskboard_context_get", arguments: { id: "auth" } });
    assert.equal(unauthorized.isError, true);
    assert.equal(unauthorized.structuredContent.error.status, 401);
    assert.equal(unauthorized.structuredContent.error.code, "UNAUTHORIZED");
    assert.doesNotMatch(JSON.stringify(unauthorized), /super-secret|Authorization|C:\\Users\\private/i);
  } finally {
    await client.close();
    await mcp.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousUrl === undefined) delete process.env.CODEX_TASKBOARD_URL;
    else process.env.CODEX_TASKBOARD_URL = previousUrl;
  }
});
