# Release Workflow & Post-Deploy Verification Runbook

Step-by-step operator guide for verifying the GitHub Actions release pipeline (`.github/workflows/release-and-deploy.yml`) end-to-end via manual `workflow_dispatch` (`bump: patch`), dual Cloudflare Worker deployment, and post-deploy option checks.

---

## Stage 1 — Local Pre-Flight (Offline, Non-Destructive)

Run these commands individually from the repository root before pushing or triggering GitHub Actions:

1. **Run the workflow contract suite directly (fast sanity check):**
   ```powershell
   node scripts/patches_and_tests/test-release-workflow.mjs
   ```
2. **Build all three bundles cleanly without bumping the version:**
   ```powershell
   node packages/userscript-hud/scripts/build-userscript.mjs
   ```
   ```powershell
   node packages/edge-worker/scripts/build-worker.mjs
   ```
   ```powershell
   node packages/local-cli/scripts/build-cli.mjs
   ```
3. **Run the full consolidated local regression gate (now includes `release-workflow`):**
   ```powershell
   node scripts/patches_and_tests/run-regressions.mjs
   ```
4. **Optional extra typechecks (CI only runs `tsc` for HUD; run Worker & CLI locally too):**
   ```powershell
   npm --prefix packages/edge-worker run typecheck
   ```
   ```powershell
   npm --prefix packages/local-cli run typecheck
   ```

> Push your latest commits to `main` only after Stage 1 is 100% green.

---

## Stage 2 — Live GitHub Actions Execution (`workflow_dispatch`, `bump: patch`)

### Prerequisites (Check Once in GitHub Settings)

- **Settings -> Actions -> General -> Workflow permissions**: set to **Read and write permissions** (required for `contents: write` bot push).
- **Settings -> Secrets and variables -> Actions**: confirm **`CLOUDFLARE_API_TOKEN`** exists and has **Workers Scripts: Edit** permission for Cloudflare account `9b109aa9587252172ccb60f664f603f0`.

### Trigger & Watch Checklist

1. Open **Actions -> Release Userscript & Deploy Edge Worker -> Run workflow**.
2. Confirm **Use workflow from** is set to **`main`** (never run this workflow from a feature branch — the bot pushes to `origin HEAD:main`).
3. Set **Version bump type (`bump`)** to **`patch`** and click **Run workflow**.
4. Verify each step in the live job log:
   - [ ] **Determine if version was already bumped in this commit**: resolves `bump_arg=patch`.
   - [ ] **Build Userscript HUD & Sync Lockstep Version**: increments `v0.80.X -> v0.80.(X+1)` across `userscript-hud`, `edge-worker` (`package.json` + `src/index.ts`), `local-cli`, and both `gemini-bridge.user.js` copies.
   - [ ] **Build Edge Worker & Local CLI**: succeeds cleanly.
   - [ ] **Run Regression Suite**: all suites pass (`PASS: 29/29`), including `release-workflow`.
   - [ ] **Commit & Push Updated Userscript Bundle to GitHub**: creates one commit `chore(release): auto-build gemini-bridge.user.js vX.Y.Z [skip ci]` on `main`.
   - [ ] **Deploy Cloudflare Edge Worker (Account 1 & Account 2)**: runs both `npx wrangler deploy` and `npx wrangler deploy --env account2` (confirm it does **not** log `CLOUDFLARE_API_TOKEN secret is not set; skipping`).
5. **Loop-Prevention Verification**: refresh the **Actions** tab and confirm the bot's `[skip ci]` commit did **not** trigger a second workflow run.

---

## Stage 3 — Post-Deploy Machine Verification & Browser Option Spot-Check

1. **Pull the bot release commit locally:**
   ```powershell
   git pull origin main
   ```
2. **Run the dual-worker live smoke & version-parity check:**
   ```powershell
   node scripts/patches_and_tests/worker-smoke.mjs --match-local-version --check-account2
   ```
   _(If Account 2 uses a custom Workers subdomain, pass `--account2-url https://<your-account2-worker>.workers.dev` or set `TEST_ACCOUNT2_URL`.)_
   - [ ] **Probe 5 (Worker 1 `/health`)**: `PASS`, `status: 200`, `hasBridgeSecret: true`, `hasGithubToken: true`, `versionMatches: true`.
   - [ ] **Probe 15 (Account 2 `/health`)**: `PASS`, `status: 200`, `hasBridgeSecret: true`, `hasGithubToken: true`, `versionMatches: true`.
   - [ ] All 15/15 smoke probes report `PASS`.
3. **Browser HUD Update & Newly Installed Options Spot-Check** (in `https://gemini.google.com/` or `https://aistudio.google.com/`):
   - [ ] Click the HUD's manual **Check for Updates** button -> confirm it detects the newly published `@version` from `raw.githubusercontent.com` and displays the clickable update banner.
   - [ ] Click the update link to install the updated `gemini-bridge.user.js` in Tampermonkey, reload the tab, and confirm the HUD shows the new version.
   - [ ] Toggle **Only Last Commits** (`🕒 Only Last Commits`), keep **Commit Diff** (`📄 Commit Diff`) ON, toggle **Related Files** (`🔗 Related Files`) as desired, and run **Load Repo Mix** -> verify the status line shows `(only last N commits: X changed files[, +R related][, diff: D files])` and injects `.txt` parts cleanly.
   - [ ] Test **Explicit Additional Files (`includeFiles`)** with one known file path -> verify it appears in the injected mix.
   - [ ] Switch **Account 1 <-> Account 2** -> verify isolated profile settings load and live `/health` / Mix works against the selected Worker.

---

## Failure & Recovery Playbook

| Failure Point                                                   | Likely Cause                                                                        | Safe Recovery Action                                                                                                                                                        |
| :-------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stage 1 (`test-release-workflow.mjs` fails)**                 | Invalid YAML `if: secrets.*`, missing `git add` artifact, or broken lockstep sync   | Fix locally and re-run Stage 1 before pushing.                                                                                                                              |
| **Bot Commit step fails (`403` / branch protection)**           | Actions lacks `Read and write` permission or `main` blocks `github-actions[bot]`    | Enable `Read and write permissions` (or bot bypass), then re-run `workflow_dispatch` with **`bump: patch`** (nothing was pushed yet).                                       |
| **Cloudflare Deploy fails or logs `skipping` AFTER bot commit** | `CLOUDFLARE_API_TOKEN` missing, expired, or lacking Workers Scripts Edit permission | **Do NOT use `bump: patch`** (that would double-bump). Fix `CLOUDFLARE_API_TOKEN` and re-run `workflow_dispatch` with **`bump: none`** to deploy the already-bumped commit. |
| **Probe 5 passes but Probe 15 (Account 2) fails**               | Account 2 Worker stale or missing its own `GITHUB_PAT` / `WORKER_SECRET`            | Inspect `--env account2` CI logs and run `npx wrangler secret put GITHUB_PAT --env account2` / `WORKER_SECRET --env account2` if bindings report `false`.                   |
