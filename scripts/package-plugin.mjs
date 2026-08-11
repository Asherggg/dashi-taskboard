import { cp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "plugins", "dashi-taskboard");
const execFileAsync = promisify(execFile);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

for (const relative of [".codex-plugin", "skills"]) {
  await cp(path.join(root, relative), path.join(output, relative), { recursive: true });
}

const esbuild = process.platform === "win32"
  ? path.join(root, "node_modules", "@esbuild", "win32-x64", "esbuild.exe")
  : path.join(root, "node_modules", ".bin", "esbuild");
// Invoke the platform binary directly so Windows package validation does not
// depend on cmd.exe shim behavior.
await execFileAsync(esbuild, [
  path.join(root, "mcp/server.mjs"),
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--legal-comments=none",
  `--outfile=${path.join(output, "mcp/server.mjs")}`,
], { cwd: root });

// The installed copy is self-contained; no checkout or device path is encoded.
const manifest = JSON.parse(await readFile(path.join(output, ".codex-plugin/plugin.json"), "utf8"));
manifest.description = `${manifest.description} (bundled MCP runtime)`;
await writeFile(path.join(output, ".codex-plugin/plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Packaged Codex plugin at ${path.relative(root, output)}`);
