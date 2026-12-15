# Code Review Audit & Actionable Problem Report

> **Purpose:** Independent codebase verification of the 10 findings from the external code review, filtering out stale/inaccurate claims and documenting every verified problem in a structured format ready for future solution design and execution.
> **Verified Against:** Current workspace state (`githubgeminibridge-monorepo`, no-git snapshot).

---

## 1. Review Triage Summary

- **Total reviewed findings:** 10
- **Agreed:** 8 (Findings #2, #3, #4, #5, #7, #8, #9, #10)
- **Partially Agreed:** 1 (Finding #6 — trimming optimization is valid; early-exit claim has a logic caveat)
- **Disagreed / Already Resolved:** 1 (Finding #1 — fresh-checkout `ERR_MODULE_NOT_FOUND` is already mitigated in the current tree via `ensureBuiltBundle`; two minor residual caveats are noted in Section 3)

| # | Original Severity | Location | Verdict | Action Priority | Summary Rationale |
| :- | :--- | :--- | :--- | :--- | :--- |
| 1 | CRITICAL | `.github/workflows/bridge-checks.yml:677` | **DISAGREE (Resolved)** | Low (residual only) | All `npm test` dist-dependent suites already call `ensureBuiltBundle()` (`ts-loader.mjs:101`). Adding bridge-specific builds to `bridge-checks.yml` would break its multi-repo template role. Minor residual: stale local `dist/` reuse & `worker-smoke.mjs`. |
| 2 | CRITICAL | `packages/userscript-hud/scripts/build-userscript.mjs:40-41` | **AGREE** | High (Release / Migration) | `@updateURL`/`@downloadURL` and `updateChecker.ts` moved to GitHub Releases while root `gemini-bridge.user.js` is gitignored and no longer pushed to `main`. Pre-migration installs polling `raw.githubusercontent.com/.../main/gemini-bridge.user.js` hit 404 permanently unless bridged or manually reinstalled. |
| 3 | WARNING | `packages/edge-worker/src/index.ts:232-240` | **AGREE** | Medium (Rollout Compat) | Removing `POST /graphql` immediately breaks branch-head resolution for stale HUD installs without a cached snapshot OID as soon as the Worker deploys; risk is amplified by #2. |
| 4 | WARNING | `packages/edge-worker/src/modules/searchReplace.ts:119` | **AGREE** | High (Correctness) | `findAllSubstringLines` advances by `idx + needle.length`, skipping overlapping matches in Tiers 1–2 and contradicting the documented ambiguity invariant and Tier-3 behavior. |
| 5 | WARNING | `packages/edge-worker/src/modules/unifiedDiff.ts:328` | **AGREE** | High (Correctness) | Pure deletion of an unterminated final line (`replacementNew.length === 0`, `noNewlineAfterOld === true`) fails to restore `trailingNewline = true`, stripping the preceding line's newline. (Related: adding lines to an empty file also leaves `trailingNewline = false`.) |
| 6 | SUGGESTION | `packages/edge-worker/src/modules/searchReplace.ts:166-177` | **PARTIALLY AGREE** | Low (Performance) | Repeated `.trim()` inside the nested Tier-3 loop is real waste. However, breaking at 2 matches does *not* speed up unique matches (which must scan EOF to prove uniqueness) and affects `AmbiguousSearchMatchError.matchCount`. |
| 7 | SUGGESTION | `packages/edge-worker/src/modules/unifiedDiff.ts:190-275` | **AGREE** | Low (Performance) | Drifted hunks re-scan the already-checked `±50` window during full exact scan and re-trim both `expected[j]` and `fileLines[startIdx + j]` per candidate position. |
| 8 | SUGGESTION | `packages/edge-worker/src/modules/mixerTarScan.ts:59` | **AGREE** | Medium (Performance) | `matchesBridgePathPattern` (`repoConfig.ts:243-298`) re-normalizes and re-splits both the path and every `.bridge.json` pattern on every tar entry (and again post-read at line 283). |
| 9 | SUGGESTION | `packages/edge-worker/src/modules/releaseStatus.ts:89-97` | **AGREE** | Low (Maintainability) | `formatRateLimitMessage` duplicates `formatCiRateLimitMessage` (`ciChecksDispatch.ts:41-47`) verbatim. |
| 10 | SUGGESTION | `packages/userscript-hud/src/services/bridgeChecksWorkflowPrJob.ts:22-261` | **AGREE** | Low (Maintainability) | `pr-checks` job verbatim-copies stack detection, setup/cache, install, check, test, and coverage steps from `bridgeChecksWorkflowDispatchSetup.ts` and `bridgeChecksWorkflowDispatchChecks.ts` with no shared composition or parity assertion. |

---

## 2. Agreed Problems (Ready for Future Solution Design)

---

### Problem A (Review #4) — Overlapping Matches Escape Ambiguity Detection in `searchReplace.ts` (Tiers 1–2)

- **Priority / Category:** High · Patcher Correctness
- **Verified Location:** `packages/edge-worker/src/modules/searchReplace.ts:98-123` (specifically line 119)
- **Related Callers & Tests:**
  - `applySearchReplace` (`searchReplace.ts:130-160`)
  - `applyPatchesInMemory` (`packages/edge-worker/src/modules/patchInMemory.ts:201-218`)
  - `scripts/patches_and_tests/test-patch-idempotence.mjs:280-344`
- **Verified Problem:**
  - `findAllSubstringLines(haystack, needle)` advances the cursor using `pos = idx + needle.length` (line 119).
  - Any self-overlapping match collapses into a single hit, causing Tiers 1 and 2 to silently replace the first occurrence instead of raising `AmbiguousSearchMatchError`.
  - Concrete real-world trigger: a file containing three closing braces `"}\n}\n}"` and a search block `"}\n}"` matches at offsets `0` (lines 1–2) and `2` (lines 2–3), but `pos = 0 + 3 = 3` exits the `while (pos <= 5 - 3)` loop after reporting only `[1]`.
  - This violates the JSDoc contract at `searchReplace.ts:126-128` (*"rejecting ambiguous blocks that match more than once in any tier"*) and diverges from Tier 3 (`searchReplace.ts:166-176`), which steps by 1 line and catches overlaps.
- **Constraints to Respect:**
  - `countedUpTo` incremental line counting (lines 112–117) already works for arbitrary forward steps (`idx >= countedUpTo`), so stepping by 1 preserves exact 1-based line numbers.
  - Note: two overlapping matches starting on the same line (e.g. `abab` in `ababab`) will produce `[1, 1]` (`length === 2`), which properly triggers `AmbiguousSearchMatchError`. Verify whether duplicate line numbers in the error preview (`lines 1, 1`) are acceptable or should be deduplicated only for display while preserving `matchCount`.
- **Solution Direction:**
  - Change line 119 to `pos = idx + 1` (and update the JSDoc comment at line 99 from *"non-overlapping"* to *"all"*).
  - Add regression cases in `test-patch-idempotence.mjs` for both multi-line overlapping blocks (`"}\n}\n}"` with `"}\n}"`) and single-line overlapping strings (`"ababab"` with `"abab"`) across Tiers 1 and 2.

---

### Problem B (Review #5) — EOF Newline Handling Bug in `unifiedDiff.ts` When Deleting an Unterminated Final Line (and Empty-File Additions)

- **Priority / Category:** High · Patcher Correctness
- **Verified Location:** `packages/edge-worker/src/modules/unifiedDiff.ts:322-338` (specifically line 328)
- **Related Tests:** `scripts/patches_and_tests/test-patch-idempotence.mjs:346-440`
- **Verified Problem:**
  - In `applyUnifiedDiff`, when `touchesEndOfFile` is true:
    ```ts
    if (touchesEndOfFile) {
      if (hunk.noNewlineAfterNew) {
        trailingNewline = false;
      } else if (hunk.noNewlineAfterOld && replacementNew.length > 0) {
        trailingNewline = true;
      }
    }
    ```
  - **Trigger 1 (Reviewer's finding):** Original file is `"line1\nline2"` (`trailingNewline = false`, `fileLines = ['line1', 'line2']`). A zero-context EOF deletion hunk (`@@ -2,1 +2,0 @@`, `-line2`, `\ No newline at end of file`) produces `expectedOld = ['line2']`, `replacementNew = []`, `noNewlineAfterOld = true`, `noNewlineAfterNew = false`. Because `replacementNew.length > 0` is false, `trailingNewline` stays `false`, and line 338 emits `"line1"` instead of `"line1\n"`, corrupting the preceding line's terminating newline.
  - **Trigger 2 (Additional related edge case found during audit):** Original file is empty `""` (`trailingNewline = false`, `fileLines = []`). A hunk adding lines with a normal trailing newline (`@@ -0,0 +1,1 @@`, `+hello`, `noNewlineAfterOld = false`, `noNewlineAfterNew = false`) also leaves `trailingNewline = false`, emitting `"hello"` instead of `"hello\n"`.
- **Constraints to Respect:**
  - Empty result after deletion (`fileLines.length === 0`) already returns `''` at line 336 before consulting `trailingNewline`.
  - CRLF preservation (`usesCrlf ? '\r\n' : '\n'`) must remain intact.
- **Solution Direction:**
  - In `if (touchesEndOfFile)`:
    - If `hunk.noNewlineAfterNew`, set `trailingNewline = false`.
    - Else if `hunk.noNewlineAfterOld` (regardless of `replacementNew.length`), set `trailingNewline = true`.
    - Also handle the empty-original-file addition case (e.g., if the file started empty and lines were added without `noNewlineAfterNew`, set `trailingNewline = true`).
  - Add unit tests in `test-patch-idempotence.mjs` covering: (a) 0-context deletion of an unterminated final line preserving `\n` on the preceding line, (b) deleting the only unterminated line yielding `''`, and (c) adding lines to an empty file with and without `\ No newline at end of file`.

---

### Problem C (Review #2) — Userscript Update Migration Strands Existing Installs

- **Priority / Category:** High · Release Engineering & Migration Continuity
- **Verified Locations:**
  - `packages/userscript-hud/scripts/build-userscript.mjs:40-41` (`@downloadURL` / `@updateURL` switched to `releases/latest/download/gemini-bridge.user.js`)
  - `packages/userscript-hud/src/services/updateChecker.ts:14-15` (`SCRIPT_SOURCE_URL` switched to GitHub Releases)
  - `.gitignore:91` (`*.user.js` ignored with no `!gemini-bridge.user.js` exception)
  - `.github/workflows/release-and-deploy.yml:173` (release bot stages only `shared/version.ts`)
- **Verified Problem:**
  - Existing Tampermonkey installs carry the legacy `@updateURL`/`@downloadURL` pointing at `https://raw.githubusercontent.com/alexanderpeschkaGit/githubgeminibridge/main/gemini-bridge.user.js`, and their running `updateChecker.ts` polls that same raw URL.
  - Deleting root `gemini-bridge.user.js` from `main` in the same release that switches `@updateURL` to GitHub Releases causes both Tampermonkey's updater and the HUD's built-in update checker to receive `404` forever on all existing installs.
  - Those users can never automatically receive the new banner (or the `/api/branch-head` migration in Problem D) and must manually reinstall.
- **Constraints to Respect:**
  - `scripts/patches_and_tests/test-release-workflow.mjs:136-141` explicitly asserts that the release workflow never commits `gemini-bridge.user.js` to `main`.
  - `.agents` / `agents.md:62` documents that `*.user.js` is gitignored and published as a GitHub Release asset.
  - `build-userscript.mjs:152` already writes root `gemini-bridge.user.js` during builds.
- **Solution Directions & Trade-Offs:**
  - **Option 1 (Zero-touch migration bridge — recommended if external/multiple installs exist):** For one transitional release cycle, keep a tracked root `gemini-bridge.user.js` on `main` built with the new Releases `@updateURL`/`@downloadURL` (temporary `!/gemini-bridge.user.js` exception in `.gitignore` + temporary update to `release-and-deploy.yml` & `test-release-workflow.mjs`), then remove the tracked root file in a subsequent release once installs have migrated.
  - **Option 2 (Explicit clean cutover — acceptable only if single-user/manual reinstall is intentional):** Keep `main` clean of `*.user.js`, document a one-time manual reinstall from `releases/latest/download/gemini-bridge.user.js` in release notes/README, and accept that pre-migration installs will not self-update.

---

### Problem D (Review #3) — Removed `POST /graphql` Proxy Breaks Branch-Head Resolution for Stale HUD Installs

- **Priority / Category:** Medium · Backward Compatibility / Rollout Safety
- **Verified Locations:**
  - `packages/edge-worker/src/index.ts:232-240` (`POST /graphql` removed; replaced with `POST /api/branch-head`)
  - `packages/edge-worker/src/modules/branchHead.ts` (new validated read-only handler)
  - `packages/userscript-hud/src/services/workerClient.ts:327-344` (new HUD calls `/api/branch-head`)
  - `scripts/patches_and_tests/test-worker-security-hygiene.mjs:528-542` (asserts arbitrary `POST /graphql` returns `404` with 0 upstream calls)
- **Verified Problem:**
  - The Edge Worker deploys immediately on push to `main` (`.github/workflows/release-and-deploy.yml:196`), whereas existing browser HUD installs update asynchronously (up to ~24h via Tampermonkey even with Problem C fixed, or never if Problem C is left unbridged).
  - Pre-migration HUD installs without a stored snapshot OID call `POST /graphql` to resolve branch HEAD and will receive `404` as soon as the Worker deploys.
  - Blast radius is bounded: installs with a valid stored snapshot OID are unaffected, and only the missing-snapshot recovery path fails.
- **Constraints to Respect:**
  - Never re-open a generic GraphQL proxy (`test-worker-security-hygiene.mjs:528-542` must continue rejecting arbitrary queries like `query { viewer { login } }` with `404` and zero upstream GitHub calls).
- **Solution Directions & Trade-Offs:**
  - **Option 1 (Bounded 1-cycle compatibility shim):** Add a temporary `POST /graphql` shim in `index.ts` (or a small helper in `branchHead.ts`) that strictly validates the legacy `BranchHead` query shape + `variables.owner`, `variables.repo`, `variables.branch`, rejects *all* other queries/mutations with `404` (preserving `test-worker-security-hygiene.mjs` security assertions), delegates internally to `handleBranchHeadRequest`, and returns `{ data: { repository: { ref: { target: { oid } } } } }`. Remove after one release cycle.
  - **Option 2 (Coordinated manual cutover):** If opting for clean cutover under Problem C Option 2, accept the brief skew window and manually update the userscript immediately after Worker deployment.

---

### Problem E (Review #8) — Uncompiled `.bridge.json` `ignoreGlobs` Matched Per Entry Per Pattern on Tar Header Hot Path

- **Priority / Category:** Medium · Worker CPU Performance
- **Verified Locations:**
  - `packages/edge-worker/src/modules/mixerTarScan.ts:57-59` (called per tar entry at line 181, post-read at line 283, and during retroactive prune at lines 62/72/77)
  - `packages/edge-worker/src/utils/repoConfig.ts:231-298` (`matchesBridgePathPattern`)
  - Secondary callers that also benefit: `packages/edge-worker/src/modules/mixDiffFormat.ts:253`, `packages/edge-worker/src/modules/mergerPreflight.ts:83`
- **Verified Problem:**
  - For every `(tarEntry, pattern)` pair, `matchesBridgePathPattern(path, pat)` re-normalizes `path` (trim + 3 regex replaces), splits `path` into segments, normalizes `pat` (regex strips for leading `/` / `./` / trailing `/`), splits `pat` into segments, collapses repeated `**`, and allocates `expanded`/`unanchored` arrays.
  - With up to `MAX_BRIDGE_PATTERN_COUNT = 50` patterns and thousands of tar entries, this executes tens of thousands of redundant regex/split/array allocations inside the Cloudflare Worker CPU budget on the very header-level fast path meant to skip ignored files cheaply.
  - Bonus observation: at `mixerTarScan.ts:280-286`, non-config files that were already checked at line 181 (when `bridgeIgnoreGlobs` / `dynamicIgnorePatterns` didn't change during this entry) are re-checked a second time post-read.
- **Constraints to Respect:**
  - Preserve ReDoS-free linear segment matching (zero `new RegExp` from user patterns; verified by `test-branch-merge.mjs:144`).
  - Keep `repoConfig.ts` under the `< 500` line limit (currently 393 lines — in the 300–499 warning zone; avoid pushing over 500 lines, or split glob compilation into a small focused utility if needed).
- **Solution Direction:**
  - Export a `CompiledBridgePathPattern` type plus `compileBridgePathPattern(pattern)` / `compileBridgePathPatterns(patterns)` and `matchesCompiledBridgePathPatterns(rawPath, compiled)` from `repoConfig.ts` (keeping `matchesBridgePathPattern` as a thin wrapper for existing callers/tests).
  - Precompile `bridgeIgnoreGlobs` once when `.bridge.json` is parsed in `mixerTarScan.ts:263-267`, split each entry path once per entry, and skip the redundant post-read re-check at line 280 for non-config files.
  - Optionally apply the same compiled matcher in `mixDiffFormat.ts:253` and `mergerPreflight.ts:83`.

---

### Problem F (Review #6 — Partially Agreed) — Tier-3 Scan in `searchReplace.ts` Re-Trims Lines Inside Nested Loop

- **Priority / Category:** Low · Worker CPU Performance
- **Verified Location:** `packages/edge-worker/src/modules/searchReplace.ts:161-177`
- **Verified Problem:**
  - In Tier 3 (trimmed-line fallback), `origLines[i + j].trim() !== searchLines[j].trim()` (line 169) re-allocates trimmed strings for both `searchLines[j]` and `origLines[i + j]` on every candidate window position `(i, j)`.
  - On large files with drifted patches, this creates `O(fileLines × blockLines)` redundant `.trim()` string allocations.
- **Nuance / Disagreement with Original Review Suggestion:**
  - The original review claimed breaking out at 2 matches would speed up *"a unique match near the top of a large file"*. **That is incorrect:** to prove a match is unique (count `=== 1`, not `>= 2`), the scan *must* inspect the rest of the file regardless. Early-exit only speeds up the *ambiguous* (`>= 2` matches) case.
  - Additionally, `AmbiguousSearchMatchError` (`searchReplace.ts:84-93`) and `test-patch-idempotence.mjs:288-294, 311, 322, 341` assert exact `matchCount` and up to 10 preview line numbers (`matchLines.slice(0, 10)`). Breaking at 2 would change the reported count for `>= 3` matches unless the error wording is updated (e.g., `"at least 2 times"`) or the break threshold is set to `11` (aligned with the existing 10-line preview limit).
- **Solution Direction:**
  - Pre-trim `trimmedSearch = searchLines.map((l) => l.trim())` and `trimmedOrig = origLines.map((l) => l.trim())` once before the loop (eliminating all per-window `.trim()` allocations in `O(fileLines + blockLines)`).
  - Optionally break once `matchStarts.length > 10` (matching the existing 10-entry preview cap, with `"10+"` count display if capped) — or break at 2 if also updating `AmbiguousSearchMatchError` wording and tests.

---

### Problem G (Review #7) — Drifted Hunks in `unifiedDiff.ts` Re-Scan Checked Window & Repeatedly Re-Trim Lines

- **Priority / Category:** Low · Worker CPU Performance
- **Verified Location:** `packages/edge-worker/src/modules/unifiedDiff.ts:190-275`
- **Verified Problem:**
  - When a hunk misses `targetIdx` and the `±50` window (`BOUNDED_OFFSET_WINDOW`), `resolveHunkIndex` runs:
    1. Full-file exact scan `findAllMatches(fileLines, expectedOld, 0, fileLines.length, false)` (line 254), which redundantly re-scans `[targetIdx - 50, targetIdx + 50]` already proven empty in step 2.
    2. Full-file trimmed scan `findAllMatches(fileLines, expectedOld, 0, fileLines.length, true)` (line 266), where `matchesAt` (lines 193–194) re-calls `.trim()` on both `fileLines[startIdx + j]` and `expected[j]` at every `(idx, j)` position.
- **Constraints to Respect:**
  - Preserve `AmbiguousSearchMatchError` line-number reporting verified by `test-patch-idempotence.mjs:425-439` (`lines 2, 4`).
  - Same early-exit nuance as Problem F: early-exit only helps `>= 2` ambiguous matches (not unique/missing matches) and must stay consistent with error-message count formatting.
- **Solution Direction:**
  - In step 3 (full-file exact fallback), skip the already-checked `[targetIdx - BOUNDED_OFFSET_WINDOW, targetIdx + BOUNDED_OFFSET_WINDOW]` range (scan `[0, winStart - 1]` and `[winEnd + 1, max]`).
  - Before step 4 (trimmed fallback), pre-trim `expectedOld` once per hunk and lazily cache `trimmedFileLines` (invalidating or splicing alongside `fileLines.splice` at line 323) so `.trim()` runs once per line rather than per window comparison.

---

### Problem H (Review #9) — Duplicated GitHub Actions Rate-Limit Message Formatter

- **Priority / Category:** Low · Maintainability / DRY
- **Verified Locations:**
  - `packages/edge-worker/src/modules/releaseStatus.ts:89-97` (`formatRateLimitMessage`)
  - `packages/edge-worker/src/modules/ciChecksDispatch.ts:15, 41-47` (`RATE_LIMIT_MSG`, `formatCiRateLimitMessage`)
  - Caller: `packages/edge-worker/src/modules/ciChecks.ts:34, 258`
- **Verified Problem:**
  - `formatRateLimitMessage` in `releaseStatus.ts` and `formatCiRateLimitMessage` in `ciChecksDispatch.ts` implement identical `retryAfterMs -> Math.ceil(ms / 1000)` conversion and identical user-facing text, creating drift risk between the HUD Deploy Monitor and CI Checks panels.
  - *(Note: `releaseStatus.ts` and `ciChecks.ts` also duplicate `sanitizeGithubHtmlUrl` and `toWorkflowRunSummary`, which could optionally be consolidated at the same time if touching these modules.)*
- **Constraints to Respect:**
  - `ciChecks.ts` already imports `selectRelevantRun` from `releaseStatus.ts` and `formatCiRateLimitMessage` from `ciChecksDispatch.ts`. Avoid introducing a circular dependency between `releaseStatus.ts` and `ciChecksDispatch.ts` (note: `ciChecksDispatch.ts` does not import `releaseStatus.ts`, so importing from `ciChecksDispatch.ts` or moving the helper to `utils/githubClient.ts` / `utils/githubError.ts` is cycle-free).
- **Solution Direction:**
  - Move the shared formatter (e.g., `formatActionsRateLimitMessage`) to `packages/edge-worker/src/utils/githubClient.ts` (next to `GitHubRateLimitInfo`) or import `formatCiRateLimitMessage` from `ciChecksDispatch.ts` in `releaseStatus.ts`, and remove the duplicate local function.

---

### Problem I (Review #10) — Duplicated Workflow Steps Between `quality-checks` and `pr-checks` Jobs in Bundled Template

- **Priority / Category:** Low · Maintainability / Drift Prevention
- **Verified Locations:**
  - `packages/userscript-hud/src/services/bridgeChecksWorkflowPrJob.ts:22-261`
  - `packages/userscript-hud/src/services/bridgeChecksWorkflowDispatchSetup.ts:71-213`
  - `packages/userscript-hud/src/services/bridgeChecksWorkflowDispatchChecks.ts:8-87, 204-220`
  - `packages/userscript-hud/src/services/bridgeChecksWorkflowTemplate.ts:14-15`
  - `.github/workflows/bridge-checks.yml` (must stay byte-identical to `BRIDGE_CHECKS_WORKFLOW_YAML`, verified by `scripts/patches_and_tests/test-ci-checks.mjs`)
- **Verified Problem:**
  - `BRIDGE_CHECKS_PR_JOB_YAML` verbatim-copies 5 multi-language step blocks from the dispatch job parts:
    1. `Detect Repository Stacks`
    2. Runtime Setup & Caching (identical except `Setup Node.js` omits `inputs.prettier_mode`/`inputs.run_audit` in the `if:` guard on `pr-checks`)
    3. `Install Dependencies`
    4. `Run Check / Typecheck` & `Run Tests` (identical except omitting the `inputs.run_check` / `inputs.run_test` `if:` lines)
    5. `Summarize Check Coverage` & `No Checks Executed Warning`
  - Updating stack detection, Node/Python/Go/Rust setup, or install/check/test scripts in one job without mirroring the other causes silent behavioral divergence between `pull_request` and `workflow_dispatch` runs.
- **Constraints to Respect:**
  - `BRIDGE_CHECKS_WORKFLOW_YAML` MUST remain byte-for-byte identical to `.github/workflows/bridge-checks.yml` (enforced by `test-ci-checks.mjs`).
  - All TypeScript files must stay `< 500` lines (ideally `< 300` lines to stay out of the Probe 10 warning zone).
- **Solution Direction:**
  - Extract shared step-block constants / tiny parameterized builders (e.g., `buildSetupRuntimeStepsYaml(extraNodeCondition?: string)`, `buildCheckStepYaml(ifLine?: string)`, `buildTestStepYaml(ifLine?: string)`, `DETECT_STACKS_STEP_YAML`, `INSTALL_DEPS_STEP_YAML`, `COVERAGE_SUMMARY_STEPS_YAML`) into a new `packages/userscript-hud/src/services/bridgeChecksWorkflowSharedSteps.ts`.
  - Compose both `quality-checks` and `pr-checks` from those shared blocks so the assembled YAML is byte-identical to the current `.github/workflows/bridge-checks.yml`.
  - Add a structural parity assertion in `scripts/patches_and_tests/test-ci-checks.mjs` confirming both jobs in `.github/workflows/bridge-checks.yml` share identical detect/install/check/test/coverage step bodies.

---

## 3. Disagreed / Already-Resolved Finding & Residual Notes

### Review #1 — Fresh-Checkout CI `ERR_MODULE_NOT_FOUND` on Deleted `dist/` Bundles (`DISAGREE — Already Resolved`)

- **Why we disagree with the CRITICAL claim as written:**
  - In the current repository state, `scripts/patches_and_tests/ts-loader.mjs:101-123` already defines `ensureBuiltBundle(rootDir, targetRelPath, buildScriptRelPath)`, which automatically builds missing gitignored artifacts on fresh checkouts.
  - Every `npm test` (`LOCAL_SUITES`) suite that reads/imports a built artifact already invokes `ensureBuiltBundle`:
    - `scripts/patches_and_tests/test-webhook-worker.mjs:10-14` (`packages/edge-worker/dist/worker.mjs`; the review's line reference `:28` is also stale — import is at line 32)
    - `scripts/patches_and_tests/test-local-cli.mjs:11` (`packages/local-cli/dist/cli.mjs`)
    - `scripts/patches_and_tests/test-hud-update-check.mjs:105` (`gemini-bridge.user.js`)
    - `scripts/patches_and_tests/test-hud-canvas-and-review.mjs:1319` (`gemini-bridge.user.js`)
  - Additionally, the reviewer's suggested fix of adding worker/CLI/HUD build steps directly to `.github/workflows/bridge-checks.yml` is **not appropriate**: `bridge-checks.yml` is a generic multi-language workflow template shipped to arbitrary target repos via `bridgeChecksWorkflowTemplate.ts` (`📋 +Workflow`), not a bridge-monorepo-only workflow.
- **Minor Residual Caveats (Low Priority, Optional Cleanup):**
  1. **Stale local bundle reuse in `ensureBuiltBundle` (`ts-loader.mjs:103`):** `if (fs.existsSync(targetPath)) return targetPath;` skips rebuilding when a stale `dist/` file already exists from an earlier build, so local `npm test` runs after source edits can silently test an outdated `dist/worker.mjs` / `dist/cli.mjs` / `gemini-bridge.user.js` unless `npm run build` is run first (or `ensureBuiltBundle` compares mtime against `src/` + `shared/`).
  2. **`worker-smoke.mjs` fresh-checkout assumption:** `npm run test:smoke` (`scripts/patches_and_tests/worker-smoke.mjs:402, 661, 706`) checks `packages/userscript-hud/dist/gemini-bridge.user.js` and `packages/local-cli/dist/cli.mjs` without calling `ensureBuiltBundle`, so running `npm run test:smoke` on a fresh checkout requires `npm run build` first (not triggered by `bridge-checks.yml`, which only runs `npm test`).

---

## 4. Recommended Grouping for Later Execution

When ready to address these problems, they group naturally into 3 independent tracks:

1. **Track 1 — Patcher Correctness (High Priority, Small & Self-Contained):**
   - **Problem A** (`searchReplace.ts:119` overlapping matches)
   - **Problem B** (`unifiedDiff.ts:328` EOF newline on pure deletion & empty-file additions)
2. **Track 2 — Release / Rollout Policy Decision (High/Medium Priority, Requires Maintainer Choice):**
   - **Problem C** (root `gemini-bridge.user.js` 1-release migration bridge vs. explicit manual reinstall cutover)
   - **Problem D** (strict 1-release `POST /graphql` BranchHead-only compatibility shim vs. coordinated cutover)
3. **Track 3 — Worker Hot-Path Performance & DRY Cleanup (Medium/Low Priority):**
   - **Problem E** (precompiled `.bridge.json` `ignoreGlobs` in `repoConfig.ts` & `mixerTarScan.ts`)
   - **Problem F & G** (pre-trimmed line scans in `searchReplace.ts` & `unifiedDiff.ts`, skip redundant `±50` re-scan)
   - **Problem H** (deduplicate `formatRateLimitMessage` / `formatCiRateLimitMessage`)
   - **Problem I** (compose `bridgeChecksWorkflowPrJob.ts` & dispatch jobs from shared step builders + parity test)
   - *(Optional)* `ts-loader.mjs` `ensureBuiltBundle` mtime freshness check (Residual from #1)
