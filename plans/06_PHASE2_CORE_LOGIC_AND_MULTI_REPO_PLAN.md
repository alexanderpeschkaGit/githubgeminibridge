# Phase 2 — Fix Core Logic & Multi-Repo Generality (Batched Execution Plan)

## Execution Metadata

- **Plan ID:** `plan-20261213112311-kupw`
- **Artifact Path (SSOT):** `.tmp/plans/plan-20261213112311-kupw.md` (mirrored to `plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md`)
- **Base SHA:** `untracked-snapshot (no .git in workspace; current BRIDGE_VERSION = 3.5.5)`
- **Recommended Workflow:** `#exec-wave` (or sequential `#exec plan-20261213112311-kupw <N>` batch-by-batch)
- **Recommended Execution Model:** `HYBRID (FLASH + PRO)`
- **Flash-Only Viability:** `NO` (Batches 1, 2, and 7 require `PRO`: `.bridge.json` multi-endpoint Worker config loader & ReDoS-safe glob matching, ambiguous-match rejection + unified-diff applier across V1/V2/CLI/HUD patchers, and final Red-Team invariant review)
- **Complexity Assessment:** Combined `8/10` across Edge Worker, Userscript HUD, Local CLI, and Shared Contracts; sliced into **6 bounded implementation batches (Scores 5–7)** + **1 mandatory final review batch (Score 8)**.

---

## Pre-Plan `/review` Verdict (Is Phase 2 Still a Good Idea?)

**Verdict: YES — all 4 Phase 2 pillars target real bugs or multi-repo blockers confirmed on disk**, with four architectural guardrails incorporated directly into this plan:

1. **Per-repo `.bridge.json` (High Value — Multi-Repo Blocker):** `packages/edge-worker/src/modules/merger.ts:28-36` currently blocks root `package.json`, `server.mjs`, `dist/`, and bridge preview scripts on *every* repository merged via `/api/merge`, while `releaseStatus.ts:26-27`, `ciChecks.ts:44-45`, and `mixRequestHelpers.ts:15` hardcode `'main'` and bridge workflow filenames.
   - *Guardrail:* Never compile untrusted raw regexes from `.bridge.json` (ReDoS risk); use bounded safe glob patterns + cap file size (`<= 16 KB`) and array counts (`<= 50`). Ship a root `.bridge.json` in this repo so self-hosting retains all 7 merge guards, while other repos opt in cleanly. Parse `.bridge.json` inline inside the 1-subrequest tarball stream in `mixerTarScan.ts` (0 extra subrequests).
2. **Safer Patching & Undo (High Value — 3 Real Data-Integrity Bugs + 1 Feature):**
   - `searchReplace.ts:79-125` silently replaces only the *first* match across all 3 tiers when a search snippet matches multiple times. *Guardrail:* Throw a typed `AmbiguousSearchMatchError` (with 1-based match line numbers) and bypass `isAlreadyAppliedReplacement` in `patchInMemory.ts:192-199` so ambiguous blocks never collapse into `NO_CHANGES_NEEDED`.
   - Unified-diff (`@@ -a,b +c,d @@`) hunk support fills a real gap (V1 `diff` only parses `<<<<<<<`), while keeping V2 `blocks` as the primary format. *Guardrail:* Enforce context validation, ambiguity rejection, and `checkPlaceholderErrors` on all added lines.
   - `hudApplyPatch.ts:422` wipes *all* non-`revision-pending` patches from `harvestedPatches` even during focused single-patch apply (and fails to remove a focused `revision-pending` patch).
   - `history.ts:253-350` already implements forward tree-snapshot revert commits as a protected-branch fallback — exposing an opt-in `preferredMode: 'revert_commit'` skips the destructive `force: true` ref-move cleanly. Meanwhile `hudCiChecksDom.ts:322-338` (`syncCiBranchOidIfMoved`) currently updates HUD OIDs after `prettier --write` without updating `applyHistoryStore`, causing the next Undo (`↩`) to fail with `GIT_CONFLICT`.
3. **Webhook PR Targeting & Model Defaults (Critical Bug Fix):**
   - `webhookHandler.ts:138` reads `payload.pull_request?.head?.ref`, which is always `undefined` on GitHub `issue_comment` events for PRs (GitHub populates `payload.issue.pull_request` instead), causing `@gemini` PR comments to commit straight onto `main`! *Guardrail:* Construct the PR API URL strictly from validated `owner`/`repo` + integer `payload.issue.number` (zero SSRF from `payload.issue.pull_request.url`), and refuse fork PRs / closed PRs cleanly.
   - `webhookHandler.ts:172`, `localRunner.ts:58`, and `cli.ts:81` still default to deprecated `gemini-2.0-flash`. Centralize `DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash'` in `shared/hybridTypes.ts` (overridable via `env.GEMINI_MODEL` / `--model`).
4. **Throttle DOM Harvesting (High Value — Performance & Jank):**
   - `harvester.ts:302-325` runs `scanDOM()` on `requestAnimationFrame` (~16ms) and observes `document.documentElement` with `{ childList: true, subtree: true, characterData: true }`, triggering full DOM queries and code-block re-parsing on every streamed token and every HUD mutation.
   - *Guardrail:* Extract `harvesterThrottle.ts` (< 140 lines) with ~300ms trailing debounce, narrowed transcript/main container observation (excluding `#gemini-edge-hud-root`, with SPA disconnect re-attach and `document.body` fallback so Canvas panels & DOM-shim tests remain intact), unchanged-block text caching, active-streaming deferral with trailing flush, and immediate `rescan()` flush for tests.

---

## Batch Roadmap & Optimal Model Matrix

| Batch | Focus | Complexity & Optimal Model | Depends On | Can Run In Parallel With |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 1** | Per-Repo Config (`.bridge.json` Schema, ReDoS-Safe Glob Loader, Root `.bridge.json`) & Worker Wiring (`merger.ts`, `releaseStatus.ts`, `ciChecks.ts`, `mixer.ts`, `mixerTarScan.ts`, `mixerTarFilters.ts`, `scripts/merge-release.mjs`) | **7/10 — `PRO`** (`pro` / Argon Medium–High) | Independent | Batch 2, Batch 5, Batch 6 |
| **Batch 2** | Safer Patching Engine: Reject Ambiguous `SEARCH/REPLACE` (> 1 match) + Optional Unified-Diff (`@@ -a,b +c,d @@`) Hunk Support (`searchReplace.ts`, `unifiedDiff.ts`, `patchInMemory.ts`, `v1PatchAdapter.ts`, `shared/types.ts`, `shared/patchPayloadParser.ts`, `patchParser.ts`) | **7/10 — `PRO`** (`pro` / Argon Medium–High) | Independent | Batch 1, Batch 5, Batch 6 |
| **Batch 3** | Focused Apply Queue Fix (`hudApplyPatch.ts`) + Non-Destructive `revert_commit` Undo Mode (`history.ts`, `shared/types.ts`, `types.ts`, `storage.ts`, `hudDomTree.ts`, `hudHistoryAction.ts`) | **6/10 — `FLASH`** (`flash` + `#flash`) | Batch 2 *(shares `shared/types.ts`)* | Batch 1, Batch 5, Batch 6 |
| **Batch 4** | Prettier Auto-Format `applyHistoryStore` Sync (`applyHistoryStore.ts`, `hudCiChecksDom.ts`, `hudCiChecks.ts`, `hudHistoryAction.ts`) | **5/10 — `FLASH`** (`flash` + `#flash`) | Batch 3 | Batch 5, Batch 6 |
| **Batch 5** | Fix Webhook PR `issue_comment` Branch Targeting (SSRF-Safe `/pulls/{number}` Lookup + Fork/Closed Guards) & Current Model Default (`DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash'`) | **5/10 — `FLASH`** (`flash` + `#flash`) | Independent | Batch 1, Batch 2, Batch 3, Batch 4, Batch 6 |
| **Batch 6** | Throttle DOM Harvesting: ~300ms Debounce, Scoped Chat Transcript Observer (HUD-Root Exclusion + SPA Re-Attach), Skip Full Re-Hashing While Streaming (`harvesterThrottle.ts`, `harvester.ts`) | **6/10 — `FLASH`** (`flash` + `#flash`) | Independent | Batch 1, Batch 2, Batch 3, Batch 4, Batch 5 |
| **Batch 7** | **Final Logic, Multi-Repo, Invariant & Full Regression Review (`#review`) + Docs/Rules Sync** | **8/10 — `PRO`** (`pro` / Argon High — Red-Team Reviewer) | Batches 1–6 | — |

> [!IMPORTANT] **Operational Rule (Always Prompt Next Task + Optimal Model)**
> After completing **every** batch (1 through 6), the executing agent MUST stop after its batch gate passes and output:
> 1. Batch completion status & modified file list (Combo Anti-Phantom Diff Audit).
> 2. The exact **Next Task Prompt** from the batch below, naming the **optimal model** to select before running it.
> Never skip Batch 7 (`#review`), and never run Hard-Stop commands (`git push`, `npx wrangler deploy`) without explicit user approval.

---

## Kickoff Prompt — Start Batch 1

> **Optimal Model to Execute Batch 1:** **`PRO` (`pro` / Argon Medium–High)** — Score 7/10, designs the `.bridge.json` schema, ReDoS-safe glob matcher, isolate-cached GitHub loader, and multi-endpoint Edge Worker integration across `/api/merge`, `/api/mix`, `/api/release-status`, and `/api/ci-checks`.
>
> **Copy-paste prompt for Batch 1:**
> ```text
> #exec plan-20261213112311-kupw 1
> Execute Batch 1 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
> Scope: Introduce optional per-repo .bridge.json (forbiddenMergePaths, defaultBranch, releaseWorkflow, ciWorkflow, ignoreGlobs), create root .bridge.json for this repo, add packages/edge-worker/src/utils/repoConfig.ts with ReDoS-safe glob matching and bounded parsing, scope FORBIDDEN_MERGE_PATTERNS strictly to repos opting in via .bridge.json, wire merger.ts / releaseStatus.ts / ciChecks.ts / mixerTarScan.ts / scripts/merge-release.mjs, and update regression tests.
> Follow Single-Action Protocol (no chained shell commands) and enforce the < 500-line file law.
> Run the Batch 1 verification gate sequentially. When green, summarize changes and output the exact Next Task Prompt and optimal model for Batch 2.
> ```

---

## 1. Architecture & Logic (7 Batches)

### Batch 1 — Per-Repo Configuration (`.bridge.json`) & Multi-Repo Worker Generality
`[Score: 7/10 | Tier: PRO | Depends on: Independent]`

- **Preflight Findings:**
  - `packages/edge-worker/src/modules/merger.ts:28-36` hardcodes 7 bridge-specific `FORBIDDEN_MERGE_PATTERNS` globally (`server.mjs`, `^package\.json$`, `dist/`, `gemini-bridge.user.js`, `public/assets/aistudio/`, `scripts/dev-server`, `scripts/hud-preview-entry.mjs`), blocking normal repos from merging root `package.json` or `dist/` changes.
  - `packages/edge-worker/src/modules/releaseStatus.ts:26-27` and `ciChecks.ts:44-45` hardcode `DEFAULT_BRANCH = 'main'`, `DEFAULT_WORKFLOW_FILE = 'release-and-deploy.yml'`, and `DEFAULT_CI_WORKFLOW_FILE = 'bridge-checks.yml'`.
  - `packages/edge-worker/src/modules/mixerTarFilters.ts:91,234` hardcodes bridge-specific ignore rules, whereas custom repo ignore globs should be configurable via `.bridge.json` (`ignoreGlobs`) in addition to `.repomixignore`.
  - `scripts/merge-release.mjs:23-31` duplicates the 7 forbidden patterns locally.
- **Implementation Logic:**
  1. Create root `.bridge.json` for this bridge repository:
     ```json
     {
       "defaultBranch": "main",
       "releaseWorkflow": "release-and-deploy.yml",
       "ciWorkflow": "bridge-checks.yml",
       "forbiddenMergePaths": [
         "server.mjs",
         "**/server.mjs",
         "/package.json",
         "dist/**",
         "**/dist/**",
         "/gemini-bridge.user.js",
         "/public/assets/aistudio/**",
         "/scripts/dev-server*",
         "/scripts/hud-preview-entry.mjs"
       ],
       "ignoreGlobs": [
         "public/assets/aistudio/",
         "gemini-bridge.user.js"
       ]
     }
     ```
  2. Create `packages/edge-worker/src/utils/repoConfig.ts` (< 220 lines, Pure Web APIs only):
     - Define `BridgeRepoConfig`:
       ```ts
       export interface BridgeRepoConfig {
         defaultBranch?: string;
         releaseWorkflow?: string;
         ciWorkflow?: string;
         forbiddenMergePaths?: string[];
         ignoreGlobs?: string[];
       }
       ```
     - Enforce strict validation & bounds: reject files `> 16_384` bytes; cap `forbiddenMergePaths` and `ignoreGlobs` to max 50 non-empty strings (each `<= 200` chars); validate `defaultBranch` with `isValidBranchName`, and `releaseWorkflow`/`ciWorkflow` with `/^[a-zA-Z0-9._-]+\.ya?ml$/`.
     - Export `parseBridgeRepoConfig(rawJson: string): { ok: true; config: BridgeRepoConfig } | { ok: false; error: string }`.
     - Export `matchesBridgePathPattern(normalizedPath: string, pattern: string): boolean` using safe segment/glob matching (supports leading `/` root-anchor, trailing `/` directory prefix, `**`, `*`, `?` — **zero** arbitrary user regexes / zero catastrophic backtracking).
     - Export `fetchRepoBridgeConfig(owner, repo, ref, githubToken, options?)` using `githubRestFetch` against `GET /repos/{owner}/{repo}/contents/.bridge.json?ref=...` (`Accept: application/vnd.github.raw+json`) with a lightweight in-memory isolate cache (60s TTL, max 64 entries, keyed by `owner/repo@ref`, clearable via `clearRepoBridgeConfigCache()` for deterministic tests):
       - HTTP `404` -> `{ found: false, config: {} }` (repo did not opt in).
       - HTTP `200` with valid JSON -> `{ found: true, config }`.
       - HTTP `200` with invalid JSON/schema -> `{ found: true, config: {}, parseError: '...' }`.
       - Network / `403` / `5xx` -> `{ found: false, config: {}, fetchError: '...' }` (non-fatal for polling endpoints; documented behavior in merger).
  3. Update `packages/edge-worker/src/modules/merger.ts` (438L -> ~445L):
     - Change `findForbiddenMergeFiles(files, forbiddenPatterns?: readonly (string | RegExp)[])`:
       - When `forbiddenPatterns` is omitted or empty (`[]`), return `[]` (**opt-in only!**).
       - Support both glob strings (via `matchesBridgePathPattern`) and `RegExp` (for direct caller compatibility).
     - Keep `BRIDGE_SELF_FORBIDDEN_MERGE_PATTERNS` (or deprecated alias `FORBIDDEN_MERGE_PATTERNS` pointing to the default list only if explicitly passed, **never** applied implicitly inside `handleMergeRequest`!).
     - In `handleMergeRequest`, load `.bridge.json` from `baseBranch` in parallel with the compare request (`Promise.all`):
       - If `.bridge.json` exists and has `parseError`, return `{ status: 'PREFLIGHT_FAILED', errorMessage: 'Invalid .bridge.json on base branch: ...' }` so a malformed config never silently disables merge guards.
       - Apply `findForbiddenMergeFiles(files, repoConfig.forbiddenMergePaths)` — repos without `.bridge.json` get `[]` and can merge `package.json`, `server.mjs`, `dist/`, etc. freely!
  4. Update `packages/edge-worker/src/modules/releaseStatus.ts` (405L -> ~420L) and `packages/edge-worker/src/modules/ciChecks.ts` (343L -> ~365L):
     - Only fetch `.bridge.json` when caller omitted `req.branch` or `req.workflowFile` (avoids unnecessary subrequests when the HUD passes explicit values!).
     - Resolve defaults in order: explicit `req.branch` > `repoConfig.defaultBranch` > `'main'`, and explicit `req.workflowFile` > `repoConfig.releaseWorkflow` (or `repoConfig.ciWorkflow`) > built-in fallback.
  5. Update `packages/edge-worker/src/modules/mixerTarScan.ts` (335L -> ~360L) and `packages/edge-worker/src/modules/mixerTarFilters.ts` (295L -> ~295L):
     - In `mixerTarScan.ts`: recognize `.bridge.json` during the single-pass tar stream (0 extra subrequests!). Parse `ignoreGlobs` via `parseBridgeRepoConfig(content)` and push them into `dynamicIgnorePatterns`, retroactively filtering already-collected `files`/`fileTreeEntries`/`relatedTestCandidates` (identical to `.repomixignore*`, unless `explicitlyIncluded` via `includeFiles`). Keep `.bridge.json` itself included when matching selection filters.
     - Keep `GENERATED_BUNDLE` (`gemini-bridge.user.js`) and `public/assets/aistudio/` behavior clearly documented/tested so existing `test-mix-extra-files.mjs` / `test-mix-scope-modes.mjs` contracts stay intentional; ensure `.bridge.json` `ignoreGlobs` work for *any* arbitrary repo glob!
  6. Update `scripts/merge-release.mjs`: read root `.bridge.json` `forbiddenMergePaths` (falling back to built-in `FORBIDDEN` if missing) so local CLI release merges share the exact same SSOT as `/api/merge`.
  7. Update/add regression tests in `test-branch-merge.mjs`, `test-release-status.mjs`, `test-ci-checks.mjs`, and `test-mix-scope-modes.mjs`:
     - Verify a repo **without** `.bridge.json` merges `package.json` & `server.mjs` cleanly.
     - Verify a repo **with** `.bridge.json` (including root `.bridge.json` parsed from disk) blocks all configured forbidden paths (including renames) and rejects malformed `.bridge.json`.
     - Verify `.bridge.json` `defaultBranch`, `releaseWorkflow`, `ciWorkflow`, and `ignoreGlobs` work end-to-end with zero ReDoS and zero extra subrequests during `/api/mix`.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `node scripts/patches_and_tests/test-branch-merge.mjs`
  3. `node scripts/patches_and_tests/test-release-status.mjs`
  4. `node scripts/patches_and_tests/test-ci-checks.mjs`
  5. `node scripts/patches_and_tests/test-mix-scope-modes.mjs`
  6. `node scripts/patches_and_tests/test-mix-extra-files.mjs`
- **Next Task Prompt (output after Batch 1 passes):**
  > **Optimal Model for Batch 2:** **`PRO` (`pro` / Argon Medium–High)** — Score 7/10, modifies core in-memory patching semantics (`searchReplace.ts`, new `unifiedDiff.ts`, `patchInMemory.ts`, `v1PatchAdapter.ts`, `shared/types.ts`, `shared/patchPayloadParser.ts`, and HUD `patchParser.ts`).
  > ```text
  > #exec plan-20261213112311-kupw 2
  > Execute Batch 2 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Scope: Reject ambiguous SEARCH/REPLACE blocks matching more than once across all 3 tiers (with AmbiguousSearchMatchError carrying 1-based line numbers and bypassing idempotency shortcut), add optional unified-diff (@@ -a,b +c,d @@) hunk support via packages/edge-worker/src/modules/unifiedDiff.ts across V2 patchInMemory.ts, V1 v1PatchAdapter.ts, shared/types.ts, shared/patchPayloadParser.ts, and HUD patchParser.ts, and add comprehensive unit tests.
  > Follow Single-Action Protocol and < 500-line law. Run Batch 2 gates sequentially, then output the Next Task Prompt and optimal model for Batch 3.
  > ```

---

### Batch 2 — Safer Patching Engine: Ambiguous Match Rejection & Unified-Diff Hunk Support
`[Score: 7/10 | Tier: PRO | Depends on: Independent]`

- **Preflight Findings:**
  - `packages/edge-worker/src/modules/searchReplace.ts:79-125` uses `original.includes(search)` + `.replace(...)` in Tiers 1 & 2 and stops at the first `break` in Tier 3, silently patching only the first occurrence when `search` appears multiple times in a file.
  - `packages/edge-worker/src/modules/patchInMemory.ts:190-199` catches *any* error from `applySearchReplace` and runs `isAlreadyAppliedReplacement(currentContent, block.replace)`. If an ambiguous block throws, it MUST NOT fall into that idempotency shortcut.
  - `shared/types.ts:126-131` (`FilePatchOperation`) only accepts `blocks` or `fullContent`; `v1PatchAdapter.ts:39-43` and `packages/userscript-hud/src/dom/patchParser.ts:8-10` only recognize `<<<<<<<`/`=======`/`>>>>>>>` blocks, ignoring standard unified diffs (`@@ -a,b +c,d @@`).
- **Implementation Logic:**
  1. Update `packages/edge-worker/src/modules/searchReplace.ts` (130L -> ~200L):
     - Export `AmbiguousSearchMatchError extends Error` with `readonly matchCount: number` and `readonly matchLines: number[]` (1-based line numbers).
     - Helper `findAllSubstringLines(haystack: string, needle: string): number[]` (non-overlapping `indexOf` scan; converts char offsets to 1-based line numbers).
     - Tier 1 (exact match): count matches; if `> 1`, throw `new AmbiguousSearchMatchError(...)` citing exact lines (e.g. `Ambiguous search block in "${filePath}": matched 3 times (lines 12, 44, 78). Include more surrounding context lines to make the match unique.`). If `=== 1`, apply exact replacement.
     - Tier 2 (CRLF->LF normalized match): count matches on `normOriginal`; if `> 1`, throw `AmbiguousSearchMatchError`. If `=== 1`, apply replacement preserving CRLF.
     - Tier 3 (trimmed line-by-line match): scan the entire file collecting *all* `matchStart` indices (do not `break` on the first match!). If `matches.length > 1`, throw `AmbiguousSearchMatchError` with 1-based lines (`idx + 1`). If `matches.length === 1`, apply replacement preserving CRLF.
  2. Create `packages/edge-worker/src/modules/unifiedDiff.ts` (< 220 lines, Pure Web APIs only):
     - Export `isUnifiedDiff(text: string): boolean` (detects valid `@@ -a(,b)? +c(,d)? @@` hunk headers with at least one `-`/`+`/` ` hunk body line).
     - Export `parseUnifiedDiffHunks(diffText: string): UnifiedDiffHunk[]` parsing standard git/GNU unified diffs (stripping optional `diff --git`, `index`, `--- a/...`, `+++ b/...` headers, handling `\ No newline at end of file`).
     - Export `applyUnifiedDiff(original: string, diffText: string, filePath?: string): string`:
       - Preserves original CRLF vs LF line endings.
       - Validates each hunk's context (` `) and deletion (`-`) lines against `original`, checking the stated `oldStart` line first, then searching within a bounded offset window (and full-file fallback if shifted by earlier edits) — **rejecting ambiguous hunk matches (> 1 candidate positions)** with `AmbiguousSearchMatchError`!
       - Throws clear, actionable errors with hunk index & line info on mismatch.
  3. Update `shared/types.ts` (435L -> ~442L) & `shared/patchPayloadParser.ts` (143L -> ~155L):
     - Add optional `unifiedDiff?: string` to `FilePatchOperation` (`action: 'modify'`).
     - Update `isValidPatchOperation` in `shared/patchPayloadParser.ts` so `action === 'modify'` accepts non-empty `blocks`, `typeof fullContent === 'string'`, OR non-empty `typeof unifiedDiff === 'string'` containing `@@ `.
  4. Update `packages/edge-worker/src/modules/patchInMemory.ts` (286L -> ~340L):
     - In `blocks` loop `catch`: if `err instanceof AmbiguousSearchMatchError`, **skip** `isAlreadyAppliedReplacement` and emit a `SEARCH_REPLACE` `LinterError` with `line: err.matchLines[0]`, `actualLineStart: err.matchLines[0]`, `blockIndex`, `blockCount`, `codeSnippet`, and the exact disambiguation message.
     - Support `typeof op.unifiedDiff === 'string' && op.unifiedDiff.trim().length > 0` on `action === 'modify'`: validate all `+` lines via `checkPlaceholderErrors`, apply `applyUnifiedDiff(currentContent, op.unifiedDiff, op.path)`, validate final content via `checkPlaceholderErrors`, and map errors (including `AmbiguousSearchMatchError`) to `stage: 'SEARCH_REPLACE'` `LinterError`s.
  5. Update `packages/edge-worker/src/modules/v1PatchAdapter.ts` (118L -> ~145L):
     - Update `fileChangeNeedsExistingContent` and `resolveFileContent` to detect and apply unified diffs when `fileInput.diff` (or `content`) contains unified-diff hunks (`isUnifiedDiff(...)`) and no `<<<<<<<` blocks are present, running `validateNoPlaceholders` before and after.
  6. Update `packages/userscript-hud/src/dom/patchParser.ts` (157L -> ~215L):
     - Add `isUnifiedDiffBlock(text)` and support harvesting fenced unified-diff code blocks (e.g. ```` ```diff ```` with `--- a/path` / `+++ b/path` and `@@ -a,b +c,d @@`) into V2 `FilePatchOperation`s with `unifiedDiff` (splitting multi-file git diffs cleanly by `--- ` / `+++ ` headers, requiring at least one complete hunk so streaming partial diffs aren't harvested prematurely).
  7. Update/extend `scripts/patches_and_tests/test-patch-idempotence.mjs` & `test-self-healing-diagnostics.mjs`:
     - Test ambiguous exact, LF-normalized, and trimmed-line matches all fail with `PREFLIGHT_FAILED` (never silently replace first occurrence and never collapse into `NO_CHANGES_NEEDED`).
     - Test single-file and multi-hunk `unifiedDiff` in V2 `applyPatchesInMemory`, V1 `resolveFileContent`, `parseV2PatchPayloadFromCode`, and HUD `convertLegacyBlocksToV2Payload` (including shifted-line hunks, ambiguous hunks, CRLF preservation, and LLM placeholder rejection inside `+` lines).
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `npm --prefix packages/userscript-hud run typecheck`
  3. `npm --prefix packages/local-cli run typecheck`
  4. `node scripts/patches_and_tests/test-patch-idempotence.mjs`
  5. `node scripts/patches_and_tests/test-self-healing-diagnostics.mjs`
  6. `node scripts/patches_and_tests/test-harvest-dedupe.mjs`
- **Next Task Prompt (output after Batch 2 passes):**
  > **Optimal Model for Batch 3:** **`FLASH` (`flash` + `#flash`)** — Score 6/10, bounded surgical fix in `hudApplyPatch.ts` plus clean opt-in `preferredMode: 'revert_commit'` wiring across `history.ts`, `shared/types.ts`, and HUD Undo controls.
  > ```text
  > #exec plan-20261213112311-kupw 3
  > Execute Batch 3 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Scope: Fix hudApplyPatch.ts:422 so focused single-patch apply removes only the committed focusedPatch.id (and clears its revision-pending record) without wiping other queued patches, add optional preferredMode ('ref_move' | 'revert_commit') to WorkerHistoryRequest & history.ts so Undo can run in non-destructive git revert commit mode without force-pushing, and add a compact persisted HUD Undo Mode toggle.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 3 gates sequentially, then output the Next Task Prompt and optimal model for Batch 4.
  > ```

---

### Batch 3 — Focused Apply Queue Fix & Non-Destructive `revert_commit` Undo Mode
`[Score: 6/10 | Tier: FLASH | Depends on: Batch 2]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/ui/hudApplyPatch.ts:422` unconditionally executes:
    `deps.state.harvestedPatches = deps.state.harvestedPatches.filter((p) => p.reviewStatus === 'revision-pending');`
    When `runHolisticQueuePatch({ dryRun: false, isFocused: true, focusedPatch })` commits a single focused patch, it **wipes every other active patch in the queue** — and if `focusedPatch` itself was parked as `revision-pending`, it **fails to remove `focusedPatch`**!
  - `packages/edge-worker/src/modules/history.ts:215-251` always attempts `PATCH /git/refs` with `force: true` on `undo` first, and only falls back to creating a non-destructive forward tree-snapshot revert commit (lines 253–350) when GitHub rejects the force-push. Teams wanting clean linear history (or avoiding force-push notifications/reflog churn on unprotected feature branches) cannot opt into non-destructive revert commits.
- **Implementation Logic:**
  1. Fix `packages/userscript-hud/src/ui/hudApplyPatch.ts` (465L -> ~475L — stay strictly `< 500` lines!):
     - At line 422 (when `workerRes.status === 'COMMITTED' || workerRes.status === 'NO_CHANGES_NEEDED'`):
       - If `focusedPatch` is present:
         - Remove **only** `focusedPatch.id`: `deps.state.harvestedPatches = removeHarvestedPatch(deps.state.harvestedPatches, focusedPatch.id);`
         - Best-effort clear any persisted `revision-pending` record for `focusedPatch.id` via `restoreRevisionPending(focusedPatch.id, buildHudReviewScope(deps.config))` so reloading doesn't re-park the already-committed patch.
       - Otherwise (non-focused Apply All): keep `deps.state.harvestedPatches = deps.state.harvestedPatches.filter((p) => p.reviewStatus === 'revision-pending');`.
  2. Update `shared/types.ts` (442L -> ~446L):
     - Add optional `preferredMode?: WorkerHistoryMode;` (`'ref_move' | 'revert_commit'`) to `WorkerHistoryRequest`.
  3. Update `packages/edge-worker/src/modules/history.ts` (404L -> ~420L):
     - Validate `req.preferredMode` when provided (`'ref_move'` or `'revert_commit'`; reject invalid strings with `VALIDATION_FAILED`).
     - When `req.preferredMode !== 'revert_commit'`, run the existing primary `PATCH /git/refs` (`force: direction === 'undo'`) + fallback flow.
     - When `req.preferredMode === 'revert_commit'`, **skip** the destructive `PATCH /git/refs` (`force: true`) step completely and proceed directly to the forward tree-snapshot revert/reapply commit (lines 253–350) with fast-forward `force: false` ref update! Adjust fallback commit body slightly when requested explicitly (`(${direction} revert commit)` vs `(${direction} fallback)`).
  4. Update HUD Undo Mode preference & compact UI:
     - `packages/userscript-hud/src/types.ts` (152L -> ~154L): add `undoMode?: WorkerHistoryMode;` to `HudConfig` (default `'ref_move'` for backward compatibility, or `'revert_commit'` when toggled on).
     - `packages/userscript-hud/src/services/storage.ts` (395L -> ~406L): default `undoMode: 'ref_move'`, persist under `'undo_mode'`.
     - `packages/userscript-hud/src/ui/hudDomTree.ts` (241L -> ~258L) & `hudStylesAndDom.ts` (436L -> ~440L) & `hudConfigBindings.ts`: add a compact icon/pill button or checkbox next to `↩`/`↪` (e.g. `🛡️` toggle button `undoModeBtn` toggling between `Safe Revert` (`revert_commit`) and `Fast Reset` (`ref_move`), updating `aria-pressed` & tooltip cleanly without expanding the panel width).
     - `packages/userscript-hud/src/ui/hudHistoryAction.ts` (225L -> ~242L): pass `preferredMode: config.undoMode || 'ref_move'` in `requestStep(...)` and reflect active mode in the `undoApplyBtn` tooltip (`Undo via revert commit` vs `Undo via ref reset`).
  5. Extend `scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs` & `test-hud-canvas-and-review.mjs`:
     - Verify `runHolisticQueuePatch({ dryRun: false, isFocused: true, focusedPatch })` with 3 patches in queue removes **only** `focusedPatch`, leaving the other 2 untouched (and removes `focusedPatch` even if it was `revision-pending`).
     - Verify `handleHistoryRequest({ ..., preferredMode: 'revert_commit' })` makes **zero** `force: true` `PATCH /git/refs` calls and directly creates a forward revert commit (`mode: 'revert_commit'`).
     - Verify HUD `undoMode` persistence and `preferredMode` forwarding in `executeHudHistoryStep`.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `npm --prefix packages/userscript-hud run typecheck`
  3. `node scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`
  4. `node scripts/patches_and_tests/test-hud-canvas-and-review.mjs`
- **Next Task Prompt (output after Batch 3 passes):**
  > **Optimal Model for Batch 4:** **`FLASH` (`flash` + `#flash`)** — Score 5/10, tightly scoped sync between `hudCiChecksDom.ts` / `hudCiChecks.ts` and `applyHistoryStore.ts` when Prettier pushes an auto-format commit.
  > ```text
  > #exec plan-20261213112311-kupw 4
  > Execute Batch 4 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Scope: Sync applyHistoryStore whenever CI Prettier (--write) pushes an auto-format commit in hudCiChecksDom.ts / hudCiChecks.ts so subsequent Undo (↩) works cleanly without GIT_CONFLICT, and refresh HUD Undo/Redo button state immediately.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 4 gates sequentially, then output the Next Task Prompt and optimal model for Batch 5.
  > ```

---

### Batch 4 — Sync `applyHistoryStore` When Prettier Pushes a Commit
`[Score: 5/10 | Tier: FLASH | Depends on: Batch 3]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/ui/hudCiChecks.ts:245-259` detects when GitHub Actions `prettier --write` advances the branch HEAD (`latestBranchHeadOid !== currentOid`) and calls `syncBranchOidIfMoved(branch, newOid)` -> `syncCiBranchOidIfMoved(...)` (`hudCiChecksDom.ts:322-338`).
  - `syncCiBranchOidIfMoved` updates `state.headOid`/`state.targetHeadOid`, **but never updates `applyHistoryStore`**. Because `applyHistoryStore` retains the pre-Prettier `headOid`, clicking Undo (`↩`) immediately sends the stale `expectedHeadOid` to `/api/history` and fails with `GIT_CONFLICT` ("Branch moved externally").
- **Implementation Logic:**
  1. Update `packages/userscript-hud/src/services/applyHistoryStore.ts` (308L -> ~355L):
     - Export `syncExternalCommitInHistory(scopeKey: string, input: { previousOid?: string; newOid: string; commitMessage?: string; nowMs?: number }): ScopedApplyHistory | null`:
       - Loads existing scope for `scopeKey`. If no scope exists (user has no undo/redo history on this branch) or `newOid` is invalid / already equals `existing.headOid`, return `null` (never fabricate undo history for unapplied branches).
       - If `previousOid` is valid and equals `existing.headOid` (contiguous Prettier commit directly on top of our last HUD apply/undo/redo): append a linked `ApplyHistoryEntry` (`beforeOid: existing.headOid`, `afterOid: newOid`, `commitMessage: input.commitMessage || 'style: prettier auto-format (CI)'`), update `headOid = newOid`, clear `redoStack`, and persist. Now Undo (`↩`) cleanly reverts Prettier first, and a second Undo reverts the user's patch!
       - If `previousOid` is omitted or differs slightly while `existing.headOid !== newOid` (e.g. multiple commits during CI): only record/advance when `previousOid === existing.headOid` (preserving conflict safety against unrelated external pushes!).
  2. Update `packages/userscript-hud/src/ui/hudCiChecksDom.ts` (351L -> ~375L) & `packages/userscript-hud/src/ui/hudCiChecks.ts` (445L -> ~455L):
     - Pass `previousOid` (the pre-move `currentOid` / `baselineBranchHeadOid`) and commit reason (e.g. `'style: prettier auto-format (CI)'`) into `syncCiBranchOidIfMoved`.
     - Inside `syncCiBranchOidIfMoved`, compute `scopeKey = buildConfigHistoryScopeKey(config, branch)` and call `syncExternalCommitInHistory(scopeKey, { previousOid, newOid, commitMessage })` before calling `updateState({})` (which re-renders and refreshes Undo/Redo buttons via `syncHistoryButtons`).
  3. Extend `scripts/patches_and_tests/test-ci-checks.mjs` & `test-apply-undo-redo-and-startup-update.mjs`:
     - Test that after a HUD apply (`A -> B`) followed by CI Prettier advancing HEAD (`B -> C`), `applyHistoryStore` updates `headOid` to `C` with top undo entry `B -> C` and second undo entry `A -> B`, so Undo sends `expectedHeadOid: C` (no `GIT_CONFLICT`).
     - Test that an unrelated external move (`X -> Y` when `scope.headOid === B`) does **not** overwrite `applyHistoryStore` (conflict guard preserved).
     - Test that when no history scope exists yet, Prettier commit sync is a clean no-op.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/userscript-hud run typecheck`
  2. `node scripts/patches_and_tests/test-ci-checks.mjs`
  3. `node scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`
- **Next Task Prompt (output after Batch 4 passes):**
  > **Optimal Model for Batch 5:** **`FLASH` (`flash` + `#flash`)** — Score 5/10, cleanly isolated webhook PR branch lookup + `DEFAULT_GEMINI_MODEL` SSOT update across `shared/hybridTypes.ts`, `webhookHandler.ts`, `localRunner.ts`, and `cli.ts`.
  > ```text
  > #exec plan-20261213112311-kupw 5
  > Execute Batch 5 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Scope: Look up the PR's actual head.ref via SSRF-safe GET /repos/{owner}/{repo}/pulls/{number} when handling issue_comment events on PRs (with fork-PR and closed-PR safety guards), and update the default Gemini model in shared/hybridTypes.ts, webhookHandler.ts, localRunner.ts, and cli.ts to gemini-2.5-flash.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 5 build & test gates sequentially, then output the Next Task Prompt and optimal model for Batch 6.
  > ```

---

### Batch 5 — Fix Webhook PR `issue_comment` Targeting & Update Default Model
`[Score: 5/10 | Tier: FLASH | Depends on: Independent]`

- **Preflight Findings:**
  - `packages/edge-worker/src/modules/webhookHandler.ts:138` computes `const branch = payload.pull_request?.head?.ref || payload.repository?.default_branch || 'main';`. For GitHub `issue_comment` webhooks on a Pull Request, `payload.pull_request` is `undefined` and `payload.issue.pull_request` is present — so every `@gemini` PR comment silently commits directly onto `main`!
  - `shared/hybridTypes.ts:59-66` (`GitHubWebhookIssue`) does not type the optional `pull_request?: { url?: string; html_url?: string }` property.
  - Deprecated `gemini-2.0-flash` is hardcoded in `webhookHandler.ts:172`, `localRunner.ts:58`, `cli.ts:81`, and asserted in `test-webhook-worker.mjs:712`.
- **Implementation Logic:**
  1. Update `shared/hybridTypes.ts` (101L -> ~110L):
     - Export `export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';` as the single source of truth for webhook + local CLI defaults.
     - Add optional `pull_request?: { url?: string; html_url?: string };` to `GitHubWebhookIssue`.
  2. Update `packages/edge-worker/src/modules/webhookHandler.ts` (404L -> ~460L — keep strictly `< 500` lines, or place helper in `webhookFormat.ts` if approaching 460L!):
     - Add `resolveWebhookTargetBranch(payload, repo, githubToken)`:
       - Case 1: `payload.pull_request?.head?.ref` is present (e.g. `pull_request` / `pull_request_review_comment` event) -> validate with `isValidBranchName`, check fork safety if `payload.pull_request.head.repo?.full_name` is present, return `{ ok: true, branch }`.
       - Case 2: `payload.issue?.pull_request` is present AND `Number.isInteger(payload.issue.number) && payload.issue.number > 0` (`issue_comment` on a PR) -> **never** fetch raw `payload.issue.pull_request.url` (SSRF guard!); instead parse `owner`/`repoName` via `parseRepoOwner(repo)` + `SAFE_REPO_SEGMENT_PATTERN` and call `githubRestFetch('https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/pulls/${payload.issue.number}', { token: githubToken })`:
         - If lookup fails (`!res.ok`), return `{ ok: false, errorMessage: ... }` and post a safe error comment rather than silently falling back to `main`!
         - If `prData.state && prData.state !== 'open'`, return `{ ok: false, errorMessage: 'PR #N is not open (...); refusing to commit.' }`.
         - If `prData.head?.repo?.full_name` exists and differs (case-insensitively) from `repo`, return `{ ok: false, errorMessage: 'Fork PRs are not supported for direct webhook commits.' }`.
         - Validate `prData.head?.ref` with `isValidBranchName`; return `{ ok: true, branch: prData.head.ref }`.
       - Case 3: Plain issue (no `payload.issue?.pull_request`) -> fall back to `payload.repository?.default_branch || 'main'`.
     - Replace `'gemini-2.0-flash'` at line 172 with `DEFAULT_GEMINI_MODEL`.
  3. Update `packages/local-cli/src/localRunner.ts` (386L -> ~388L) & `packages/local-cli/src/cli.ts` (172L -> ~173L):
     - Import `DEFAULT_GEMINI_MODEL` from `../../../shared/hybridTypes` (or `../../../shared/types`) and use it as the default `model` parameter in `callGeminiForPatch` (line 58) and in `printHelp()` (`cli.ts:81`).
     - Update `.env.example:7` comment or example if helpful (keep empty value `GEMINI_MODEL=`, zero secrets).
  4. Update `scripts/patches_and_tests/test-webhook-worker.mjs` & `test-local-cli.mjs`:
     - Update line 712 assertion in `test-webhook-worker.mjs` from `gemini-2.0-flash` to `gemini-2.5-flash`.
     - Add tests for:
       1. `issue_comment` on an open same-repo PR (`payload.issue.pull_request` set) -> fetches `/repos/owner/repo/pulls/<n>`, mixes & patches `prData.head.ref` (NOT `main`!).
       2. `issue_comment` on a fork PR -> refuses cleanly without touching `main` or calling Gemini.
       3. `issue_comment` on a closed PR -> refuses cleanly without committing.
       4. `issue_comment` when `/pulls/<n>` returns 404/500 -> fails cleanly without falling back to `main`.
       5. Local CLI `--help` and default `callGeminiForPatch` target `gemini-2.5-flash` while respecting explicit `--model`.
- **Exit Gate (run sequentially — note tests import built `dist/` bundles):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `npm --prefix packages/local-cli run typecheck`
  3. `npm run build:worker`
  4. `npm run build:cli`
  5. `node scripts/patches_and_tests/test-webhook-worker.mjs`
  6. `node scripts/patches_and_tests/test-local-cli.mjs`
- **Next Task Prompt (output after Batch 5 passes):**
  > **Optimal Model for Batch 6:** **`FLASH` (`flash` + `#flash`)** — Score 6/10, cleanly decoupled DOM observer throttling & streaming skip logic in new `harvesterThrottle.ts` + `harvester.ts`.
  > ```text
  > #exec plan-20261213112311-kupw 6
  > Execute Batch 6 of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Scope: Create packages/userscript-hud/src/dom/harvesterThrottle.ts (< 140 lines) and update harvester.ts to debounce scans (~300ms trailing debounce with immediate rescan() flush), observe the chat transcript/main container instead of document.documentElement (excluding #gemini-edge-hud-root mutations and re-attaching on SPA navigation), and skip full code-block parsing/re-hashing while a response is actively streaming or unchanged.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 6 gates sequentially, then output the Next Task Prompt and optimal model for Batch 7 (Final Review).
  > ```

---

### Batch 6 — Throttle DOM Harvesting (`harvester.ts` + `harvesterThrottle.ts`)
`[Score: 6/10 | Tier: FLASH | Depends on: Independent]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/dom/harvester.ts:302-325` schedules `scanDOM()` via `requestAnimationFrame` (~16ms) and observes `document.documentElement` with `{ childList: true, subtree: true, characterData: true }`.
  - Every character streamed by Gemini/AI Studio (and every HUD panel update inside `#gemini-edge-hud-root`) fires `scanDOM()`, which runs `reattachMissingInlineButtons()`, `querySelectorAll` across the whole document, `buildPatchFromCode` (JSON parse + `djb2Hash` via `createStablePatchId`), and `processCanvasCards()`.
  - `harvester.ts` is currently `340` lines; extracting throttling/root-resolution/streaming guards into `harvesterThrottle.ts` keeps both files compact and modular.
- **Implementation Logic:**
  1. Create `packages/userscript-hud/src/dom/harvesterThrottle.ts` (< 140 lines):
     - Export `DEFAULT_HARVEST_DEBOUNCE_MS = 300`.
     - Export `TRANSCRIPT_ROOT_SELECTORS`: ordered priority list of Gemini & AI Studio chat/main containers (e.g. `chat-window`, `infinite-scroller`, `ms-autoscroll-container`, `.chat-session-content`, `main`, `[role="main"]`), falling back to `document.body` (never `document.documentElement` when `document.body` exists!). Note: prefer `main` / `[role="main"]` when Canvas panels are siblings of the transcript, or verify `resolveHarvesterObserveTarget(doc)` selects the narrowest container that holds chat turns without unnecessarily capturing unrelated chrome.
     - Export `isHudInternalMutation(records: MutationRecord[]): boolean` — returns `true` when *every* mutation record targets a node inside `#gemini-edge-hud-root` (so HUD UI updates never trigger code-block scans).
     - Export `isElementActivelyStreaming(el: HTMLElement): boolean`:
       - Checks bounded ancestor turn/response containers (never `BODY`/`HTML`) for streaming signals (`[aria-busy="true"]`, `[data-is-streaming="true"]`, `.streaming`, `.response-streaming`, `.loading-indicator`, or an active stop-generating control inside the same response container).
     - Export `createDebouncedScheduler(fn: () => void, delayMs = DEFAULT_HARVEST_DEBOUNCE_MS)` returning `{ schedule(): void; flush(): void; cancel(): void }`:
       - Debounces bursts via `setTimeout` (~300ms trailing edge — resets timer on burst, with optional max-wait ceiling e.g. `1200ms` so long streams still refresh periodically if needed, or clean trailing flush).
       - `flush()` cancels any pending timer and invokes `fn()` immediately (used by `observer.rescan()` so existing tests and manual triggers remain instantaneous!).
  2. Update `packages/userscript-hud/src/dom/harvester.ts` (340L -> ~350L):
     - Accept optional 4th parameter `options?: { debounceMs?: number }` on `startDomHarvester` (default `DEFAULT_HARVEST_DEBOUNCE_MS = 300`; existing 3-arg callers unchanged).
     - Observe `resolveHarvesterObserveTarget(document)` instead of `document.documentElement`. On `scanDOM()` / observer callbacks, if the observed root is no longer connected (`observedRoot.isConnected === false`) or a narrower transcript container has since mounted when previously observing `document.body`, seamlessly re-target `observer.disconnect(); observer.observe(nextRoot, obsOptions)`.
     - In the `MutationObserver` callback: short-circuit immediately if `isHudInternalMutation(records)`.
     - **Skip full re-hashing during active streaming & unchanged non-patch blocks:**
       - Maintain `lastInspectedText = new WeakMap<HTMLElement, string>()` for unprocessed blocks:
         - If `lastInspectedText.get(pre) === codeText` and the block wasn't a valid patch last time, return immediately (zero JSON parsing / zero hashing!).
         - If `isElementActivelyStreaming(pre)` OR if `lastInspectedText.has(pre)` and `codeText` just grew during an active burst (length increased within the debounce window), store `lastInspectedText.set(pre, codeText)`, schedule a trailing retry (`scheduler.schedule()`), and **skip** `buildPatchFromCode` / `createStablePatchId` until streaming settles! Once streaming stops (or text stabilizes on the next trailing tick), parse and hash once!
       - Also in `reattachMissingInlineButtons()`: skip `buildPatchFromCode` when `cached && cached.codeText === codeText` and both buttons exist (fast-path already checks `hasApplyBtn && hasCheckBtn`, now guard `codeText` length first before touching roots).
     - Wire `(observer as DomHarvesterObserver).rescan = () => scheduler.flush();` and override `observer.disconnect()` to also call `scheduler.cancel()` (prevents dangling timers after teardown!).
  3. Update `scripts/patches_and_tests/harvester-modules.mjs` (if it lists harvester files explicitly) and extend `scripts/patches_and_tests/test-harvest-dedupe.mjs` & `test-hud-canvas-and-review.mjs`:
     - Verify rapid mutation bursts (e.g. 20 mutations in < 50ms) coalesce into a single debounced `scanDOM` execution after ~300ms (not 20 rAF scans).
     - Verify observer attaches to the chat transcript/main container instead of `document.documentElement`, ignores mutations inside `#gemini-edge-hud-root`, and re-attaches if the transcript container is replaced.
     - Verify actively streaming blocks (`aria-busy="true"` / `data-is-streaming="true"`) skip full parsing/hashing until streaming ends, then harvest cleanly on the trailing pass without duplicates.
     - Verify `observer.disconnect()` cancels pending timers and `observer.rescan()` flushes synchronously.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/userscript-hud run typecheck`
  2. `npm run build:hud`
  3. `node scripts/patches_and_tests/test-harvest-dedupe.mjs`
  4. `node scripts/patches_and_tests/test-hud-canvas-and-review.mjs`
- **Next Task Prompt (output after Batch 6 passes):**
  > **Optimal Model for Batch 7 (Final Review):** **`PRO` (`pro` / Argon High)** — Score 8/10, Red-Team logic/security/multi-repo audit, full invariant verification, full 35+ regression + 14 smoke probe run, and architecture docs sync.
  > ```text
  > #review plan-20261213112311-kupw
  > Execute Batch 7 (Final Logic, Multi-Repo & Regression Review) of plans/06_PHASE2_CORE_LOGIC_AND_MULTI_REPO_PLAN.md (planId: plan-20261213112311-kupw).
  > Audit every Acceptance & Invariant Checklist item with exact file:line citations ([PASS | FAIL | WARNING]), verify < 500-line compliance (Probe 10), run npm run typecheck, npm run build, and npm run test:all sequentially, sync agents.md, .agents/rules/edge-worker-architecture.md, .agents/rules/userscript-shadow-hud.md, and README.md (.bridge.json docs), and report final readiness + Hard-Stop checklist before any git push or wrangler deploy.
  > ```

---

### Batch 7 (Last Step) — Final Logic, Multi-Repo, Invariant & Full Regression Review (`#review`)
`[Score: 8/10 | Tier: PRO | Depends on: Batches 1–6]`

- **Role:** Red-Team Auditor & Release Gatekeeper (`.agents/skills/review/SKILL.md` Checklist-Driven Audit Mode).
- **Audit Steps:**
  1. **Point-by-Point Invariant Audit:** Verify every item in Section 6 (Acceptance & Invariant Checklist) against disk with exact `file:line` citations and produce a `[PASS | FAIL | WARNING]` table.
  2. **Targeted Safety & Logic Scan:**
     - Confirm zero unconditional hardcoded `FORBIDDEN_MERGE_PATTERNS` enforcement for repos without `.bridge.json`, zero raw `new RegExp(untrustedString)` in `repoConfig.ts`, and valid root `.bridge.json`.
     - Confirm `applySearchReplace` rejects > 1 match in all 3 tiers and `patchInMemory.ts` never lets `AmbiguousSearchMatchError` pass via `isAlreadyAppliedReplacement`.
     - Confirm `unifiedDiff.ts` enforces ambiguity checks and LLM placeholder bans on all `+` lines.
     - Confirm `hudApplyPatch.ts` removes only `focusedPatch.id` in focused mode, `history.ts` honors `preferredMode: 'revert_commit'` with zero `force: true` ref-moves, and `hudCiChecksDom.ts` syncs `applyHistoryStore` after Prettier commits.
     - Confirm `webhookHandler.ts` resolves PR `head.ref` via SSRF-safe `/repos/{owner}/{repo}/pulls/{number}`, rejects fork/closed PRs, and zero `gemini-2.0-flash` defaults remain in active code (`packages/`, `shared/`).
     - Confirm `harvester.ts` debounces (~300ms), never observes `document.documentElement` when transcript/`document.body` exists, ignores `#gemini-edge-hud-root`, and skips full re-hashing while streaming.
  3. **Full Verification Gate (sequential, Single-Action Protocol):**
     1. `npm run typecheck`
     2. `npm run build`
     3. `npm run test:all` (all 35+ regression suites + 14 smoke probes including Probe 10 `< 500`-line check)
  4. **Docs/Rules Sync:** Update `agents.md`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`, and `README.md` to document `.bridge.json` schema/opt-in behavior, ambiguous-match rejection, unified-diff hunk support, focused apply queue isolation, non-destructive Undo mode + Prettier history sync, webhook PR `head.ref` lookup + `gemini-2.5-flash` default, and throttled DOM harvesting.
  5. **Verdict & Hard-Stop Handoff:** Emit `1. Verdict: [PASS | BLOCKING_ISSUES]`, `2. Findings`, and remind the user of manual Hard Stops (`git push`, `npx wrangler deploy`, GitHub Release publication).

---

## 2. File Inventory & Anchor Snippets

### Batch 1 (`PRO`)
1. `.bridge.json` *(new root file)*
   - Declares this repo's opt-in `defaultBranch`, `releaseWorkflow`, `ciWorkflow`, `forbiddenMergePaths` (7 bridge protections), and `ignoreGlobs`.
2. `packages/edge-worker/src/utils/repoConfig.ts` *(new file)*
   - Exports `BridgeRepoConfig`, `parseBridgeRepoConfig`, `matchesBridgePathPattern`, `fetchRepoBridgeConfig`, `clearRepoBridgeConfigCache`.
3. `packages/edge-worker/src/modules/merger.ts`
   - Anchor 1 (L28-36, L61-80): `export const FORBIDDEN_MERGE_PATTERNS` & `export function findForbiddenMergeFiles(` → accept explicit pattern list defaulting to `[]`; support safe globs via `matchesBridgePathPattern`.
   - Anchor 2 (L212-275): `// 1. Compare baseBranch...targetBranch` & `// 2. Forbidden-file preflight audit` → fetch `.bridge.json` from `baseBranch` in parallel, reject malformed `.bridge.json`, apply only opted-in `forbiddenMergePaths`.
4. `packages/edge-worker/src/modules/releaseStatus.ts`
   - Anchor (L249-266): `const branch = ... DEFAULT_BRANCH` & `const workflowFile = ... DEFAULT_WORKFLOW_FILE` → resolve missing `branch`/`workflowFile` from `.bridge.json` before built-in fallbacks.
5. `packages/edge-worker/src/modules/ciChecks.ts`
   - Anchor (L140-150): `const branch = ... DEFAULT_BRANCH` & `const rawWorkflow = ... DEFAULT_CI_WORKFLOW_FILE` → resolve missing `branch`/`workflowFile` from `.bridge.json` before built-in fallbacks.
6. `packages/edge-worker/src/modules/mixerTarScan.ts` & `packages/edge-worker/src/modules/mixerTarFilters.ts`
   - Anchor (`mixerTarScan.ts:34-40, 235-269`): dynamically parse `.bridge.json` `ignoreGlobs` inline during the 1-subrequest tar stream into `dynamicIgnorePatterns`.
7. `scripts/merge-release.mjs`
   - Anchor (L23-31, L203): read root `.bridge.json` `forbiddenMergePaths` with safe fallback to `FORBIDDEN`.
8. `scripts/patches_and_tests/test-branch-merge.mjs`, `test-release-status.mjs`, `test-ci-checks.mjs`, `test-mix-scope-modes.mjs`
   - Add multi-repo opt-in `.bridge.json` tests (absent, valid, malformed, `ignoreGlobs`, custom default branch/workflows).

### Batch 2 (`PRO`)
9. `shared/types.ts`
   - Anchor (L126-131): `export interface FilePatchOperation {` → add optional `unifiedDiff?: string;`.
10. `shared/patchPayloadParser.ts`
    - Anchor (L7-17): `function isValidPatchOperation(p: any): p is FilePatchOperation {` → allow `typeof p.unifiedDiff === 'string' && p.unifiedDiff.includes('@@')` for `action === 'modify'`.
11. `packages/edge-worker/src/modules/searchReplace.ts`
    - Anchor (L79-129): `export function applySearchReplace(` → add `AmbiguousSearchMatchError` and reject `> 1` matches across Tiers 1, 2, and 3 with 1-based line numbers.
12. `packages/edge-worker/src/modules/unifiedDiff.ts` *(new file)*
    - Exports `isUnifiedDiff`, `parseUnifiedDiffHunks`, `applyUnifiedDiff` with context validation, bounded offset matching, ambiguity rejection, and CRLF preservation.
13. `packages/edge-worker/src/modules/patchInMemory.ts`
    - Anchor 1 (L136-143): `if (!op.blocks || op.blocks.length === 0)` → branch into `op.unifiedDiff` path when present (with `checkPlaceholderErrors` on added lines & final content).
    - Anchor 2 (L190-218): `try { currentContent = applySearchReplace(...` → skip `isAlreadyAppliedReplacement` when `err instanceof AmbiguousSearchMatchError`.
14. `packages/edge-worker/src/modules/v1PatchAdapter.ts`
    - Anchor (L7-12, L39-65): detect & apply unified diffs in `fileInput.diff` / `content` via `isUnifiedDiff` + `applyUnifiedDiff` with `validateNoPlaceholders`.
15. `packages/userscript-hud/src/dom/patchParser.ts`
    - Anchor (L8-10, L70-130): recognize complete fenced unified-diff blocks and convert to V2 `FilePatchOperation`s with `unifiedDiff`.
16. `scripts/patches_and_tests/test-patch-idempotence.mjs`, `test-self-healing-diagnostics.mjs`
    - Add ambiguous match rejection & unified-diff hunk regressions.

### Batch 3 (`FLASH`)
17. `packages/userscript-hud/src/ui/hudApplyPatch.ts`
    - Anchor (L16, L422): import `restoreRevisionPending`; when `focusedPatch` is truthy, remove only `focusedPatch.id` via `removeHarvestedPatch` and clear its `revision-pending` record instead of wiping all non-pending patches.
18. `shared/types.ts`
    - Anchor (L353-360): `export interface WorkerHistoryRequest {` → add `preferredMode?: WorkerHistoryMode;`.
19. `packages/edge-worker/src/modules/history.ts`
    - Anchor (L142-150, L215-253): validate `req.preferredMode`; skip `PATCH /git/refs` (`force: true`) when `req.preferredMode === 'revert_commit'` and jump directly to forward tree-snapshot revert commit.
20. `packages/userscript-hud/src/types.ts`, `packages/userscript-hud/src/services/storage.ts`, `packages/userscript-hud/src/ui/hudDomTree.ts`, `hudStylesAndDom.ts`, `hudConfigBindings.ts`, `hudHistoryAction.ts`
    - Anchors: `HudConfig` (`types.ts:39`), `DEFAULT_HUD_CONFIG` (`storage.ts:152`), `undoApplyBtn` (`hudDomTree.ts:148-170`), `requestStep(config, {` (`hudHistoryAction.ts:157-164`).
21. `scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`, `test-hud-canvas-and-review.mjs`
    - Add focused-apply queue preservation & `preferredMode: 'revert_commit'` tests.

### Batch 4 (`FLASH`)
22. `packages/userscript-hud/src/services/applyHistoryStore.ts`
    - Anchor (L299-308): export `syncExternalCommitInHistory(scopeKey, { previousOid, newOid, commitMessage, nowMs })`.
23. `packages/userscript-hud/src/ui/hudCiChecksDom.ts`
    - Anchor (L322-338): `export function syncCiBranchOidIfMoved(` → accept `previousOid?: string` & `commitMessage?: string`, call `syncExternalCommitInHistory` for the active repo/branch scope.
24. `packages/userscript-hud/src/ui/hudCiChecks.ts`
    - Anchor (L147-150, L252-259): pass `currentOid` + `'style: prettier auto-format (CI)'` into `syncCiBranchOidIfMoved`.
25. `scripts/patches_and_tests/test-ci-checks.mjs`, `test-apply-undo-redo-and-startup-update.mjs`
    - Verify Prettier HEAD sync chains cleanly into `applyHistoryStore` and preserves external conflict safety.

### Batch 5 (`FLASH`)
26. `shared/hybridTypes.ts`
    - Anchor (L6-7, L59-66): export `DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash'`; add `pull_request?: { url?: string; html_url?: string }` to `GitHubWebhookIssue`.
27. `packages/edge-worker/src/modules/webhookHandler.ts`
    - Anchor 1 (L138): `const branch = payload.pull_request?.head?.ref || payload.repository?.default_branch || 'main';` → replace with SSRF-safe `resolveWebhookTargetBranch(payload, repo, githubToken)` handling `issue_comment` on PRs, fork PRs, and closed PRs.
    - Anchor 2 (L172): `const model = rawModel || 'gemini-2.0-flash';` → `const model = rawModel || DEFAULT_GEMINI_MODEL;`.
28. `packages/local-cli/src/localRunner.ts` & `packages/local-cli/src/cli.ts` & `.env.example`
    - Anchors: `model = 'gemini-2.0-flash'` (`localRunner.ts:58`), `default: gemini-2.0-flash` (`cli.ts:81`), `GEMINI_MODEL=` (`.env.example:7`).
29. `scripts/patches_and_tests/test-webhook-worker.mjs`, `test-local-cli.mjs`
    - Anchors: `test-webhook-worker.mjs:702-714` → update default model expectation & add PR `issue_comment` / fork / closed PR tests.

### Batch 6 (`FLASH`)
30. `packages/userscript-hud/src/dom/harvesterThrottle.ts` *(new file)*
    - Exports `DEFAULT_HARVEST_DEBOUNCE_MS`, `resolveHarvesterObserveTarget`, `isHudInternalMutation`, `isElementActivelyStreaming`, `createDebouncedScheduler`.
31. `packages/userscript-hud/src/dom/harvester.ts`
    - Anchor 1 (L81-93, L209-283): add optional `options?: { debounceMs?: number }`, `lastInspectedText` cache, active-streaming skip + trailing retry before `buildPatchFromCode`.
    - Anchor 2 (L302-339): replace `requestAnimationFrame` + `document.documentElement` observer with `createDebouncedScheduler` (~300ms), `resolveHarvesterObserveTarget(document)`, HUD-root mutation filter, SPA disconnect re-attach, and `rescan` flush / `disconnect` cleanup.
32. `scripts/patches_and_tests/harvester-modules.mjs` *(verify if bundling list needs `harvesterThrottle.ts`)*, `test-harvest-dedupe.mjs`, `test-hud-canvas-and-review.mjs`
    - Add debounce coalescing, transcript-root scoping, HUD-root exclusion, and streaming skip-until-settled tests.

### Batch 7 (`PRO` — Review & Docs/Rules Sync)
33. `agents.md`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`, `README.md`
    - Sync documented `.bridge.json` schema & opt-in merge guards, ambiguous-match rejection, unified-diff hunk support, focused apply isolation, non-destructive Undo mode + Prettier history sync, webhook PR `head.ref` lookup + `gemini-2.5-flash` default, and throttled DOM harvesting.

---

## 3. Risk & Complexity Analysis

| Batch | Score | Tier | Primary Risk & Mitigation |
| :--- | :---: | :---: | :--- |
| Batch 1 | 7/10 | `PRO` | ReDoS from untrusted `.bridge.json` patterns; breaking self-repo merge protections; extra GitHub subrequests in `/api/mix` or polling. *Mitigation:* Bounded safe glob matcher (zero raw regexes), commit root `.bridge.json` for this repo, parse `.bridge.json` inline in tar stream (0 extra subrequests), and fetch in `releaseStatus`/`ciChecks` only when `branch`/`workflowFile` is omitted (60s isolate cache). |
| Batch 2 | 7/10 | `PRO` | `AmbiguousSearchMatchError` accidentally swallowed by `isAlreadyAppliedReplacement`; buggy line-offset math in `unifiedDiff.ts` corrupting files; premature harvesting of streaming ```diff blocks. *Mitigation:* Explicit `instanceof AmbiguousSearchMatchError` bypass before idempotency check; strict context-line verification + ambiguity rejection + CRLF tests in `unifiedDiff.ts`; require complete hunk before HUD harvest. |
| Batch 3 | 6/10 | `FLASH` | `hudApplyPatch.ts` is already 465 lines (danger of hitting the 500-line ceiling!). *Mitigation:* Keep the focused-apply fix <= 10 lines (stays ~475L) and keep Undo Mode toggle concise in `hudDomTree.ts` (241L) + `hudHistoryAction.ts` (225L); verify with Probe 10. |
| Batch 4 | 5/10 | `FLASH` | Overwriting `applyHistoryStore` on an unrelated external push could mask a real `GIT_CONFLICT`. *Mitigation:* Only chain a Prettier commit into `applyHistoryStore` when `previousOid === existingScope.headOid`; ignore unrelated external moves and empty scopes. |
| Batch 5 | 5/10 | `FLASH` | SSRF via untrusted `payload.issue.pull_request.url`; accidentally pushing to fork PRs or falling back to `main` on PR lookup error; `webhookHandler.ts` (404L) approaching 500 lines. *Mitigation:* Construct `/repos/{owner}/{repo}/pulls/{number}` strictly from validated repo + integer issue number; fail closed on fork/closed/error (never silently target `main`); keep helper compact or place URL builder in `webhookFormat.ts`. |
| Batch 6 | 6/10 | `FLASH` | Narrowing observer root could miss Gemini Canvas panels or break DOM-shim tests that attach blocks to `document.body` without `<main>`; debouncing could break synchronous assertions in `test-harvest-dedupe.mjs`. *Mitigation:* Fall back cleanly to `document.body` when no transcript container exists, keep initial `scanDOM()` synchronous, make `observer.rescan()` flush immediately, and re-attach on SPA root disconnect. |
| Batch 7 | 8/10 | `PRO` | Cross-batch regressions or file-size ceiling breaches across the 35+ test suites. *Mitigation:* Mandatory full sequential `npm run typecheck`, `npm run build`, `npm run test:all` (including Probe 10), plus Red-Team point-by-point invariant table. |

---

## 4. Optimization Hint

- **Disjoint Parallel Opportunity (`#exec-wave`):**
  - **Wave 1 (Parallel):** **Batch 1** (`.bridge.json` + Worker config), **Batch 2** (Ambiguous search rejection + Unified Diff), **Batch 5** (Webhook PR targeting + `gemini-2.5-flash` default), and **Batch 6** (Harvester throttling) have **disjoint file inventories** *(verify `test-harvest-dedupe.mjs` is only edited in Batch 6 while Batch 2 puts unified-diff parser tests in `test-patch-idempotence.mjs`)*!
  - **Wave 2 (Sequential after Batch 2):** **Batch 3** (Focused apply fix + Revert commit mode) -> **Batch 4** (Prettier `applyHistoryStore` sync).
  - **Wave 3 (Final Gate):** **Batch 7** (`#review` Red-Team audit + full regression + docs sync).
- **Sequential Alternative (`#exec`):** Run Batches `1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7` strictly in order using each batch's copy-paste **Next Task Prompt** and switching models (`PRO` for 1, 2, 7; `FLASH` for 3, 4, 5, 6).

---

## 5. Checkpoint Policy

- **Touched Packages:** `packages/edge-worker`, `packages/userscript-hud`, `packages/local-cli`, `shared`, `scripts`, root `.bridge.json`.
- **Intermediate Gate (after each Batch 1–6):** Run package-scoped `npm --prefix packages/<pkg> run typecheck`, package build where tests import `dist/` (Batch 5 & 6), and targeted regression script(s) strictly sequentially (Single-Action Protocol — never chain with `&&`/`;`). No version bump until Batch 7 passes.
- **Final Gate (Batch 7):**
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run test:all` (all 35+ regression suites + 14 smoke probes including Probe 10 `< 500`-line check)
- **Hard Stops (always confirm with user):** `git push`, `npx wrangler deploy`, publishing a GitHub Release tag.

---

## 6. Acceptance & Invariant Checklist (Verified in Batch 7)

1. **Opt-In Per-Repo `.bridge.json` & Multi-Repo Generality:** Repos without `.bridge.json` can merge `package.json`, `server.mjs`, and `dist/` via `/api/merge` without false blocks; this repo ships a valid root `.bridge.json` retaining all 7 merge guards; `.bridge.json` `defaultBranch`, `releaseWorkflow`, `ciWorkflow`, and `ignoreGlobs` apply with zero raw user `RegExp` compilation (ReDoS-safe) and zero extra subrequests during `/api/mix`; malformed `.bridge.json` fails merge preflight safely.
2. **Ambiguous Patch Rejection & Unified-Diff Hunk Support:** `applySearchReplace` throws `AmbiguousSearchMatchError` (with 1-based matching lines) whenever a search snippet matches > 1 time in Tiers 1, 2, or 3, and `patchInMemory.ts` never swallows it as `NO_CHANGES_NEEDED`; optional `unifiedDiff` (`@@ -a,b +c,d @@`) hunks apply cleanly across V2, V1, and HUD `patchParser.ts` with context validation, ambiguity rejection, CRLF preservation, and LLM placeholder bans.
3. **Focused Apply Queue Isolation & Non-Destructive Undo + Prettier Sync:** Focused single-patch apply in `hudApplyPatch.ts` removes only `focusedPatch.id` (including if `revision-pending`) without wiping other queued patches; `POST /api/history` honors `preferredMode: 'revert_commit'` without issuing a `force: true` ref-move; HUD persists `undoMode`; CI Prettier auto-format commits sync cleanly into `applyHistoryStore` when contiguous so subsequent Undo (`↩`) succeeds without `GIT_CONFLICT`.
4. **Webhook PR `issue_comment` Targeting & Current Model Default:** `@gemini` comments on open same-repo PRs (`issue_comment` with `payload.issue.pull_request`) resolve `head.ref` via SSRF-safe `GET /repos/{owner}/{repo}/pulls/{number}` and commit to the PR branch (never `main`); fork PRs, closed PRs, and lookup failures abort safely; webhook handler and local CLI both default to `DEFAULT_GEMINI_MODEL` (`gemini-2.5-flash`) with zero remaining `gemini-2.0-flash` defaults.
5. **Throttled DOM Harvesting & Codebase Health (`< 500`-Line Law):** `harvester.ts` debounces scans (~300ms trailing edge), observes the chat transcript/main container (fallback `document.body`, never `document.documentElement`), ignores `#gemini-edge-hud-root` mutations, re-attaches on SPA container replacement, and skips full parsing/re-hashing while blocks are actively streaming or unchanged; `npm run typecheck`, `npm run build`, and `npm run test:all` (including Probe 10 `< 500`-line check) pass with zero errors.
