#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const DEFAULT_URL = "http://127.0.0.1:47823";
const KINDS = ["requirement", "decision", "constraint", "fact", "risk", "handoff", "summary"];
const SOURCE_TYPES = ["manual", "issue", "comment", "thread_summary", "agent"];
const PRIVATE_KEYS = /authorization|password|sharedkey|token|workspacepath|gitworktreepath|environment/i;
const PRIVATE_TEXT = /(?:\b[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:Users|home)\/)[^\s"'<>]*/g;

function sanitizeText(value) {
  return value
    .replace(PRIVATE_TEXT, "[redacted-device-path]")
    .replace(/\bAuthorization\s*:\s*(?:Basic|Bearer)\s+\S+/gi, "[redacted-credential]")
    .replace(/\b(?:TASKBOARD_SHARED_SECRET|CODEX_TASKBOARD_KEY|CLOUDFLARE_API_TOKEN)\s*[=:]\s*\S+/gi, "[redacted-secret]");
}

function companionUrl() {
  const url = new URL(process.env.CODEX_TASKBOARD_URL || DEFAULT_URL);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("CODEX_TASKBOARD_URL must point to the local loopback companion");
  }
  return url;
}

function sanitize(value) {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (
    PRIVATE_KEYS.test(key) ? [] : [[key, sanitize(item)]]
  )));
}

async function api(route, init = {}) {
  const url = new URL(route, companionUrl());
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  headers.set("x-taskboard-client", "taskctl");
  if (init.body !== undefined) headers.set("content-type", "application/json");
  let response;
  try {
    response = await fetch(url, { ...init, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  } catch (error) {
    const failure = new Error(`Local Taskboard companion is unavailable: ${error.message}`);
    failure.status = 502;
    failure.code = "COMPANION_UNAVAILABLE";
    throw failure;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    const failure = new Error("Taskboard companion returned invalid JSON");
    failure.status = response.status || 502;
    failure.code = "INVALID_COMPANION_RESPONSE";
    throw failure;
  }
  if (!response.ok) {
    const failure = new Error(payload?.error?.message || `Taskboard request failed with HTTP ${response.status}`);
    failure.status = response.status;
    failure.code = payload?.error?.code || "TASKBOARD_REQUEST_FAILED";
    failure.details = sanitize(payload?.error?.details);
    throw failure;
  }
  return payload;
}

function sameOrChild(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function currentProject(workspacePath) {
  const projects = (await api("/api/projects")).projects;
  const absoluteCwd = path.resolve(workspacePath);
  const matched = projects
    .filter((project) => typeof project.workspacePath === "string" && sameOrChild(absoluteCwd, path.resolve(project.workspacePath)))
    .sort((left, right) => right.workspacePath.length - left.workspacePath.length)[0]
    ?? projects.find((project) => project.id === "local");
  if (!matched) {
    const failure = new Error("No Taskboard project is mapped to the current working directory");
    failure.status = 404;
    failure.code = "PROJECT_NOT_FOUND";
    throw failure;
  }
  return { id: matched.id, name: matched.name };
}

async function currentProjectFromRoots(mcpServer) {
  let roots;
  try {
    roots = await mcpServer.server.listRoots();
  } catch {
    const failure = new Error("MCP client does not advertise roots capability; pass projectId explicitly.");
    failure.status = 404;
    failure.code = "ROOTS_UNSUPPORTED";
    throw failure;
  }
  const workspacePaths = [];
  for (const root of roots?.roots ?? []) {
    try {
      const rootUrl = new URL(root.uri);
      if (rootUrl.protocol !== "file:") continue;
      const workspacePath = path.resolve(fileURLToPath(rootUrl));
      if (path.isAbsolute(workspacePath)) workspacePaths.push(workspacePath);
    } catch {
      // Ignore non-file or malformed roots. The model never receives these values.
    }
  }
  if (workspacePaths.length === 0) {
    const failure = new Error("MCP client returned no usable file roots; pass projectId explicitly.");
    failure.status = 404;
    failure.code = "ROOTS_EMPTY";
    throw failure;
  }
  const projects = (await api("/api/projects")).projects;
  const matched = projects
    .filter((project) => typeof project.workspacePath === "string"
      && workspacePaths.some((workspacePath) => sameOrChild(workspacePath, path.resolve(project.workspacePath))))
    .sort((left, right) => right.workspacePath.length - left.workspacePath.length)[0]
    ?? projects.find((project) => project.id === "local");
  if (!matched) {
    const failure = new Error("No Taskboard project is mapped to the MCP client's roots");
    failure.status = 404;
    failure.code = "PROJECT_NOT_FOUND";
    throw failure;
  }
  return { id: matched.id, name: matched.name };
}

function result(data, text) {
  const structuredContent = { ok: true, data: sanitize(data) };
  return { content: [{ type: "text", text: sanitizeText(text) }], structuredContent };
}

function toolHandler(handler) {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      const structuredContent = {
        ok: false,
        error: {
          status: Number.isInteger(error.status) ? error.status : 500,
          code: error.code || "INTERNAL_ERROR",
          message: sanitizeText(error.message || "Unexpected error"),
          ...(error.details === undefined ? {} : { details: sanitize(error.details) }),
        },
      };
      return {
        isError: true,
        content: [{ type: "text", text: `${structuredContent.error.code}: ${structuredContent.error.message}` }],
        structuredContent,
      };
    }
  };
}

async function projectId(value, mcpServer) {
  if (value) return value;
  return (await currentProjectFromRoots(mcpServer)).id;
}

const successSchema = {
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.record(z.string(), z.unknown()).optional(),
};
const strictObject = (shape) => z.object(shape).strict();
const optionalProjectId = z.string().min(1).max(64).optional();
const optionalString = z.string().max(256).nullable().optional();
const optionalIdempotencyKey = z.string().min(1).max(256).optional();

export function createContextMcpServer() {
  const server = new McpServer({ name: "dashi-taskboard-context", version: "0.2.0" });

  server.registerTool("taskboard_context_current_project", {
    title: "Current Taskboard project",
    description: "Resolve the caller's current Codex workspace to its Taskboard project without exposing the device path.",
    inputSchema: strictObject({}),
    outputSchema: successSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, toolHandler(async () => {
    const project = await currentProjectFromRoots(server);
    return result({ project }, `Current Taskboard project: ${project.name} (${project.id})`);
  }));

  server.registerTool("taskboard_context_brief", {
    title: "Project context brief",
    description: "Read the deterministic bounded shared context brief for the current or specified project.",
    inputSchema: strictObject({
      projectId: optionalProjectId,
      maxChars: z.number().int().min(256).max(32000).optional(),
    }),
    outputSchema: successSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, toolHandler(async ({ projectId: requested, maxChars }) => {
    const id = await projectId(requested, server);
    const query = new URLSearchParams();
    if (maxChars !== undefined) query.set("maxChars", String(maxChars));
    const payload = await api(`/api/projects/${encodeURIComponent(id)}/context/brief?${query}`);
    return result(payload, payload.brief.text || "No shared project context is available.");
  }));

  server.registerTool("taskboard_context_search", {
    title: "Search project context",
    description: "Search and filter durable shared project context entries.",
    inputSchema: strictObject({
      projectId: optionalProjectId,
      query: z.string().max(1000).optional(),
      kind: z.enum(KINDS).optional(),
      tag: z.string().max(64).optional(),
      pinned: z.boolean().optional(),
      archived: z.enum(["false", "true", "all"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(4096).optional(),
    }),
    outputSchema: successSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, toolHandler(async ({ projectId: requested, ...filters }) => {
    const id = await projectId(requested, server);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) query.set(key, String(value));
    const payload = await api(`/api/projects/${encodeURIComponent(id)}/context?${query}`);
    return result(payload, payload.entries.length ? payload.entries.map((entry) => `${entry.kind}: ${entry.title}`).join("\n") : "No matching context entries.");
  }));

  server.registerTool("taskboard_context_get", {
    title: "Get context entry",
    description: "Read one shared project context entry by id.",
    inputSchema: strictObject({ id: z.string().min(1).max(256) }),
    outputSchema: successSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, toolHandler(async ({ id }) => {
    const payload = await api(`/api/context/${encodeURIComponent(id)}`);
    return result(payload, `${payload.entry.kind}: ${payload.entry.title}\n${payload.entry.body}`);
  }));

  server.registerTool("taskboard_context_publish", {
    title: "Publish project context",
    description: "Publish durable, non-sensitive project context with idempotent retry support.",
    inputSchema: strictObject({
      projectId: optionalProjectId,
      kind: z.enum(KINDS),
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(65536),
      tags: z.array(z.string().min(1).max(64)).max(20).optional(),
      sourceType: z.enum(SOURCE_TYPES),
      sourceId: optionalString,
      sourceThreadId: optionalString,
      pinned: z.boolean().optional(),
      idempotencyKey: optionalIdempotencyKey,
    }),
    outputSchema: successSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, toolHandler(async ({ projectId: requested, ...input }) => {
    const id = await projectId(requested, server);
    const payload = await api(`/api/projects/${encodeURIComponent(id)}/context`, { method: "POST", body: { ...input, tags: input.tags ?? [], pinned: input.pinned ?? false } });
    return result(payload, `Published ${payload.entry.kind}: ${payload.entry.title} (version ${payload.entry.version})`);
  }));

  server.registerTool("taskboard_context_update", {
    title: "Update project context",
    description: "Update a context entry using its optimistic-lock version.",
    inputSchema: strictObject({
      id: z.string().min(1).max(256),
      version: z.number().int().min(1),
      kind: z.enum(KINDS).optional(),
      title: z.string().min(1).max(200).optional(),
      body: z.string().min(1).max(65536).optional(),
      tags: z.array(z.string().min(1).max(64)).max(20).optional(),
      sourceType: z.enum(SOURCE_TYPES).optional(),
      sourceId: optionalString,
      sourceThreadId: optionalString,
      pinned: z.boolean().optional(),
      idempotencyKey: optionalIdempotencyKey,
    }),
    outputSchema: successSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, toolHandler(async ({ id, ...input }) => {
    const payload = await api(`/api/context/${encodeURIComponent(id)}`, { method: "PATCH", body: input });
    return result(payload, `Updated ${payload.entry.kind}: ${payload.entry.title} to version ${payload.entry.version}`);
  }));

  server.registerTool("taskboard_context_archive", {
    title: "Archive project context",
    description: "Archive a context entry using its optimistic-lock version; no physical delete is performed.",
    inputSchema: strictObject({ id: z.string().min(1).max(256), version: z.number().int().min(1), idempotencyKey: optionalIdempotencyKey }),
    outputSchema: successSchema,
    // Archive is reversible through the companion's restore route.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, toolHandler(async ({ id, ...input }) => {
    const payload = await api(`/api/context/${encodeURIComponent(id)}/archive`, { method: "POST", body: input });
    return result(payload, `Archived ${payload.entry.kind}: ${payload.entry.title} at version ${payload.entry.version}`);
  }));

  return server;
}

export async function main() {
  const server = createContextMcpServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
