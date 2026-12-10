# Handoff State — Only Additional Files

## Current Status

- **Baseline Commit:** `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048` (`v1.0.4`, branch `main`)
- **Last Completed Batch:** None
- **Next Batch:** Batch 01 (`plans/only-additional-files/Batch_01_SharedContractAndEdgeWorker.md`)
- **Last Passing Gate:** Baseline `v1.0.4` (`worker-baseline.json` 15/15 PASS)
- **Next-Chat Model Setting:** `Orchestrator (Neon)` · **Thinking: High**

## Locked Decisions

- `onlyIncludeFiles: true` is a strict exact-path allowlist (`onlyPaths = includeFileSet`, `includeFiles = includeFileSet`) suppressing `includePaths`, `onlyLastCommits`, `includeRecentCommits`, `includeDiffs`, `includeRelatedFiles`, and `.repomixignore*` rules.
- Empty/invalid `includeFiles` with `onlyIncludeFiles: true` fails fast with `status: 'ERROR'` and 0 GitHub fetches.
- All hard guards remain active (512 KB limit, 24 MB stream cap, `\0` binary check, `gemini-bridge.user.js` skip, 40-char `headOid`, `missingIncludeFiles`/`skippedFiles`).
- HUD checkbox shows live only when `normalizeIncludeFileList(input).length > 0`; checking dims competing controls without erasing saved values and relabels `mixBtn` to `🎯 Load Only Additional Files (N)`.
- Hold version at `1.0.4` (no bump); keep all `.ts` files strictly `< 500` lines and zero raw `innerHTML`.

## New/Modified Helper Signatures

- None yet.

## Watchpoints

1. **Live `mixer.ts` is 486 lines** (only 14 lines under `< 500` gate): Batch 01 MUST extract `resolveMixRequestOptions`, `describeTarballNotFound`, and `describeTarballAuthFailure` into `mixRequestOptions.ts` (or a dedicated helper) so `mixer.ts` drops to `~420` lines.
2. **`.repomixignore*` leak in `mixerTarFilters.ts`:** Lines 160–166 exempt `.repomixignore*` from `onlyPaths`; guard inactive ignore files in `mixerTarScan.ts` without breaking `shouldSkipTarEntry`'s 5/6-arg signature.
3. **Existing HUD test constraints:** Preserve exact strings in `hudConfigBindings.ts` (`const saved = saveHudConfig({ includeFiles: normalized })`) checked by `test-mix-extra-files.mjs`, and guard `if (dom.onlyIncludeFilesCheck)` so `test-only-last-commits-diff.mjs`'s partial `stubDom` does not throw.
