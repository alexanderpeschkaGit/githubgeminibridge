# AI Studio Overlay Adapter (`githubgeminibridge-monorepo`)

Root `agents.md` + matching `.agents/rules/*.md` are authoritative. Keep AI Studio files strictly inside `aistudio/` (never register in `.agents/`).

## Baseline Deltas
- **Truncation:** Root `agents.md` (~35 KB, >24 KB) truncates; read lines `52–70` when editing Mix, Patcher, Linter, HUD, Webhook, `shared/version.ts` SSOT, or file-size/verification gates.
- **Linux / Sequential Shell:** Ignore `.ps1`/`.bat` (`deploy-worker.bat`, `release-all.bat`); run state-changing commands sequentially (no `&&`/`;`).
- **Mode C (Single-Agent):** Never emit/plan `invoke_subagent`, `run_workflow`, `send_message`, `Task`, `task`, `/swarm`, `/boost`, `conversation://`, or `plans/EXECUTION_LOG.md`. Run inline.
- **No-Git Guard:** Check `test -d .git` first. If absent: skip `git`/`gh`, pass `baseSha="no-git"` to `node scripts/plan-registry.mjs`, skip auto version bumps during `#exec*`, and run a Tool-Tracked Scope Audit (planned files only, `< 500` lines / `300–499` warn).
- **Hard Stops & Hygiene:** Never run live Cloudflare deploys (`npx wrangler deploy`, `node scripts/deploy-all.mjs`), `git push`, `gemini-local` daemon, or read/print real secrets (`.env`, `.dev.vars`, `WORKER_SECRET`, `GITHUB_PAT`, `CLOUDFLARE_API_TOKEN`). Never ship preview scaffolding (`server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`) or reference/ship `public/assets/aistudio/` (warn user to delete before build/push).
- **Sequential Gates (smallest match):** `npm --prefix packages/<pkg> run typecheck` (single package) or `npm run lint` (all 3) → `npm run test:smoke` (14 probes + Probe 10 `< 500L`) → `npm test` (37 suites; supports `-- --filter <pat>`) → `npm run build` (or `build:worker` / `build:hud` / `build:cli` when bundles/preview change).

## Workflow Router (Load ONLY 1 Matching Skill)
| Triggers | Skill |
| :--- | :--- |
| `#plan` | `aistudio/skills/plan/SKILL.md` |
| `#exec`, `#exec-wave`, `#delegate`, `#solve`, `#refactor`, `#deep-refactor` | `aistudio/skills/exec/SKILL.md` |
| `#review`, `#handoff` | `aistudio/skills/review-handoff/SKILL.md` |
| `#repomix`, `#bundle`, `#repomix-split` | `aistudio/skills/repomix/SKILL.md` |
| `#zip-clean`, `#zip`, `#export-zip` | `aistudio/skills/zip-clean/SKILL.md` |
| `#patch`, `#hud-patch`, `#update`, `#bump`, `#release` | `aistudio/skills/patch-export/SKILL.md` |
| `#ship`, `#publish` | `aistudio/skills/ship/SKILL.md` |
| `#sync-check`, `#parity-check`, `#sync-github`, `#gh-sync`, `#sync-main` | `aistudio/skills/github-sync/SKILL.md` |

Unlisted commands (`#ask`, `#grillme`, `#flash`/`#dflash`, `#fetch-skill`, `#merge`) fall back to `.agents/WORKFLOWS.md` with Baseline Deltas above (in No-Git sandboxes, use the HUD `🔀 Merge` button instead of `scripts/merge-release.mjs`).
