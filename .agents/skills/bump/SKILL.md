---
name: bump
description: Prepares a githubgeminibridge release or GitHub update via HUD V2 patch batches (lockstep version bump or CI auto-bump) and guides Target Branch Squash & Merge, CI bundle rebuild, single-Worker deploy, and Tampermonkey update.
---

# `#update` / `#bump` / `#release` — GitHub Update & Lockstep Release Workflow

Use this workflow whenever the user invokes `#update`, `#bump`, or `#release` (or `/update`, `/bump`, `/release`).

## Choose the Right Update Path

### Path A — Small 1-Batch Patch Update (Let CI Auto-Bump)
Best when pushing a small source/test fix directly to `main` (or a single-commit PR) and you only need a standard `+0.0.1` patch bump:
1. Emit **one** V2 `GeminiPatchPayload` JSON block (following `#patch` rules) containing **only** the changed source/test/doc files.
2. **Exclude** `packages/*/package.json`, `packages/edge-worker/src/index.ts`, `gemini-bridge.user.js`, and `packages/*/dist/*`.
3. When committed/merged to `main`, `.github/workflows/release-and-deploy.yml` detects code changes without a version bump (`bump_arg=patch`), auto-bumps lockstep versions, rebuilds all 3 bundles, runs `28/28` regressions, commits `[skip ci]`, and deploys the single Cloudflare Worker (`gemini-git-bridge`).

### Path B — Explicit Lockstep Release (`--bump=minor|major`, `--version=x.y.z`, or Multi-Batch Wave)
Best when setting a specific version (e.g. `3.1.0`) or shipping a multi-batch wave:
1. Run the lockstep version bump in the workspace:
   ```bash
   node packages/userscript-hud/scripts/build-userscript.mjs --bump=patch
   ```
   *(Or `--bump=minor`, `--bump=major`, or `--version=x.y.z` as requested.)*
   This updates all 4 version targets in lockstep:
   - `packages/userscript-hud/package.json`
   - `packages/edge-worker/package.json`
   - `packages/edge-worker/src/index.ts`
   - `packages/local-cli/package.json`
2. Emit V2 patch batch(es) (using `#patch` rules) including those 4 version files plus all source/test/doc edits — still **excluding** `gemini-bridge.user.js`, `packages/*/dist/*`, gitignored `plans/*.md` logs, and host-preview scaffolding (`server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, `public/assets/aistudio/`).
3. Instruct the user to apply batches via the HUD onto a **`Target Branch`** (e.g. `release-3.1.0`), then **Squash & Merge** the PR into `main` (or automate PR creation, Squash & Merge, CI watch, and live `/health` check via `#merge` / `node scripts/merge-release.mjs <branch>`).
4. Because `packages/userscript-hud/package.json` is already updated in the squashed commit, CI resolves `bump_arg=none` (no double-bump), rebuilds all 3 byte-identical bundles, runs `28/28` regressions, commits `[skip ci]`, and deploys the Cloudflare Worker (`gemini-git-bridge`).

## Post-Merge Verification Checklist (Always Include in Reply)
1. **GitHub Actions:** Confirm **Release Userscript & Deploy Edge Worker** succeeded on `main`.
2. **Live Worker Health:** Open `https://gemini-git-bridge.sikanda.workers.dev/health` and verify `"version"` matches the new release.
3. **Tampermonkey HUD Update:** Click `⟳` → **`⬆ Update`** in the HUD (or update via Tampermonkey) and reload the tab.
4. **Reset Target Branch:** Clear the HUD `Target Branch` field once the PR branch is merged and deleted.

> **Local Git Clone Alternative:** When running locally with Git + Wrangler credentials (outside chat/HUD), use the canonical local pipeline `release-all.bat` (`node scripts/deploy-all.mjs`) — always respecting the Hard Stop before `npx wrangler deploy` and `git push`.
