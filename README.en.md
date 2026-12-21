# DSH Project Workbench

**A project runtime inside your DeepSeek Harness workspace: you talk to a PM, an AI team delivers, and progress only counts when it is verified.**

A local bundle plugin for [DeepSeek Harness](https://github.com/deepseek-ai), package `@local/dsh-project-workbench`. It does not change the DSH session model; it adds a project layer on top of the workspace: facts, tasks, gates, acceptance and timeline.

<p align="left">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="DSH" src="https://img.shields.io/badge/DSH-%E2%89%A5%200.3.0--rc.1-6f42c1">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2020-339933?logo=node.js&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-DSH%20Desktop%20%7C%20Web-orange">
  <img alt="Status" src="https://img.shields.io/badge/status-MVP%20complete-brightgreen">
</p>

**English** · [中文](README.md) · [Documentation map](docs/README.md) · [Current ADR index](docs/adr/README.md) · [Plugin guide](docs/dsh-plugin-guide.zh.md)

> Design authority (2026-12-21): **the post-Bot design documents (from ADR-0009 on) are authoritative**. Pre-Bot v1 designs and old ADRs are archived under [docs/archive/](docs/archive/) and are no longer current.

---

## What is this

Most AI sessions do not fail because the model cannot write. They fail because nobody can tell where the work stands: requirements live in chat, tasks have no boundary, approvals are unclear, evidence gets lost, and one restart resets everything.

This plugin turns a workspace into a project runtime:

- 🗄️ **One SQLite database is the single source of truth** — documents, tasks, sessions, decisions, evidence and the timeline live in `project.db`, by default under `$DSH_HOME/storages/project-workbench/<workspaceKey>/` (outside the workspace, unreachable from the agent sandbox). Markdown under `docs/` is an **export snapshot** (generated header, write-only, never read back).
- 🧑‍💼 **You only talk to the PM** — the PM session (preset `project-office`) understands the request, slices the work, creates tasks, and spawns task sessions named `role-slice-action` (for example `product-refund-PRD`). Roles: product, UX, architecture, dev, test, release, retrospective.
- 📊 **A tree-shaped cockpit** — stage badge and pending-decision count in the header, slices as a tree on the left, tabs on the right (overview, sessions, documents, decisions, timeline). Live updates over SSE: revision push, no polling.
- 🚦 **Only a human can approve** — gates and irreversible decisions can only be settled by a human, from the panel or over HTTP. Agents have **no approval tool at all**, and irreversible actions need a second confirmation.
- ✅ **Progress only counts as verified** — a task marked done is not finished. A slice enters review, an **independent acceptance session** signs it, and only then it becomes verified. Status means verified x/y.
- 🪶 **A 2k context budget per session** — layered loading (L0 400 / L1 300 / L2 900, hard cap 2000). Overflow degrades and asks for targeted queries instead of dumping everything.

## Why it exists: five trade-offs

| Common approach | What this plugin does | Why |
|---|---|---|
| Markdown documents are the truth | The database is the truth; md is an export | Exports can be rebuilt; facts cannot stay ambiguous |
| The agent declares itself done | An independent acceptance session signs | Self-report is not verification; green tests are not correct behavior |
| The agent can approve gates | Only a human can approve | Commitments, cost and permissions are not agent decisions |
| More context is better | A 2k layered budget per session | A stuffed context is where control is lost |
| Progress stays in chat | Events, timeline and a weekly report | A session ending is not memory |

## How it works

```text
you ──▶ PM session (project-office)
        │  understand the request · slice the work · create tasks · collect open decisions
        ▼
   task sessions (project-task) ── product-refund-PRD / dev-refund-API / test-refund-e2e ...
        │  read and write only the facts inside their slice scope
        ▼
   $DSH_HOME/storages/project-workbench/<key>/project.db  ◀── single source of truth
        │
        ├─▶ cockpit panel (tree + tabs, SSE live updates)
        ├─▶ decision cards and gates ──▶ human approval only (second confirm if irreversible)
        ├─▶ independent acceptance session ──▶ slice_verify ──▶ verified
        └─▶ docs/ export snapshot (write-only, generated header)
```

Three boundaries worth stating up front:

1. **The PM does not write business documents; the acceptance session does not write code** — role boundaries live in the presets and role cards, and tools refuse out-of-role calls.
2. **A slice is the only unit of parallelism** — task sessions take a lease per slice and channel; edits outside the declared scope are rejected at close-out.
3. **Exports are not backups** — `docs/` exists for reading and diff review; authoritative data always stays in the database.

## Quick start

**Requirements**: DSH Desktop `>= 0.3.0-rc.1`, Node.js `>= 20` (the Host ships its own Node).

### Option A — install into DSH Desktop

1. Open **DeepSeek Harness → Settings → Plugins**.
2. Choose add local plugin / install local bundle and point at `workbench/` in this repository.
3. **Quit DSH completely (including the tray icon)** and reopen. Host code and the preload list are assembled at startup.
4. Open the right sidebar item **Project Workbench** in the target workspace and click **Initialize project**.
5. Click **Open PM session** and start asking.

> `desktop` is an Electron reserved profile, so `dsh plugin --profile desktop` from an external CLI is rejected; install from inside the app.
>
> Read-only self check (does not touch `~/.dsh`): `node workbench/scripts/dev-install.mjs check --home "%USERPROFILE%\.dsh" --profile desktop`

### Option B — isolated instance (recommended for a first try)

No changes to your real profile; the instance uses its own `DSH_HOME`:

```bash
node workbench/scripts/dev-instance.mjs start      # DSH_HOME=<workspace>/.devhome, port 52999
node workbench/scripts/dev-instance.mjs status --json
node workbench/scripts/dev-instance.mjs restart    # required after host/client code changes
node workbench/scripts/dev-instance.mjs stop
```

An isolated instance has no model routing by default. To exercise real PM and task sessions, add the model overlay on start (`--patch workbench/tests/e2e/devhome-model.patch.yml`). Keys come from credentials refs and are never hard coded.

### Uninstall

Remove the bundle in the plugin manager, quit and restart. The authoritative store is by default `$DSH_HOME/storages/project-workbench/<workspaceKey>/project.db` (only `PROJECT_WORKBENCH_STORE=local` keeps it under `.project/`); `.project/exports` and `docs/` in the workspace are rebuildable export projections. Back up `project.db` before deleting anything.

## Ten-minute demo

1. **Panel** — right sidebar Project Workbench: the header shows project name, stage badge and pending decisions; the left tree is `S1 Product → slices`; tabs on the right: overview, sessions, documents, decisions, timeline.
2. **Ask** — click Open PM session and say: "payments need refunds, PRD first". The PM slices the work (`refund`), creates tasks and spawns the `product-refund-PRD` task session.
3. **Watch it work** — a row appears under sessions (role, slice, model, status, liveness); PRD v1 appears under documents, rendered from the database, with version switching.
4. **Decision and gate** — when the PM submits the G1 gate, a card appears (question, options, recommendation, consequence of not reworking, and an **irreversible** marker). Click approve, confirm once more, and the timeline records `gate/approve`, `doc/export`, `stage/change`: the badge moves S1 to S2 and `docs/product/prd-refund.md` is generated.
5. **Acceptance** — the slice enters review; an independent acceptance session reads evidence, runs checks, and signs or rejects. Progress increments only after the sign.
6. **Live updates** — send another request to the PM and the tree counts refresh by themselves (SSE revision push, not polling).

## Repository layout

| Path | Contents |
|---|---|
| `workbench/` | **The plugin**: host runtime (61 modules), client bundle (`client.js`), `cordis.patch.yml`, 2 presets (PM and task), 10 role cards, 9 skill templates, zh/en locales, scripts and tests |
| `docs/` | [Documentation map](docs/README.md): current ADRs (`docs/adr/`), post-Bot implementation records (`docs/implementation/`), evidence, research, [archive](docs/archive/) |
| `research/` | Background research |
| `templates/` | Plugin skeletons: `host-bundle/` (host only) and `ui-decoration/` (with web UI) |
| `poc/` | Small DSH capability probes |
| `3d-tree/` | Standalone read-only 3D project tree (reads `.project/project.db`, zero dependencies, bundled three.js) |

## Testing

Unit tests create real project databases, and the authoritative store lives in `$DSH_HOME/storages/` (the real `~/.dsh` is EPERM for the agent sandbox, which is itself the proof that single-writer holds). So point `DSH_HOME` into the workspace, and use a **Windows path**:

```bash
export DSH_HOME="C:/Users/you/repo/.artifacts/dshhome"   # good
export DSH_HOME="$(pwd)/.dshhome"                        # bad: MSYS /c/... becomes C:\c\... and hits EPERM
```

| Suite | Command | Last result |
|---|---|---|
| Unit (offline full) | `node --test --test-concurrency=4 workbench/tests/unit/*.test.mjs` | 64 files, 582/582 · 2026-12-21 |
| Doc count drift | `node workbench/scripts/check-doc-counts.mjs` | PASS |
| Real project flow | `node workbench/tests/probes/gate2-real-project.mjs` | 26/26 |
| 14-step replay | `node workbench/tests/e2e/replay-14-steps.mjs --strict` | 17/17 |
| Negative and security | `node workbench/tests/e2e/negative.test.mjs` | 10/10 |
| UI contract | `node workbench/tests/e2e/ui-client.test.mjs` | 26/26 · 2026-12-21 |
| Instance scripts | `node workbench/tests/e2e/dev-instance.test.mjs` | 10/10 · 2026-12-21 |
| Checker probes | `node workbench/tests/probes/gate-real-checkers.mjs` | 3/3 |
| Real instance HTTP and SSE | `node workbench/tests/e2e/instance-http.mjs` | 10/10, 2026-11-19 |
| Real model end to end | `node workbench/tests/e2e/live-e2e.mjs` | 4/4, 2026-11-19 |
| 3D tree view | `cd 3d-tree && npm test` | 91/91 |

> Dates are the last verified run, not today. Old records are in the archived [delivery audit](docs/archive/pre-bot-v1/delivery-audit-2026-11-21.zh.md); the 2026-12-21 offline Bot-delivery evidence is in the [evidence index](docs/evidence/bot-delivery-audit-followup-20261221/README.md) (`instance-http.mjs --strict` and other live-host items were not run this round and do not count as passed). Two suites can only run inside the DSH process (they import `profile-boot` from `app.asar`), and two need a running `dsh web` instance.

## Compatibility and known limits

- **DSH version**: `>= 0.3.0-rc.1`. Trust the API of the installed runtime, not the repository source.
- **Profile**: `desktop` is an Electron reserved profile; external CLI installs are rejected, use the in-app plugin manager.
- **Sandbox**: `~/.dsh` is EPERM for sessions. That is the physical support for "the plugin is the only writer", and the reason to point DSH_HOME at the workspace.
- **UI slots**: additive only (append to list slots, never shadow single slots), so official capabilities are not silently removed.
- **Not published**: source plus a local bundle only; no npm package or market index yet.
- **Platforms**: mainly verified on Windows desktop; Linux and macOS are not systematically tested.
- **Process metrics**: governance cost (governance commit share, repeated close-outs, unverified backlog) is not on the panel yet.

## Docs

- 🗂 [Documentation map](docs/README.md) — the boundary between current design and archive (**post-Bot design, from ADR-0009 on, is authoritative**)
- 🧭 [Current ADR index](docs/adr/README.md) — ADR-0009–0018 with their statuses (Proposed / Accepted / pending review)
- 🚚 [Bot delivery progress](docs/implementation/bot-delivery-progress.zh.md) · [implementation and self-acceptance report](docs/implementation/bot-delivery-report.zh.md) · [evidence index](docs/evidence/bot-delivery-audit-followup-20261221/README.md)
- 🧩 [DSH plugin development and publishing guide](docs/dsh-plugin-guide.zh.md)
- 🗃 [Archive](docs/archive/) — pre-Bot v1 designs, old ADRs and handoffs (not current design authority)

## Use it as a DSH plugin template

1. Copy a skeleton from `templates/`, change the package name, patch row id, locale and icon.
2. Iterate in an isolated instance; run `dev-instance.mjs restart` after host or client changes.
3. Distribute through npm (`pnpm publish`), a tarball (`pnpm pack` and attach to a Release), or a Git install (`dsh plugin add github:you/repo`, which needs a self-contained `prepare` build).
4. Add the `dsh-plugin` topic; optionally host a static `index.json` market index (GitHub Pages works).

## Contributing

- **Issues**: describe the scene (workspace, DSH version, steps, expected versus actual); attach screenshots for UI issues.
- **PRs**: small and single-purpose; state how to restart when host code changes; add a failure-path case for new behavior.
- **Tests**: prefer cases that go through the real entry point. Bypass cases make a fixed defect look broken again.
- **Docs**: generate or check numbers (module counts, case counts) with a script instead of typing them by hand.

## License

[MIT](LICENSE) © 2026 li pf

---

<p align="center"><sub>Built for DeepSeek Harness. Facts live in the database; the Markdown is only a projection.</sub></p>
