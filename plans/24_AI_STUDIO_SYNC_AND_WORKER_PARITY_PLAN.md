# Plan 24 — AI Studio Sync, Zero-Trust Secret Parity & Dual-Worker Release Alignment

## Execution Metadata
- **Plan ID:** `plan-20261128034600-sync`
- **Artifact Path:** `plans/24_AI_STUDIO_SYNC_AND_WORKER_PARITY_PLAN.md`
- **Recommended Workflow:** `#exec`
- **Recommended Execution Model:** `FLASH` (AI Studio: Gemini Flash, **Medium** thinking; or Pro **Low/Medium** for multi-file V2 patch export)
- **Flash-Only Viability:** `YES` (All edits are localized and `< 500` lines per file; Steps 1–3 are already verified in the AI Studio workspace)
- **Complexity Assessment:** Reconciles the already-verified AI Studio workspace (`v1.0.1` + Plan 22 modularity splits, `x-goog-api-key` hardening, and `worker-smoke.mjs` Probes 1/6/12/13/14 fixes) onto GitHub `main` (`v1.0.1` @ `9197724`) as **`v1.0.2`**, hardens `.github/workflows/release-and-deploy.yml` against silent `workflow_dispatch` deploy skips, and enforces strict Zero-Trust secret separation so both live Cloudflare Workers deploy cleanly to `v1.0.2`.

---

## 1. Verified Current Baseline

1. **AI Studio Workspace (Verified Clean — Steps 1–3 Already Complete):**
   - All 6 lockstep targets (`packages/userscript-hud/package.json`, `packages/edge-worker/package.json`, `packages/edge-worker/src/index.ts`, `packages/local-cli/package.json`, root `gemini-bridge.user.js`, `packages/userscript-hud/dist/gemini-bridge.user.js`) plus `packages/edge-worker/dist/worker.mjs` and `packages/local-cli/dist/cli.mjs` are already built and synced at `1.0.1`.
   - `scripts/patches_and_tests/worker-smoke.mjs` Probe 14 (`L1120–1122`) is already patched to match `packages/userscript-hud/src/services/patchOidState.ts:140`.
   - Verification gate already passes locally: all 3 package `typecheck` runs exit `0`, `node scripts/patches_and_tests/run-regressions.mjs` passes `29/29`, and `node scripts/patches_and_tests/worker-smoke.mjs` passes all offline probes (`13/15` with `--match-local-version --check-account2`).
   - **Environment note:** The AI Studio container has no `.git` directory (`git` commands fail with `not a git repository`). Syncing from AI Studio to GitHub `main` must use a V2 JSON patch via HUD `⚡ Apply All` (or be committed/pushed from the operator's local git clone).
2. **GitHub `main` (`9197724`, already published at `v1.0.1`):**
   - Missing unpushed Plan 22 changes (split modules + parent importers, `x-goog-api-key` header hardening, ignore hygiene, doc update, updated tests, and `worker-smoke.mjs` Probes 1/6/12/13/14).
   - **Version constraint:** Because `gemini-bridge.user.js` `@version 1.0.1` is already published on `main`, shipping Plan 22 HUD/Worker changes **must** bump to **`1.0.2`** (Tampermonkey only auto-updates when `@version` strictly increases, and `/health` must distinguish `9197724` from the Plan 22 build).
3. **Live Cloudflare Workers (Stale at `v0.80.44`, Secrets Already Bound):**
   - `https://gemini-git-bridge.sikanda.workers.dev/health` -> `200`, `version: "0.80.44"`, `hasBridgeSecret: true`, `hasGithubToken: true`
   - `https://gemini-git-bridge-account2.sikanda.workers.dev/health` -> `200`, `version: "0.80.44"`, `hasBridgeSecret: true`, `hasGithubToken: true`
   - `.github/workflows/release-and-deploy.yml:141–146` silently exited `0` when `secrets.CLOUDFLARE_API_TOKEN` was missing in GitHub Actions Secrets.

---

## 2. Zero-Trust Secret Separation Contract

> [!CAUTION]
> **NEVER reuse `CLOUDFLARE_API_TOKEN` as `WORKER_SECRET`!**
> - `packages/userscript-hud/src/services/storage.ts:88–94` persists `worker_secret` in plaintext to `window.localStorage` (`gemini_bridge_*`) on `gemini.google.com` and `aistudio.google.com`, and sends it in every `/api/mix` and `/api/patch` HTTP header.
> - Reusing a Cloudflare API token (`Workers Scripts: Edit`) as `WORKER_SECRET` lets any browser/extension/`.env` leak deploy arbitrary code to all Workers in account `9b109aa9587252172ccb60f664f603f0` and exfiltrate `GITHUB_PAT`, `GEMINI_API_KEY`, and `GITHUB_WEBHOOK_SECRET`, while breaking Account 1 / Account 2 isolation (`wrangler.jsonc:15–16`).

Maintain **three separate secrets** with strict least privilege:
1. **`CLOUDFLARE_API_TOKEN`** (`Workers Scripts: Edit` scoped to account `9b109aa9587252172ccb60f664f603f0`):
   - Stored **exclusively** in GitHub Actions (`Settings -> Secrets and variables -> Actions -> CLOUDFLARE_API_TOKEN`) and optional local Wrangler CLI auth.
   - **Never** placed in browser HUD fields, `.env`, or Worker `WORKER_SECRET`.
2. **Worker 1 `WORKER_SECRET`** (`gemini-git-bridge`):
   - Independent high-entropy random string (32+ bytes), shared **only** between Worker 1 secret binding, HUD Account 1 `Worker Secret`, and local `.env` (if using local CLI against Account 1).
3. **Worker 2 `WORKER_SECRET`** (`gemini-git-bridge-account2`):
   - A **different** high-entropy random string (32+ bytes), shared **only** between Worker 2 secret binding and HUD Account 2 `Worker Secret`.
4. **Rotation & No-Op Rule:**
   - Both live Workers already report `hasBridgeSecret: true` and `hasGithubToken: true`. **Do not** overwrite `WORKER_SECRET` unless rotating credentials.
   - If `CLOUDFLARE_API_TOKEN` was ever previously used as `WORKER_SECRET` in the HUD or `.env`, **rotate the Cloudflare API token immediately** in Cloudflare Dashboard, then rotate both Workers' `WORKER_SECRET` bindings from `packages/edge-worker/` and update HUD Account 1 & Account 2 in lockstep.

---

## 3. Complete Reconciliation File Manifest (`AI Studio -> main`)

Do **not** delete tracked files on GitHub `main` (only delete `session-changes.diff` if it was accidentally committed on `main`).
To let GitHub Actions auto-bump `1.0.1 -> 1.0.2` and rebuild all 3 bundles cleanly, **exclude** `package.json` files, `packages/edge-worker/src/index.ts` version edits, `gemini-bridge.user.js`, and `packages/*/dist/*` from the sync commit/patch.

### A. New Files to Create on `main`
1. `packages/edge-worker/src/modules/mixerTarFilters.ts`
2. `packages/edge-worker/src/modules/syntaxScannerHelpers.ts`
3. `packages/userscript-hud/src/ui/hudDomSections.ts`
4. `plans/22_POST_REVIEW_REMEDIATION_AND_MODULARITY_PLAN.md` *(if absent on `main`)*
5. `plans/24_AI_STUDIO_SYNC_AND_WORKER_PARITY_PLAN.md`

### B. Existing Files to Update on `main` (Parent Importers, Hardening, Hygiene, Tests, CI)
6. `packages/edge-worker/src/modules/mixerTarScan.ts` *(imports & re-exports `./mixerTarFilters`)*
7. `packages/edge-worker/src/modules/syntaxScanner.ts` *(imports & re-exports `./syntaxScannerHelpers`)*
8. `packages/userscript-hud/src/ui/hudDomTree.ts` *(imports `./hudDomSections`)*
9. `packages/edge-worker/src/modules/webhookHandler.ts` *(`x-goog-api-key` header instead of `?key=`)*
10. `packages/local-cli/src/localRunner.ts` *(`x-goog-api-key` header instead of `?key=`)*
11. `.gitignore` *(ignore `repo-mix*.txt`, `session-changes.diff`, `public/assets/aistudio/`)*
12. `.repomixignore.cf` *(ignore `session-changes.diff`, `repo-mix*.txt`, `public/assets/aistudio/`)*
13. `Gemini-to-GitHub-Bridge.info` *(unified holistic `⚡ Apply All` wording)*
14. `scripts/patches_and_tests/worker-smoke.mjs` *(all Plan 22 + Probe 14 updates: Probe 1 `optionalLegacyBackupFiles` at `L133–138`, Probes 6/12/13 reading `mixerTarFilters.ts` & `hudDomSections.ts` at `L218`, `L662`, `L991`, `L1031–1032`, and Probe 14 `independentHudOids` at `L1120–1122`)*
15. `scripts/patches_and_tests/test-hud-trigger-drag.mjs`
16. `scripts/patches_and_tests/test-mix-extra-files.mjs`
17. `scripts/patches_and_tests/test-worker-security-hygiene.mjs`
18. `.github/workflows/release-and-deploy.yml` *(Step 4 loud-fail guard for `workflow_dispatch`)*

---

## 4. Execution Steps

### Step 1 — Fix `worker-smoke.mjs` Probe 14 (`[DONE — Verified in Workspace]`)
- **File:** `scripts/patches_and_tests/worker-smoke.mjs` (`L1120–1122`)
- **Status:** Already applied and verified (`Probe 14 PASS` against `patchOidState.ts:140`).

### Step 2 — Local Lockstep Sync & Bundle Rebuild (`[DONE — Verified in Workspace]`)
- **Status:** All 4 version targets, both `gemini-bridge.user.js` copies, `dist/worker.mjs`, and `dist/cli.mjs` are built and synced at `1.0.1` (`Probe 10 PASS`).

### Step 3 — Typecheck & Local Regression Gate (`[DONE — Verified in Workspace]`)
- **Status:** `edge-worker`, `userscript-hud`, and `local-cli` typechecks exit `0`; `run-regressions.mjs` passes `29/29`; `worker-smoke.mjs` offline Probes 1–4 & 6–14 pass (`13/15` with live parity flags).

### Step 4 — Harden CI Silent Deploy-Skip Guard (`[Score: 2/10 | Tier: FLASH_LITE]`)
- **File:** `.github/workflows/release-and-deploy.yml` (`L140–146`)
- **Change:** Keep the existing `if [ -n "$CLOUDFLARE_API_TOKEN" ]; then` guard (required by `test-release-workflow.mjs:92–94`), but make the `else` branch fail loudly on manual `workflow_dispatch` and emit a visible `::warning::` on automatic pushes (e.g., forks):
  ```yaml
        run: |
          if [ -n "$CLOUDFLARE_API_TOKEN" ]; then
            npx wrangler deploy
            npx wrangler deploy --env account2
          elif [ "${{ github.event_name }}" = "workflow_dispatch" ]; then
            echo "::error::CLOUDFLARE_API_TOKEN secret is not set; failing manual release deploy."
            exit 1
          else
            echo "::warning::CLOUDFLARE_API_TOKEN secret is not set; skipping Cloudflare Worker deployment."
          fi
  ```
- **Verification (single commands, never chained):**
  1. `node scripts/patches_and_tests/test-release-workflow.mjs`
  2. `node scripts/patches_and_tests/run-regressions.mjs` (`29/29 PASS`)
  3. `node scripts/patches_and_tests/worker-smoke.mjs` (offline Probes 1–4 & 6–14 `PASS`)
- **Exit Condition:** `test-release-workflow.mjs` (`42/42`) and `run-regressions.mjs` (`29/29`) pass with zero regressions.

### Step 5 — Generate Single Atomic V2 Sync Patch for GitHub `main` (`[Score: 4/10 | Tier: FLASH]`)
- Export **one** V2 JSON `GeminiPatchPayload` block containing the Section 3 manifest (source, test, ignore, doc, workflow, and plan files only — **zero** `package.json`, `gemini-bridge.user.js`, or `dist/*` entries, and **zero** placeholder comments).
- Ensure `scripts/patches_and_tests/worker-smoke.mjs` includes all 5 hunks (Probes 1, 6, 12, 13, 14) so CI and post-deploy smoke pass after the Plan 22 module splits land on `main`.
- **Exit Condition:** Valid V2 JSON block ready for HUD `⚡ Apply All` (or equivalent local git commit on `main`).

### Step 6 — Operator Release, Secret Check & Dual-Worker Parity Gate (`[Hard Stop — Operator Action]`)
1. **Configure GitHub Actions Secret (once):**
   - Set **Settings -> Secrets and variables -> Actions -> `CLOUDFLARE_API_TOKEN`** to a Cloudflare API token with **`Workers Scripts: Edit`** permission for account `9b109aa9587252172ccb60f664f603f0` (separate from `WORKER_SECRET`).
2. **Optional — Only if rotating a previously reused `WORKER_SECRET`:**
   - Rotate `CLOUDFLARE_API_TOKEN` in Cloudflare Dashboard first.
   - Run from **`packages/edge-worker/`** (never repo root, or pass `--config packages/edge-worker/wrangler.jsonc`):
     - `npx wrangler secret put WORKER_SECRET` *(new random secret #1)*
     - `npx wrangler secret put WORKER_SECRET --env account2` *(new random secret #2)*
   - Immediately update HUD Account 1 and Account 2 `Worker Secret` fields to match.
3. **Sync & Auto-Release to `v1.0.2`:**
   - Apply the Step 5 V2 patch to `main` via HUD `⚡ Apply All` (or commit & `git push origin main` from a local clone).
   - Confirm **Actions -> Release Userscript & Deploy Edge Worker** runs cleanly:
     - `check_bump` resolves `bump_arg=patch` (`1.0.1 -> 1.0.2`).
     - Rebuilds `gemini-bridge.user.js`, `dist/worker.mjs`, `dist/cli.mjs` and passes `29/29` regressions.
     - Commits `chore(release): auto-build gemini-bridge.user.js v1.0.2 [skip ci]` without triggering a second run.
     - Deploys **both** `gemini-git-bridge` and `gemini-git-bridge-account2`.
   - *(Recovery note: only use `workflow_dispatch` with `bump: none` if the `v1.0.2` bot commit already pushed and only the Cloudflare deploy step failed after fixing `CLOUDFLARE_API_TOKEN`.)*
4. **Verify Live Dual-Worker Parity (on local clone after `git pull origin main`):**
   ```powershell
   node scripts/patches_and_tests/worker-smoke.mjs --match-local-version --check-account2
   ```
   - Confirm **15/15 probes PASS**, including Probe 5 (`gemini-git-bridge`) and Probe 15 (`gemini-git-bridge-account2`) both serving `v1.0.2` with `hasBridgeSecret: true` and `hasGithubToken: true`.

---

## 5. Acceptance & Invariant Checklist
1. **Zero-Trust Secret Separation:** `CLOUDFLARE_API_TOKEN` exists only in GitHub Actions Secrets (never in HUD browser storage, `.env`, or Worker `WORKER_SECRET`); Account 1 and Account 2 use distinct `WORKER_SECRET` bindings.
2. **CI Silent-Skip Guard:** `.github/workflows/release-and-deploy.yml` fails loudly on `workflow_dispatch` if `CLOUDFLARE_API_TOKEN` is missing and passes `test-release-workflow.mjs` (`42/42`) + `run-regressions.mjs` (`29/29`).
3. **Complete Plan 22 + Probe 14 Parity on `main`:** All 18 Section 3 files (new split modules, parent importers, `x-goog-api-key` hardening, ignore hygiene, docs, tests, and full `worker-smoke.mjs` Probes 1/6/12/13/14 updates) are reconciled on `main` with `overLimitFilesCount === 0`.
4. **Lockstep Release `>= 1.0.2`:** All 6 version targets (`userscript-hud`, `edge-worker` `package.json` + `src/index.ts`, `local-cli`, root + dist `gemini-bridge.user.js`) report identical version `>= 1.0.2` so Tampermonkey auto-updates `1.0.1` clients.
5. **Dual-Worker Live Parity:** `node scripts/patches_and_tests/worker-smoke.mjs --match-local-version --check-account2` passes `15/15` with both Workers serving the exact same `>= 1.0.2` version and `hasBridgeSecret: true` + `hasGithubToken: true`.
