export const CONTEXT_KINDS = [
  "requirement",
  "decision",
  "constraint",
  "fact",
  "risk",
  "handoff",
  "summary",
];

export const CONTEXT_SOURCE_TYPES = [
  "manual",
  "issue",
  "comment",
  "thread_summary",
  "agent",
];

export class ContextValidationError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "ContextValidationError";
    this.status = 400;
    this.code = code;
    this.details = details;
  }
}

function fail(message, details) {
  throw new ContextValidationError("INVALID_FIELD", message, details);
}

// Context is durable project data, so device-local paths must never enter it.
function rejectDevicePath(value, name) {
  if (typeof value !== "string") return;
  if (/(^|[\s`([{])(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|root|var|tmp|usr|opt|mnt|private)\/)/.test(value)) {
    fail(`'${name}' cannot contain an absolute device path`);
  }
}

function text(value, name, { required = false, nullable = false, max = 256 } = {}) {
  if (value === undefined) {
    if (required) fail(`'${name}' is required`);
    return undefined;
  }
  if (nullable && value === null) return null;
  if (typeof value !== "string") fail(`'${name}' must be a string${nullable ? " or null" : ""}`);
  const normalized = value.trim();
  if (required && normalized.length === 0) fail(`'${name}' cannot be empty`);
  if (Array.from(normalized).length > max) fail(`'${name}' cannot exceed ${max} characters`);
  rejectDevicePath(normalized, name);
  return normalized;
}

function tags(value, { optional = false } = {}) {
  if (value === undefined && optional) return undefined;
  if (!Array.isArray(value) || value.length > 20) fail("'tags' must be an array with at most 20 entries");
  const result = value.map((item) => text(item, "tag", { required: true, max: 64 }));
  if (new Set(result).size !== result.length) fail("'tags' must contain unique values");
  return result;
}

export function parseContextCreate(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ContextValidationError("INVALID_BODY", "Request body must be a JSON object");
  }
  const allowed = new Set([
    "kind", "title", "body", "tags", "sourceType", "sourceId", "sourceThreadId",
    "pinned", "idempotencyKey",
  ]);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) throw new ContextValidationError("UNKNOWN_FIELD", `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
  if (!CONTEXT_KINDS.includes(body.kind)) fail(`'kind' must be one of: ${CONTEXT_KINDS.join(", ")}`);
  const title = text(body.title, "title", { required: true, max: 200 });
  const content = text(body.body, "body", { required: true, max: 65536 });
  if (new TextEncoder().encode(content).byteLength > 64 * 1024) fail("'body' cannot exceed 64 KiB");
  if (!CONTEXT_SOURCE_TYPES.includes(body.sourceType)) fail(`'sourceType' must be one of: ${CONTEXT_SOURCE_TYPES.join(", ")}`);
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") fail("'pinned' must be a boolean");
  return {
    kind: body.kind,
    title,
    body: content,
    tags: tags(body.tags ?? []),
    sourceType: body.sourceType,
    sourceId: text(body.sourceId ?? null, "sourceId", { nullable: true, max: 256 }),
    sourceThreadId: text(body.sourceThreadId ?? null, "sourceThreadId", { nullable: true, max: 256 }),
    pinned: body.pinned ?? false,
    idempotencyKey: text(body.idempotencyKey ?? null, "idempotencyKey", { nullable: true, max: 256 }),
  };
}

export function parseContextPatch(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ContextValidationError("INVALID_BODY", "Request body must be a JSON object");
  }
  const allowed = new Set([
    "version", "kind", "title", "body", "tags", "sourceType", "sourceId", "sourceThreadId",
    "pinned", "idempotencyKey",
  ]);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) throw new ContextValidationError("UNKNOWN_FIELD", `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
  if (!Number.isSafeInteger(body.version) || body.version < 1) fail("'version' must be a positive integer");
  const changes = { version: body.version };
  if (body.kind !== undefined) {
    if (!CONTEXT_KINDS.includes(body.kind)) fail(`'kind' must be one of: ${CONTEXT_KINDS.join(", ")}`);
    changes.kind = body.kind;
  }
  if (body.title !== undefined) changes.title = text(body.title, "title", { required: true, max: 200 });
  if (body.body !== undefined) {
    changes.body = text(body.body, "body", { required: true, max: 65536 });
    if (new TextEncoder().encode(changes.body).byteLength > 64 * 1024) fail("'body' cannot exceed 64 KiB");
  }
  if (body.tags !== undefined) changes.tags = tags(body.tags);
  if (body.sourceType !== undefined) {
    if (!CONTEXT_SOURCE_TYPES.includes(body.sourceType)) fail(`'sourceType' must be one of: ${CONTEXT_SOURCE_TYPES.join(", ")}`);
    changes.sourceType = body.sourceType;
  }
  for (const key of ["sourceId", "sourceThreadId", "idempotencyKey"]) {
    if (body[key] !== undefined) changes[key] = text(body[key], key, { nullable: true, max: 256 });
  }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== "boolean") fail("'pinned' must be a boolean");
    changes.pinned = body.pinned;
  }
  if (Object.keys(changes).length === 1) throw new ContextValidationError("INVALID_BODY", "PATCH requires at least one context field");
  return changes;
}

export function parseContextQuery(searchParams) {
  const allowed = new Set(["query", "kind", "tag", "pinned", "archived", "limit", "cursor", "maxChars"]);
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) throw new ContextValidationError("UNKNOWN_QUERY_PARAMETER", `Unknown query parameter: ${key}`);
    if (searchParams.getAll(key).length !== 1) throw new ContextValidationError("INVALID_QUERY_PARAMETER", `Query parameter '${key}' cannot be repeated`);
  }
  const rawLimit = searchParams.get("limit");
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ContextValidationError("INVALID_QUERY_PARAMETER", "'limit' must be an integer from 1 to 100");
  const archived = searchParams.get("archived") ?? "false";
  if (!["false", "true", "all"].includes(archived)) throw new ContextValidationError("INVALID_QUERY_PARAMETER", "'archived' must be false, true, or all");
  const pinned = searchParams.get("pinned");
  if (pinned !== null && pinned !== "true" && pinned !== "false") throw new ContextValidationError("INVALID_QUERY_PARAMETER", "'pinned' must be true or false");
  const kind = searchParams.get("kind");
  if (kind !== null && !CONTEXT_KINDS.includes(kind)) throw new ContextValidationError("INVALID_QUERY_PARAMETER", "'kind' is invalid");
  const maxCharsRaw = searchParams.get("maxChars");
  const maxChars = maxCharsRaw === null ? 12000 : Number(maxCharsRaw);
  if (!Number.isInteger(maxChars) || maxChars < 256 || maxChars > 32000) throw new ContextValidationError("INVALID_QUERY_PARAMETER", "'maxChars' must be an integer from 256 to 32000");
  return {
    query: searchParams.get("query") ?? "",
    kind,
    tag: searchParams.get("tag"),
    pinned: pinned === null ? null : pinned === "true",
    archived,
    limit,
    cursor: searchParams.get("cursor"),
    maxChars,
  };
}

export function contextFromRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    tags: JSON.parse(row.tags),
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceThreadId: row.source_thread_id,
    authorType: row.author_type,
    authorId: row.author_id,
    authorName: row.author_name,
    pinned: Boolean(row.pinned),
    archivedAt: row.archived_at,
    version: row.version,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function revisionFromRow(row) {
  return {
    id: row.id,
    entryId: row.entry_id,
    version: row.version,
    kind: row.kind,
    title: row.title,
    body: row.body,
    tags: JSON.parse(row.tags),
    authorId: row.author_id,
    authorName: row.author_name,
    createdAt: row.created_at,
  };
}

function filterKey(filters) {
  return JSON.stringify({
    query: filters.query,
    kind: filters.kind,
    tag: filters.tag,
    pinned: filters.pinned,
    archived: filters.archived,
  });
}

const SHA256_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

function digest(value) {
  const source = new TextEncoder().encode(value);
  const size = Math.ceil((source.length + 9) / 64) * 64;
  const bytes = new Uint8Array(size);
  bytes.set(source);
  bytes[source.length] = 0x80;
  const view = new DataView(bytes.buffer);
  const bitLength = source.length * 8;
  view.setUint32(size - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(size - 4, bitLength >>> 0, false);

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < size; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const previous15 = words[index - 15];
      const previous2 = words[index - 2];
      const sigma0 = rotateRight(previous15, 7) ^ rotateRight(previous15, 18) ^ (previous15 >>> 3);
      const sigma1 = rotateRight(previous2, 17) ^ rotateRight(previous2, 19) ^ (previous2 >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temporary1 = (h + sum1 + choice + SHA256_CONSTANTS[index] + words[index]) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temporary1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temporary1 + temporary2) >>> 0;
    }
    for (const [index, valuePart] of [a, b, c, d, e, f, g, h].entries()) {
      hash[index] = (hash[index] + valuePart) >>> 0;
    }
  }
  return `sha256:${hash.map((part) => part.toString(16).padStart(8, "0")).join("")}`;
}

export function encodeContextCursor(filters, entry) {
  const payload = {
    v: 1,
    after: { updatedAt: entry.updatedAt, id: entry.id },
    filtersHash: digest(filterKey(filters)),
  };
  return btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeContextCursor(filters, cursor) {
  if (!cursor) return null;
  try {
    const decoded = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const payload = JSON.parse(decoded);
    if (payload?.v !== 1 || payload.filtersHash !== digest(filterKey(filters))) throw new Error("cursor mismatch");
    if (
      !payload.after
      || typeof payload.after.updatedAt !== "string"
      || payload.after.updatedAt.length === 0
      || typeof payload.after.id !== "string"
      || payload.after.id.length === 0
    ) throw new Error("cursor shape");
    return payload.after;
  } catch {
    throw new ContextValidationError("INVALID_CURSOR", "Cursor is invalid or does not match these filters");
  }
}

function briefOrder(entries) {
  const rank = new Map([
    ["requirement", 1], ["constraint", 2], ["decision", 3], ["risk", 4], ["handoff", 5], ["summary", 6],
  ]);
  return [...entries].sort((left, right) => (
    Number(right.pinned) - Number(left.pinned)
    || (left.pinned && right.pinned
      ? right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id)
      : (rank.get(left.kind) ?? 9) - (rank.get(right.kind) ?? 9)
        || right.updatedAt.localeCompare(left.updatedAt)
        || right.id.localeCompare(left.id))
  ));
}

export function buildContextBrief(projectId, entries, maxChars = 12000) {
  const includedEntryIds = [];
  const blocks = [];
  let used = 0;
  let truncated = false;
  const eligible = entries.filter((entry) => (
    !entry.archivedAt
    && (entry.pinned || ["requirement", "constraint", "decision", "risk", "handoff", "summary"].includes(entry.kind))
  ));
  for (const entry of briefOrder(eligible)) {
    const tagsText = entry.tags.length ? `\nTags: ${entry.tags.join(", ")}` : "";
    const sourceParts = [entry.sourceType, entry.sourceId, entry.sourceThreadId].filter(Boolean);
    const sourceText = sourceParts.length ? `\nSource: ${sourceParts.join(" / ")}` : "";
    const block = `## ${entry.kind}: ${entry.title}\n${entry.body}${tagsText}${sourceText}`;
    const separator = blocks.length ? "\n\n" : "";
    if (used + separator.length + block.length > maxChars) {
      truncated = true;
      break;
    }
    blocks.push(block);
    used += separator.length + block.length;
    includedEntryIds.push(entry.id);
  }
  return { projectId, text: blocks.join("\n\n"), includedEntryIds, truncated, maxChars };
}

export function contextCanonicalInput(input) {
  return JSON.stringify({
    kind: input.kind,
    title: input.title,
    body: input.body,
    tags: input.tags,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceThreadId: input.sourceThreadId,
    pinned: input.pinned,
  });
}
