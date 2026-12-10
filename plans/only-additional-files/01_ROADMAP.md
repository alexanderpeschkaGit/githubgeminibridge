# Roadmap: Only Additional Files (`onlyIncludeFiles`) Strict RepoMix Mode

- **Baseline Commit:** `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048` (`v1.0.4`, branch `main`)
- **Runner Skill:** `exec-batch` (`#exec-batch` / `/exec-batch` — Cold-Start Context Hydration, single-batch scope, sequential PowerShell gates, mandatory hard pause)
- **Living Handoff File:** `plans/only-additional-files/HANDOFF_STATE.md` (keep strictly `< 50` lines)
- **Goal:** Add a conditional `🎯 Only Additional Files (N)` checkbox directly beneath the HUD's **Additional Files** input that appears only when at least one valid exact path is present, non-destructively disables competing scope filters when checked, updates the primary mix button to `🎯 Load Only Additional Files (N)`, and instructs `/api/mix` to return strictly those exact files while preserving all safety guardrails.

---

## Architecture & Policy Decision Gate (Locked Invariants)

1. **Strict Precedence & Zero Extra Subrequests:** When `req.onlyIncludeFiles === true` and normalized `includeFiles.length > 0`, the Edge Worker suppresses `includePaths`, `onlyLastCommits`, `includeRecentCommits`, `includeDiffs`, `includeRelatedFiles`, and `.repomixignore*` rules, passing `onlyPaths = includeFileSet` + `includeFiles = includeFileSet` to `scanTarGzipStream` (exactly 1 GitHub tarball subrequest; 0 commit/compare fetches).
2. **Fail-Fast Validation:** When `req.onlyIncludeFiles === true` and normalized `includeFiles.length === 0`, `/api/mix` returns `status: 'ERROR'` immediately with **0** GitHub fetches.
3. **Zero `.repomixignore*` Leakage:** Inactive `.repomixignore` / `.repomixignore.cf` entries must never bypass `onlyPaths` or leak into `fileTreeEntries`/`files` unless explicitly listed in `includeFiles`, while preserving `shouldSkipTarEntry`'s 5-arg and 6-arg signature.
4. **Hard Guardrails Unchanged:** The 512 KB per-file limit, 24 MB cumulative stream cap, binary (`\0`) rejection, `gemini-bridge.user.js` bundle skip, 40-char `headOid` extraction, `missingIncludeFiles` / `skippedFiles` reporting, and 0-surviving-file `ERROR` guard remain strictly enforced.
5. **Non-Destructive HUD UX & Trusted-Types Safety:** Checking `🎯 Only Additional Files (N)` dims/disables competing controls without erasing their saved values, persists `only_include_files` (auto-resetting to `false` whenever `includeFiles` becomes empty), builds all DOM nodes via `createHudElement` (zero raw `innerHTML`), and keeps every active `.ts` file strictly `< 500` lines (`P1` modularity gate).
6. **No Premature Version Bumps or Push:** Hold lockstep version at `1.0.4` across all intermediate batches (CI release workflow handles patch bump + dual-worker deploy on merge). Never run `git push` or `wrangler deploy`.

---

## Chat-Boundary & Model Schedule

| Stage           | Recommended Antigravity Setting                                                           | Chat Boundary | Pause / Action After Completion                                                                                   |
| :-------------- | :---------------------------------------------------------------------------------------- | :------------ | :---------------------------------------------------------------------------------------------------------------- |
| **Batch 01**    | `Orchestrator (Neon)` · **Thinking: High** _(escalate to `Carbon` after 2 gate failures)_ | Fresh Chat 1  | Check off Batch 01, rewrite `HANDOFF_STATE.md` (`< 50` lines), **STOP**.                                          |
| **Batch 02**    | `Orchestrator (Neon)` · **Thinking: Medium**                                              | Fresh Chat 2  | Check off Batch 02, rewrite `HANDOFF_STATE.md` (`< 50` lines), **STOP**.                                          |
| **Batch 03**    | `Orchestrator (Neon)` · **Thinking: Medium**                                              | Fresh Chat 3  | Check off Batch 03, rebuild bundles, run full 30-suite regressions + smoke, rewrite `HANDOFF_STATE.md`, **STOP**. |
| **Final Audit** | `Gemini 4 Carbon` · **Thinking: High** _(read-only diff audit)_                           | Fresh Chat 4  | Report findings only (no code edits); approve for commit/release.                                                 |

---

## Multi-Stage Batch Overview

| Stage           | Spec File                                  | Scope & Verified Targets                                                                                                                                                           | Sequential Gate Commands (PowerShell 5.1+, one by one)                                                                                                                                                                                                                                                                                                                             |
| :-------------- | :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 01**    | `Batch_01_SharedContractAndEdgeWorker.md`  | `shared/types.ts`, `packages/edge-worker/src/modules/mixRequestOptions.ts` _(new)_, `mixer.ts`, `mixerTarScan.ts`, `scripts/patches_and_tests/test-only-include-files.mjs` _(new)_ | `npm --prefix packages/edge-worker run typecheck`, `node packages/edge-worker/scripts/build-worker.mjs`, `node scripts/patches_and_tests/test-only-include-files.mjs`, `node scripts/patches_and_tests/test-mix-extra-files.mjs`                                                                                                                                                   |
| **Batch 02**    | `Batch_02_HudStateStorageAndWireClient.md` | `packages/userscript-hud/src/types.ts`, `storage.ts`, `workerClient.ts`, `batchFormula.ts`, `scripts/patches_and_tests/test-only-include-files.mjs`                                | `npm --prefix packages/userscript-hud run typecheck`, `node scripts/patches_and_tests/test-only-include-files.mjs`, `node scripts/patches_and_tests/test-mix-extra-files.mjs`                                                                                                                                                                                                      |
| **Batch 03**    | `Batch_03_HudUiControlsAndRegressions.md`  | `hudStylesAndDom.ts`, `hudDomSections.ts`, `hudDomTree.ts`, `hudConfigBindings.ts`, `hudMixAction.ts`, `test-only-include-files.mjs`, `run-regressions.mjs`, built bundles         | `npm --prefix packages/edge-worker run typecheck`, `npm --prefix packages/userscript-hud run typecheck`, `npm --prefix packages/local-cli run typecheck`, `node packages/userscript-hud/scripts/build-userscript.mjs`, `node packages/edge-worker/scripts/build-worker.mjs`, `node packages/local-cli/scripts/build-cli.mjs`, `node scripts/patches_and_tests/run-regressions.mjs` |
| **Final Audit** | `02_FINAL_REVIEW_PROMPT.md`                | Read-only review of `git diff 46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048`                                                                                                            | Read-only inspection only (`git diff --stat`, line-count audit, invariant checks)                                                                                                                                                                                                                                                                                                  |

---

## Mandatory Batch Exit & Handoff Rule

After completing **one** batch and verifying every sequential gate exits `0`:

1. Check off ONLY that batch in the Progress Tracker below.
2. Rewrite `plans/only-additional-files/HANDOFF_STATE.md` (strictly `< 50` lines) with final file line counts, exported helper signatures, watchpoints, and the exact next-chat model setting.
3. **STOP immediately.** Do not start the next batch in the same chat unless the user explicitly replies `continue all`.

---

## Progress Tracker

- [ ] **Batch 01:** Shared Contract, Worker Request Options Extraction (`mixer.ts` `< 430` lines), Strict Allowlist & Ignore-Leak Guard
- [ ] **Batch 02:** HUD Config Types, `only_include_files` Storage Invariant, Wire Payload Scoping & Batch Formula
- [ ] **Batch 03:** HUD Conditional Checkbox UI, Non-Destructive Dimming, Dynamic Mix Button, Full Regressions & Bundle Sync
- [ ] **Final Audit:** Read-Only Carbon Diff Audit Against Baseline `46855cbf`
