---
name: bump
description: Prepares a githubgeminibridge release or GitHub update via HUD V2 patch batches (lockstep version bump or CI auto-bump) and guides Target Branch Squash & Merge, CI bundle rebuild, single-Worker deploy, and Tampermonkey update.
---

# `#update` / `#bump` / `#release` — GitHub Update & Single-Source Release Workflow

Use this workflow whenever the user invokes `#update`, `#bump`, or `#release` (or `/update`, `/bump`, `/release`).

> **Single Source of Truth (`shared/version.ts`):** `BRIDGE_VERSION` in `shared/version.ts` is the sole release version file. Sub-package `package.json` manifests stay static (`"0.0.0"`) and are never bumped during releases.

## Choose the Right Update Path

### Path A — Default HUD / PR Update (Let CI Auto-Bump or Use Commit Tags)

Best for routine patches or one-click minor/major/no-bump releases from the HUD:

1. Emit V2 `GeminiPatchPayload` JSON block(s) (following `#patch` rules) containing **only** changed source/test/doc files — **exclude** `shared/version.ts`, `gemini-bridge.user.js`, and `packages/*/dist/*`.
2. When merging the Target Branch into `main` via the HUD **`🔀 Merge`** button, pick the desired bump in the inline selector next to Merge (`Auto`, `Minor`, `Major`, `Patch`, or `No Bump`), or pass `--bump minor|major|patch|none` to `scripts/merge-release.mjs`, or include `[minor]` / `[major]` / `[patch]` / `[no-bump]` (or `[bump:*]`) in the Squash & Merge commit title.
3. On push to `main`, `.github/workflows/release-and-deploy.yml` reads commit tags (`[no-bump]` highest precedence, then `[major]`/`[minor]`/`[patch]`, else default `patch` on code changes), bumps `shared/version.ts`, rebuilds all 3 bundles, runs regressions, commits `[skip ci]`, and deploys `gemini-git-bridge`.

### Path B — Explicit Pinned Version (`x.y.z`) or Local Pre-Bump

Best when pinning a specific version directly in `shared/version.ts`:

1. Run the single-source bump script in the workspace:
   ```bash
   node scripts/bump-version.mjs patch
   ```
   _(Or `minor`, `major`, or `x.y.z` — or via `npm --prefix packages/userscript-hud run release:minor`.)_
   This updates **only** `shared/version.ts` (zero `package.json` or `index.ts` mutations).
2. Emit V2 patch batch(es) including `shared/version.ts` plus all source/test/doc edits — still **excluding** `gemini-bridge.user.js`, `packages/*/dist/*`, gitignored `plans/*.md` logs, and host-preview scaffolding (`server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, `public/assets/aistudio/`).
   - **Multi-Batch Target-Branch Note:** When updating `shared/version.ts` in a later batch on a target branch, ALWAYS verify `shared/version.ts` against the live target branch HEAD (e.g. avoiding `3.1.16` vs `3.1.15` anchor drift) rather than relying on an older `main` snapshot.
3. Because `shared/version.ts` is already edited in the merged commit, CI resolves `bump_arg=none` (zero double-bump), rebuilds all 3 bundles, runs regressions, commits `[skip ci]`, and deploys `gemini-git-bridge`.

## Post-Merge Verification Checklist (Always Include in Reply)

1. **GitHub Actions:** Confirm **Release Userscript & Deploy Edge Worker** succeeded on `main` (or watch the HUD Self-Deploy Monitor).
2. **Live Worker Health:** Open `https://gemini-git-bridge.sikanda.workers.dev/health` and verify `"version"` matches `shared/version.ts`.
3. **Tampermonkey HUD Update:** Click `⟳` → **`⬆ Update`** in the HUD (or update via Tampermonkey) and reload the tab.
4. **Reset Target Branch:** Verify the HUD `Target Branch` field cleared and bump selector reset to `Auto`.

> **Local Git Clone Alternative:** When running locally with Git + Wrangler credentials (outside chat/HUD), use `release-all.bat` (`node scripts/deploy-all.mjs`) — always respecting the Hard Stop before `npx wrangler deploy` and `git push`.
