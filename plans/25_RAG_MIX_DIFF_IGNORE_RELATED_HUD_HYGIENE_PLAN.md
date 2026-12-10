# Plan 25: RAG-Mix Diff Headroom & Honest Stats, Ignore-File Leak Fix, Related-Test Discovery, HUD Busy/OID Audit & API Hygiene

> **Review Status:** Reviewed and adapted from Draft Plan 23 against live `main` @ `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048` (`v1.0.4`).
> **Execution File (`#exec-wave`):** [plans/25_RAG_MIX_DIFF_IGNORE_RELATED_HUD_HYGIENE_EXECUTION_PLAN.md](25_RAG_MIX_DIFF_IGNORE_RELATED_HUD_HYGIENE_EXECUTION_PLAN.md) (mirrored at `.tmp/plans/plan-20261201105637-1sac.md`)

## Execution Metadata

- **Plan ID:** `plan-20261201105637-1sac`
- **Artifact Path:** `.tmp/plans/plan-20261201105637-1sac.md`
- **Base SHA:** `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048`
- **Lockstep Version:** `v1.0.4` (keep in-place unless user explicitly requests `--bump=patch`)
- **Target Repo:** `alexanderpeschkaGit/githubgeminibridge`
- **Recommended Workflow:** `#exec-wave`
- **Recommended Execution Model:** `FLASH`
- **Flash-Only Viability:** `YES (Micro-Batched <= 6; every batch is <= 5 files, all files < 500 lines, disjoint parallel waves)`
- **Complexity Assessment:** `Consolidates the remaining unimplemented items from Draft Plan 23 after auditing against v1.0.4, resolving a Probe 10 headroom bottleneck on mixer.ts (485 lines) via mixerTarErrors.ts extraction and adapting Wave 3 related-test discovery to 1-pass TAR streaming.`

---

## 0. Review Findings & Adaptations (Draft Plan 23 vs Live `v1.0.4`)

| Area                                     | Draft Plan 23 Assumption                                              | Live Codebase (`46855cb` / `v1.0.4`)                                                                                                                                                 | Adaptation in Plan 25                                                                                                                                                                                                                                                       |
| :--------------------------------------- | :-------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plan Number & Baseline**               | Plan 23, `aed2b5eb` (`v0.80.44`)                                      | `plans/23_*` & `plans/24_*` already exist; `HEAD` is `46855cb` (`v1.0.4`)                                                                                                            | Renumbered to **Plan 25**; anchored to `46855cb` (`v1.0.4` in-place).                                                                                                                                                                                                       |
| **Probe 10 Line Counts**                 | `mixerTarScan.ts = 474`, `mixer.ts = 454`                             | `mixerTarScan.ts = 311` (already split into `mixerTarFilters.ts = 183`); **`mixer.ts = 485`** (only **14 lines** headroom!)                                                          | Extract `describeTarballNotFound` & `describeTarballAuthFailure` from `mixer.ts` into `mixerTarErrors.ts` (~70 lines) in Phase 1 so `mixer.ts` drops to `~430` lines before Waves 1 & 3 edit it.                                                                            |
| **Wave 1: `diffPriorityTier`**           | Not yet implemented; proposed moving `package.json` to Tier 1         | **Already implemented** in `mixDiff.ts:241–263, 312–316` and locked by `test-only-last-commits-diff.mjs:260–266` (`package.json` = Tier 0, tests = Tier 1, docs = Tier 2)            | **Keep existing `diffPriorityTier` contract unchanged** so no existing test regresses. Implement the two remaining gaps: headroom-aware diff budget expansion + honest `diffDropped` stats after `fitPartXml`.                                                              |
| **Wave 2: `.repomixignore*` Leak**       | Unconditional exempt in `mixerTarScan.ts:143,158` & emit at `451–453` | **Bug confirmed live**, now located in `mixerTarFilters.ts:146,161` & `mixerTarScan.ts:262–291`                                                                                      | Apply parse-only isolation across `mixerTarFilters.ts` + `mixerTarScan.ts` while keeping the 6-arg `shouldSkipTarEntry` signature backwards-compatible.                                                                                                                     |
| **Wave 3: `mixRelated.ts` Architecture** | Pass candidate repo paths to `expandRelatedPaths`                     | `expandRelatedPaths` runs **before** `scanTarGzipStream` reads the TAR stream, so repo entry paths are unknown upfront                                                               | Add `createRelatedTestMatcher(changedPaths)` in `mixRelated.ts` and evaluate it **at TAR header level** inside `mixerTarFilters.ts` / `mixerTarScan.ts`, then deterministically keep the top `MAX_RELATED_TEST_FILES = 8` (score desc, path asc) with 0 extra GitHub calls. |
| **Wave 4: HUD `HEAD OID` Refresh**       | Audit whether `Only Last Commits` updates `dom.oidBadge`              | Verified `hudMixAction.ts:48` mutates `state.headOid` via `setSourceHeadOid`, then calls `updateState({...})` without passing `headOid`; `hudRender.ts:66–72` renders `dom.oidBadge` | Pass `headOid: state.headOid` explicitly in `updateState({...})` inside `hudMixAction.ts:106,114` for defensive state sync, lock `restoreBtn`/`checkBtn`/`reviseBtn` on `isBusy` in `hudRender.ts`, and add regression tests.                                               |
| **Wave 5: `x-goog-api-key` Header**      | Remove `?key=` in `localRunner.ts` & `webhookHandler.ts`              | **Already completed** (`869f195`, tested in `test-worker-security-hygiene.mjs:353–365`, 0 `?key=` matches live)                                                                      | Retain `?key=` hygiene gate; focus Wave 5 on the two remaining items: narrow `@google/genai` fallback in `localRunner.ts:65–80` and `env.GEMINI_MODEL` in `webhookHandler.ts` + `shared/hybridTypes.ts`.                                                                    |
| **Wave 6: Build Ordering & Suite Count** | 28 suites; build after or during verification                         | **29 suites** in `run-regressions.mjs`; `test-webhook-worker.mjs` & `test-local-cli.mjs` import `dist/worker.mjs` and `dist/cli.mjs`                                                 | Build all 3 bundles **before** `run-regressions.mjs` and `worker-smoke.mjs`. Clean all ~18 `file:///y:` links in `AGENTS.md`, sync `plans/STATE.md` (currently stale at `v0.80.43`), rules, and `plans/TEST_LOG.md`.                                                        |

---

## 1. Hard Constraints (`AGENTS.md`)

- **Probe 10 (`< 500` lines per active `.ts` file):** Every `.ts` file under `packages/edge-worker/src`, `packages/userscript-hud/src`, `packages/local-cli/src`, and `shared` must stay strictly `< 500` lines (`<= 485` target).
- **Runtime Boundaries:** Zero Node.js imports in `packages/edge-worker/**`; zero `.innerHTML` and zero `GITHUB_PAT` literals in `packages/userscript-hud/**`.
- **Single-Action Protocol:** Coordinator runs verification commands one at a time without `&&`/`;` chaining.
- **Hard Stop:** Do **not** execute `git push`, `wrangler deploy`, or `scripts/deploy-all.mjs` without explicit user approval after all local gates pass.

---

## 2. Adapted Scope by Wave

### Wave 1 — Worker: Tarball-Error Extraction, Headroom-Aware `<changed_files_diff>` & Honest Diff Stats

- **Problem:**
  1. `mixer.ts` is at `485` lines (14 lines below Probe 10's 500-line ceiling).
  2. `computeEffectiveDiffBudget` / `buildScopedDiffXmlForMix` (`mixDiff.ts`) caps `<changed_files_diff>` at `limits.maxDiffChars` (`80k` AI Studio / `24k` Gemini) even when total files + overhead leave abundant unused single-part headroom.
  3. `mixer.ts:426–431` emits `diffFileCount`, `diffChars`, and `diffTruncated` from `diffResult` _before_ `fitPartXml` runs; if `fitPartXml` drops `diffText` under a tight budget, API stats and HUD status still claim diffs survived.
- **Changes:**
  1. Extract `describeTarballNotFound` and `describeTarballAuthFailure` from `mixer.ts:31–88` into `packages/edge-worker/src/modules/mixerTarErrors.ts` (~70 lines), reducing `mixer.ts` to `~430` lines.
  2. Keep `diffPriorityTier` in `mixDiff.ts:249–263` unchanged (preserving `test-only-last-commits-diff.mjs:260–266`).
  3. Add optional `filesTotalChars?: number` to `computeEffectiveDiffBudget` and `ScopedDiffForMixParams` (`mixDiff.ts`). When `filesTotalChars` is provided and `remainingAfterFiles = maxPackBudget - baseOverheadEstimate - filesTotalChars > platformMaxDiffChars`, expand `maxChars` up to `Math.min(Math.floor(remainingAfterFiles * 0.6), platformMaxDiffChars * 2, Math.floor(remaining * 0.4))` (capped at `<= 160k` AI Studio / `<= 48k` Gemini and `<= 40%` of Part-1 remaining budget; `maxFileChars` stays bounded by `platformMaxFileChars` so more distinct files fit). When `filesTotalChars` is omitted, behavior is 100% unchanged.
  4. In `mixSerializer.ts:fitPartXml`, return `diffDropped: boolean` (`Boolean(params.diffText) && !diffText`).
  5. In `mixChunker.ts:ChunkMixResult`, propagate `diffDropped?: boolean` from Part 1's `fitted.diffDropped`.
  6. In `mixer.ts`, pass `filesTotalChars` (sum of `file.content.length + file.path.length + 32`) into `buildScopedDiffXmlForMix`, and when `includeDiffs && mixResult.diffDropped === true`, emit `diffFileCount: 0, diffChars: 0, diffTruncated: true`.

### Wave 2 — Worker: Fix `.repomixignore` / `.repomixignore.cf` Leak in `Only Last Commits` & `includePaths`

- **Problem:** `mixerTarFilters.ts:146,161` unconditionally exempts `.repomixignore` and `.repomixignore.cf` from `includePaths` and `onlyPaths`, and `mixerTarScan.ts:289–291` unconditionally emits them into `fileTreeEntries` and `files`.
- **Changes:**
  1. In `packages/edge-worker/src/modules/mixerTarFilters.ts`, export `isIgnoreConfigPath(normalizedPath)` and `matchesSelectionFilters(normalizedPath, includePaths, onlyPaths, includeFiles)`.
  2. Extend `shouldSkipTarEntry` with an optional 7th parameter `options?: ShouldSkipTarEntryOptions` (`disableRepomixIgnore`, `disableRepomixIgnoreCf`, `matchRelatedTest`) so:
     - Active ignore config files (`!disableRepomixIgnore` for `.repomixignore`, `!disableRepomixIgnoreCf` for `.repomixignore.cf`) bypass `includePaths`/`onlyPaths` **only** to allow rule parsing.
     - Disabled ignore config files obey `includePaths`/`onlyPaths` like any ordinary repo file.
  3. In `packages/edge-worker/src/modules/mixerTarScan.ts`, after parsing an active ignore config file at L262–279, check `matchesSelectionFilters(relPath, includePaths, options?.onlyPaths, options?.includeFiles)`; if false, `continue` (parse-only: do NOT increment `totalCollectedBytes`, do NOT push to `fileTreeEntries` or `files`).

### Wave 3 — Worker: Extend `Related Files` for Conventional Non-Colocated Test Directories (1-Pass Streaming)

- **Problem:** `mixRelated.ts` only discovers co-located sibling tests (`*.test.*`, `*.spec.*`, `__tests__/*.test.*`) and ancestor manifests. Dedicated test directories (`scripts/patches_and_tests/test-*.mjs`, `tests/`, `test/`, `__tests__/`) are missed, and `expandRelatedPaths` runs before TAR entries are seen.
- **Changes:**
  1. In `packages/edge-worker/src/modules/mixRelated.ts`, keep `expandRelatedPaths` intact and add:
     - `MAX_RELATED_TEST_FILES = 8` and `MAX_RELATED_TEST_SCAN_CANDIDATES = 24`.
     - `createRelatedTestMatcher(changedPaths: readonly string[]): (candidatePath: string) => number` matching files under `scripts/patches_and_tests/`, `tests/`, `test/`, `__tests__/` whose basename matches `/^test[-_.]/i` or `/\.(?:test|spec)\.[^/]+$/i`, excluding aggregate/helper files (`run-regressions.mjs`, `worker-smoke.mjs`, `worker-baseline.json`, `harvester-modules.mjs`) and already-changed paths.
     - Token extraction splits camelCase / kebab-case / snake_case stems from changed non-test source files, drops generic noise tokens (`index`, `types`, `utils`, `src`, `hud`, `mix`, `test`, `spec`, `handler`, `helper`, `helpers`, `common`, `shared`, `config`, `module`, `modules`), and scores > 0 when either the normalized stem matches verbatim (`score = 100`), at least 1 distinctive domain token (`len >= 5`) matches, or 2+ tokens (`len >= 3`) match.
  2. In `mixerTarFilters.ts` + `mixerTarScan.ts`, pass `matchRelatedTest` via `TarScanOptions`: allow matching related tests past `onlyPaths` at TAR header level (still honoring default ignores, `includePaths`, `.repomixignore*`, 512 KB, 24 MB cap, and `MAX_RELATED_TEST_SCAN_CANDIDATES = 24`), then after the TAR loop keep only the top `MAX_RELATED_TEST_FILES = 8` sorted by `(score desc, path asc)`, pruning excess entries from `files` & `fileTreeEntries` and returning `matchedRelatedTestPaths`.
  3. In `mixer.ts`, pass `matchRelatedTest: includeRelatedFiles ? createRelatedTestMatcher(changedPaths) : undefined` to `scanTarGzipStream` and union `scan.matchedRelatedTestPaths` into `relatedSet` so `stats.relatedFileCount` is exact with 0 extra GitHub subrequests.

### Wave 4 — Userscript HUD: Queue Button `isBusy` Locks & `HEAD OID` Badge Sync

- **Changes:**
  1. In `packages/userscript-hud/src/ui/hudRender.ts:219–260`, set `restoreBtn.disabled = isBusy`, `checkBtn.disabled = isBusy`, and `reviseBtn.disabled = isBusy` alongside `applyBtn.disabled = isBusy`.
  2. In `packages/userscript-hud/src/ui/hudMixAction.ts:106,114`, include `headOid: state.headOid` explicitly in `updateState({...})` after `setSourceHeadOid(config, state, res.headOid)` so `dom.oidBadge` refresh never depends solely on in-place state mutation.

### Wave 5 — Security & Reliability: Narrow `@google/genai` Fallback & Configurable `GEMINI_MODEL`

- _Already complete on `main` (`869f195`):_ Both `localRunner.ts` and `webhookHandler.ts` already pass `x-goog-api-key` header with zero `?key=` query params.
- **Remaining Changes:**
  1. In `packages/local-cli/src/localRunner.ts:65–80`, narrow `import('@google/genai')` error handling so **only** missing-module resolution (`!genaiMod || !genaiMod.GoogleGenAI`) falls back to REST `fetch`. Any SDK `generateContent` or JSON parse error surfaces directly without firing a duplicate paid REST call. Accept an optional `loadGenAiModule` parameter (defaulting to dynamic `import('@google/genai')`) so unit tests can verify both paths cleanly.
  2. In `shared/hybridTypes.ts:30–35`, add `GEMINI_MODEL?: string` to `HybridWorkerEnv`.
  3. In `packages/edge-worker/src/modules/webhookHandler.ts:255–260`, resolve `const rawModel = (env.GEMINI_MODEL || '').trim()`, validate `/^[a-zA-Z0-9._-]+$/` (defaulting to `'gemini-2.0-flash'` when empty, or rejecting invalid characters cleanly before calling `fetch`), and interpolate `encodeURIComponent(model)` into the Gemini REST URL.

### Wave 6 — Docs, Repo Hygiene & Regression Tests

1. **Clean hardcoded Windows paths in `AGENTS.md`:** Replace all `file:///y:/projekte2026/website/gitTrans/githubgeminibridge/...` markdown links with repo-relative paths and add `mixerTarErrors.ts` to the Edge-Worker module index.
2. **Sync `plans/STATE.md` & `plans/TEST_LOG.md`:** Update `plans/STATE.md` from `v0.80.43` to `v1.0.4` (`46855cb`) + Plan 25 completion; append Plan 25 verification gate output to `plans/TEST_LOG.md`.
3. **Sync `.agents/rules/edge-worker-architecture.md` & `.agents/rules/userscript-shadow-hud.md`:** Document `mixerTarErrors.ts`, headroom diff expansion + honest `diffDropped` stats, `.repomixignore*` parse-only isolation, `mixRelated.ts` streaming conventional-test discovery, `GEMINI_MODEL` + narrow SDK fallback, and `hudRender.ts` `isBusy` queue button locks.
4. **`packages/edge-worker/wrangler.jsonc:6` (`account_id`):** Leave intact per instructions and note in final summary.
5. **Regression Tests:**
   - `scripts/patches_and_tests/test-only-last-commits-diff.mjs`: headroom expansion bounds, `fitPartXml` diff-drop honest stats, `.repomixignore*` parse-only isolation (`disableRepomixIgnoreCf: false`, `disableRepomixIgnore: true`, `includePaths`), and `mixRelated.ts` conventional test matching (`webhookHandler.ts` → `test-webhook-worker.mjs`, excluding `worker-smoke.mjs`/`run-regressions.mjs`, cap `<= 8`).
   - `scripts/patches_and_tests/test-hud-canvas-and-review.mjs`: `Check`, `Apply`, `Revise`, `Restore` disabled when `isBusy`; `Load Repo Mix` updates persisted scoped `head_oid` and rendered `dom.oidBadge`.
   - `scripts/patches_and_tests/test-local-cli.mjs`: SDK error propagates with 0 fallback REST calls; missing SDK uses REST with `x-goog-api-key` and no `?key=`.
   - `scripts/patches_and_tests/test-webhook-worker.mjs`: `env.GEMINI_MODEL` override, default fallback, invalid-model guard, and `x-goog-api-key` header with no `?key=`.

---

## 3. Verification Gate (Sequential Single-Action Protocol)

Run in this exact order (builds **before** regressions because `test-webhook-worker.mjs` and `test-local-cli.mjs` import `dist/`):

1. `npm --prefix packages/edge-worker run typecheck`
2. `npm --prefix packages/userscript-hud run typecheck`
3. `npm --prefix packages/local-cli run typecheck`
4. `node packages/userscript-hud/scripts/build-userscript.mjs` _(in-place `v1.0.4`, no `--bump`)_
5. `node packages/edge-worker/scripts/build-worker.mjs`
6. `node packages/local-cli/scripts/build-cli.mjs`
7. `node scripts/patches_and_tests/run-regressions.mjs` _(29/29 PASS)_
8. `node scripts/patches_and_tests/worker-smoke.mjs` _(14/14 PASS; Probe 10 `< 500` lines + root/dist SHA256 identical)_
9. `git diff --check` + verify 0 matches for `file:///y:` in `AGENTS.md` and 0 matches for `?key=` in `packages/edge-worker/src` and `packages/local-cli/src`.

**HARD STOP:** Do not run `git push`, `wrangler deploy`, or `scripts/deploy-all.mjs` until explicitly approved.
