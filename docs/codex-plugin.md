# Codex plugin development and installation

The official plugin is packaged separately from the existing CDP injector. The
plugin supplies two Skills and a bundled stdio MCP server; the injector remains
an optional compatibility UI and is not used by the MCP tools.

## Prerequisites

- Node.js 22.5 or newer.
- The Taskboard companion running on loopback (default
  `http://127.0.0.1:47823`).
- A local project mapping created with `taskctl project map` when the project is
  not the built-in `local` project.

The MCP process never opens SQLite or D1. It asks the MCP client for its
standard `roots/list`, resolves a returned local `file:` root through the
companion's project mappings, and uses the same HTTP API as the Taskboard UI.
Cloud credentials remain in the companion configuration and are never returned
by an MCP tool.

## Build and validate

```powershell
npm ci
npm run plugin:validate
python "$HOME/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py" plugins/dashi-taskboard
```

`plugin:validate` rebuilds `plugins/dashi-taskboard/`. The packaged MCP entry is
a self-contained JavaScript bundle, so an installed cache does not depend on the
repository's `node_modules` directory or an absolute checkout path. The source
and packaged entry intentionally differ because the latter is bundled. Its MCP
`cwd` is `./`, which Codex resolves against the installed plugin root.

## Local marketplace install

Run these commands from the repository root:

```powershell
codex plugin marketplace add .
codex plugin list --available --marketplace dashi-taskboard-local
codex plugin add dashi-taskboard@dashi-taskboard-local
codex plugin list
```

The repo marketplace is `.agents/plugins/marketplace.json`; it points at the
packaged plugin under `plugins/dashi-taskboard`. Restart the ChatGPT/Codex
desktop app after changing or installing a local plugin. In the desktop app,
open the Plugins directory, select **Dashi Taskboard Local**, and enable **Dashi
Taskboard**.

## Runtime configuration

The bundled server accepts only a loopback companion URL. Override the default
only when the companion uses another loopback port:

```powershell
$env:CODEX_TASKBOARD_URL = "http://127.0.0.1:47823"
```

Use the Taskboard CLI for cloud login and per-device mapping. Do not put the
shared Basic key in the plugin manifest, MCP configuration, or a Skill:

```powershell
taskctl cloud login --url https://YOUR-WORKER.example.workers.dev --actor-name Alice
taskctl project map PROJECT_ID --workspace-path C:\path\to\local\checkout
```

Each collaborator maps a different local path to the same cloud project id.
`taskboard_context_current_project`, `brief`, and `search` then resolve the
shared project without putting either local path in model-visible tool schemas
or results. Clients that do not advertise MCP roots receive `ROOTS_UNSUPPORTED`;
call `brief`, `search`, or `publish` with the known `projectId` in that case.

## Troubleshooting

- `COMPANION_UNAVAILABLE`: start the companion and verify `/health` on the
  configured loopback port.
- `PROJECT_NOT_FOUND`: map the current checkout to the cloud project with
  `taskctl project map`.
- `ROOTS_UNSUPPORTED` or `ROOTS_EMPTY`: the MCP client did not advertise a
  usable local root; pass the cloud project id explicitly. Do not pass a path.
- `UNAUTHORIZED`: repeat `taskctl cloud login`; the MCP server does not accept
  or store Basic credentials itself.
- `REMOTE_UNAVAILABLE`: the cloud Worker could not be reached. The companion
  deliberately does not fall back to local SQLite or retry a write elsewhere.
- Updated plugin files are not visible: run `npm run plugin:validate`, reinstall
  the local plugin, and restart the desktop app.
