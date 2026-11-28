---
name: bump
description: Bumps the userscript and edge-worker lockstep version, rebuilds gemini-bridge.user.js in AI Studio, and emits a HUD-compatible V2 JSON patch to trigger the release update on GitHub.
---

# `#bump` / `#release` — Lockstep Version Bump & Release Patch Generator

Use this workflow whenever the user types `#bump` (or `/bump`, `#release`, `/release`).

## Execution Rules

1. **Run the Userscript Lockstep Build & Version Bump (in AI Studio Workspace):**
   - Execute:
     ```bash
     node packages/userscript-hud/scripts/build-userscript.mjs --bump=patch
     ```
     *(Or `--bump=minor` / `--bump=major` if requested by the user).*
   - Also rebuild the Edge Worker bundle:
     ```bash
     node packages/edge-worker/scripts/build-worker.mjs
     ```
   - This updates in lockstep:
     - `packages/userscript-hud/package.json`
     - `packages/edge-worker/package.json`
     - `packages/edge-worker/src/index.ts`
     - `packages/local-cli/package.json`
     - `/gemini-bridge.user.js` (ready for direct local Copy & Paste into Tampermonkey if desired)

2. **Emit a HUD-Compatible V2 JSON Patch Block in Chat:**
   - Emit **exactly ONE** ````json` V2 `GeminiPatchPayload` code block in the chat response containing the version bump changes for:
     - `packages/userscript-hud/package.json`
     - `packages/edge-worker/package.json`
     - `packages/edge-worker/src/index.ts`
     - `packages/local-cli/package.json`
     *(Plus any source `.ts` files modified in the current task if not yet patched).*
   - Once the user clicks **`⚡ Apply All`** in the HUD on this patch, GitHub receives the commit, `.github/workflows/release-and-deploy.yml` automatically builds and commits the new `gemini-bridge.user.js` bundle + deploys the Cloudflare Workers, and the HUD `⬆` button immediately installs the new Tampermonkey version.
