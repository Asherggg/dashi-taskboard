import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function json(relativePath) {
  return JSON.parse(await readFile(path.join(root, relativePath), "utf8"));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const manifest = await json(".codex-plugin/plugin.json");
assert(manifest.name === "dashi-taskboard", "plugin name must be dashi-taskboard");
assert(manifest.skills === "./skills/", "plugin skills path must be ./skills/");
assert(manifest.mcpServers && typeof manifest.mcpServers === "object", "plugin MCP servers must be declared inline");
assert(manifest.interface?.displayName, "plugin display name is required");

const server = manifest.mcpServers["dashi-taskboard-context"];
assert(server?.command === "node", "bundled MCP server must use Node.js");
assert(Array.isArray(server.args) && server.args.includes("./mcp/server.mjs"), "bundled MCP server entrypoint is invalid");
assert(server.cwd === "./", "bundled MCP server cwd must resolve from the plugin root");

await Promise.all([
  access(path.join(root, "mcp/server.mjs")),
  access(path.join(root, "skills/manage-taskboard/SKILL.md")),
  access(path.join(root, "skills/shared-project-context/SKILL.md")),
]);

const marketplace = await json(".agents/plugins/marketplace.json");
const entry = marketplace.plugins?.find((plugin) => plugin.name === manifest.name);
assert(entry?.source?.source === "local", "repo marketplace entry must be local");
assert(typeof entry?.source?.path === "string" && entry.source.path.startsWith("./"), "marketplace source path must be relative");
const packagedRoot = path.resolve(root, entry.source.path);
assert(
  packagedRoot === root || packagedRoot.startsWith(`${root}${path.sep}`),
  "marketplace source path must remain inside the repository",
);
const packagedManifest = JSON.parse(await readFile(path.join(packagedRoot, ".codex-plugin/plugin.json"), "utf8"));
assert(packagedManifest.name === manifest.name, "packaged plugin name must match the source manifest");
assert(packagedManifest.version === manifest.version, "packaged plugin version must match the source manifest");

await Promise.all([
  access(path.join(packagedRoot, "mcp/server.mjs")),
  access(path.join(packagedRoot, "skills/manage-taskboard/SKILL.md")),
  access(path.join(packagedRoot, "skills/shared-project-context/SKILL.md")),
]);

const bundledMcp = await readFile(path.join(packagedRoot, "mcp/server.mjs"), "utf8");
assert(!bundledMcp.includes(root), "bundled MCP server must not encode the checkout path");
assert(!bundledMcp.includes("CODEX_TASKBOARD_CWD"), "bundled MCP server must not depend on a private cwd environment variable");

console.log("Dashi Taskboard plugin structure is valid.");
