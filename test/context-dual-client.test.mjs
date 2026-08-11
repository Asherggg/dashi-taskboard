import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { createCloudWorkerHarness } from "./helpers/cloud-worker-harness.mjs";

const pluginRoot = path.resolve("plugins/dashi-taskboard");

async function packagedServerConfig() {
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(typeof manifest.mcpServers, "object", "packaged manifest must declare MCP servers inline");
  const server = manifest.mcpServers["dashi-taskboard-context"];
  assert.ok(server, "packaged manifest must declare dashi-taskboard-context");
  return {
    command: server.command,
    args: server.args,
    cwd: path.resolve(pluginRoot, server.cwd),
  };
}

async function companionFacade(cloud, { actorName, projectId, workspacePath }) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/api/projects") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          projects: [{ id: projectId, name: "Shared project", workspacePath }],
        }));
        return;
      }

      let body = "";
      for await (const chunk of request) body += chunk;
      const result = await cloud.request(`${url.pathname}${url.search}`, {
        method: request.method,
        actorName,
        ...(body ? { json: JSON.parse(body) } : {}),
      });
      response.writeHead(result.response.status, { "content-type": "application/json" });
      response.end(result.body === undefined ? "" : JSON.stringify(result.body));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "TEST_FACADE_ERROR", message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function withPackagedMcp(origin, root, callback) {
  const launch = await packagedServerConfig();
  const env = Object.fromEntries(Object.entries(process.env).filter((entry) => entry[1] !== undefined));
  env.CODEX_TASKBOARD_URL = origin;
  delete env.CODEX_TASKBOARD_CWD;
  assert.equal("CODEX_TASKBOARD_CWD" in env, false);
  const transport = new StdioClientTransport({ ...launch, env });
  const client = new Client({ name: "dual-client-e2e", version: "1.0.0" }, {
    capabilities: { roots: { listChanged: true } },
  });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(root).href }],
  }));
  await client.connect(transport);
  try {
    return await callback(client);
  } finally {
    await client.close();
  }
}

test("two clients with different local paths share a cloud decision through MCP", async () => {
  const cloud = await createCloudWorkerHarness();
  const testRoot = await mkdtemp(path.join(os.tmpdir(), "dashi-packaged-dual-client-"));
  const projectId = "dual-client-context";
  const deviceAPath = path.join(testRoot, "device-a", "dashi");
  const deviceBPath = path.join(testRoot, "device-b", "dashi");
  await Promise.all([
    mkdir(deviceAPath, { recursive: true }),
    mkdir(deviceBPath, { recursive: true }),
  ]);
  const createdProject = await cloud.request("/api/projects", {
    method: "POST",
    actorName: "Alice",
    json: { id: projectId, name: "Shared project" },
  });
  assert.equal(createdProject.response.status, 201);

  const deviceA = await companionFacade(cloud, {
    actorName: "Alice",
    projectId,
    workspacePath: deviceAPath,
  });
  const deviceB = await companionFacade(cloud, {
    actorName: "Bob",
    projectId,
    workspacePath: deviceBPath,
  });

  try {
    const launch = await packagedServerConfig();
    assert.equal(launch.cwd, pluginRoot);
    assert.notEqual(launch.cwd, deviceBPath);

    const published = await withPackagedMcp(deviceA.origin, deviceAPath, (client) => client.callTool({
      name: "taskboard_context_publish",
      arguments: {
        kind: "decision",
        title: "Use the companion HTTP boundary",
        body: "MCP reads and writes shared context only through the companion API.",
        tags: ["architecture", "e2e"],
        sourceType: "agent",
        idempotencyKey: "dual-client-decision-1",
      },
    }));
    assert.equal(published.structuredContent.ok, true);

    const readback = await withPackagedMcp(deviceB.origin, deviceBPath, async (client) => {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 7);
      assert.equal(JSON.stringify(listed.tools).includes("workspacePath"), false);
      const current = await client.callTool({
        name: "taskboard_context_current_project",
        arguments: {},
      });
      const brief = await client.callTool({
        name: "taskboard_context_brief",
        arguments: {},
      });
      const search = await client.callTool({
        name: "taskboard_context_search",
        arguments: { query: "companion HTTP", kind: "decision" },
      });
      return { current, brief, search };
    });

    assert.equal(readback.current.structuredContent.data.project.id, projectId);
    assert.match(readback.brief.structuredContent.data.brief.text, /companion HTTP boundary/i);
    assert.equal(readback.search.structuredContent.data.entries[0].title, "Use the companion HTTP boundary");
    const visible = JSON.stringify({ published, readback });
    assert.equal(visible.includes(deviceAPath), false);
    assert.equal(visible.includes(deviceBPath), false);
    assert.doesNotMatch(visible, /workspacePath|Authorization|two-person-shared-secret/i);

    const cloudReadback = await cloud.request(`/api/projects/${projectId}/context?query=companion`, {
      actorName: "Verifier",
    });
    assert.equal(cloudReadback.response.status, 200);
    assert.equal(cloudReadback.body.entries.length, 1);
    const cloudVisible = JSON.stringify(cloudReadback.body);
    assert.equal(cloudVisible.includes(deviceAPath), false);
    assert.equal(cloudVisible.includes(deviceBPath), false);
    assert.doesNotMatch(cloudVisible, /workspacePath|Authorization/i);
  } finally {
    await Promise.all([deviceA.close(), deviceB.close()]);
    await cloud.dispose();
    await rm(testRoot, { recursive: true, force: true });
  }
});
