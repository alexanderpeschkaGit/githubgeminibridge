# Plan 25 — `#exec-wave` Execution Roadmap: RAG-Mix Diff Headroom, Ignore-File Isolation, Related Tests, HUD Busy/OID & API Hygiene

## Execution Metadata

- **Plan ID:** `plan-20261201105637-1sac`
- **Artifact Path:** `.tmp/plans/plan-20261201105637-1sac.md` (tracked copy: `plans/25_RAG_MIX_DIFF_IGNORE_RELATED_HUD_HYGIENE_EXECUTION_PLAN.md`)
- **Base SHA:** `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048`
- **Recommended Workflow:** `#exec-wave`
- **Recommended Execution Model:** `FLASH`
- **Flash-Only Viability:** `YES (Micro-Batched <= 6; all 6 batches score 3–6/10 across disjoint inventories with every active .ts file < 500 lines)`
- **Complexity Assessment:** `Executes adapted Plan 25 in 3 subagent waves + 1 Coordinator verification gate: Phase 1 fans out 3 disjoint FLASH batches (mixerTarErrors extraction + diff headroom/honest stats; HUD isBusy locks + OID sync; Local CLI narrow SDK fallback + Webhook GEMINI_MODEL), Phase 2 runs 1 serial FLASH batch on the TAR/related-test pipeline (.repomixignore* parse-only isolation + streaming conventional test matching), Phase 3 fans out 2 disjoint batches (regression suites; AGENTS.md/rules/STATE hygiene), and Phase 4 runs sequential builds, typechecks, 29-suite regressions, 14-probe smoke, and local checkpoint (Hard Stop before push/deploy).`

---

## Wave Topology (`#exec-wave plan-20261201105637-1sac`)

```mermaid
flowchart TD
    subgraph P1 ["Phase 1: Parallel Wave 1 (Disjoint Inventories)"]
        B1A["Batch_1A (FLASH, 5/10)<br/>mixerTarErrors.ts, mixDiff.ts,<br/>mixSerializer.ts, mixChunker.ts, mixer.ts"]
        B1B["Batch_1B (FLASH, 4/10)<br/>hudRender.ts, hudMixAction.ts"]
        B1C["Batch_1C (FLASH, 4/10)<br/>localRunner.ts, hybridTypes.ts,<br/>webhookHandler.ts"]
    end

    subgraph P2 ["Phase 2: Serial Wave 2 (TAR Filter & Related Tests)"]
        B2A["Batch_2A (FLASH, 6/10)<br/>mixRelated.ts, mixerTarFilters.ts,<br/>mixerTarScan.ts, mixer.ts"]
    end

    subgraph P3 ["Phase 3: Parallel Wave 3 (Tests & Docs Hygiene)"]
        B3A["Batch_3A (FLASH, 5/10)<br/>4 Regression Suites"]
        B3B["Batch_3B (FLASH, 3/10)<br/>AGENTS.md, 2 Rules, STATE.md"]
    end

    subgraph P4 ["Phase 4: Coordinator Final Gate (Hard Stop)"]
        CG["Typechecks (3) -> Builds (3, v1.0.4 in-place) -><br/>Regressions (29/29) -> Smoke (14/14) -> TEST_LOG -> Local Commit"]
    end

    B1A --> B2A
    B1B --> B3A
    B1C --> B3A
    B2A --> B3A
    B2A --> B3B
    B3A --> CG
    B3B --> CG
```

### Disjointness Verification Matrix

- **Phase 1 (`Batch_1A` ∥ `Batch_1B` ∥ `Batch_1C`):**
  - `Batch_1A`: `mixerTarErrors.ts`, `mixDiff.ts`, `mixSerializer.ts`, `mixChunker.ts`, `mixer.ts`
  - `Batch_1B`: `hudRender.ts`, `hudMixAction.ts`
  - `Batch_1C`: `localRunner.ts`, `shared/hybridTypes.ts`, `webhookHandler.ts`
  - **Overlap:** `0 files` (100% disjoint).
- **Phase 2 (`Batch_2A` — Serial after `Batch_1A`):**
  - `Batch_2A`: `mixRelated.ts`, `mixerTarFilters.ts`, `mixerTarScan.ts`, `mixer.ts`
  - Depends on `Batch_1A` so `mixer.ts` is already slimmed from `485` → `~430` lines and never edited concurrently.
- **Phase 3 (`Batch_3A` ∥ `Batch_3B` — Parallel after Phase 1 + Phase 2):**
  - `Batch_3A`: `test-only-last-commits-diff.mjs`, `test-hud-canvas-and-review.mjs`, `test-local-cli.mjs`, `test-webhook-worker.mjs`
  - `Batch_3B`: `AGENTS.md`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`, `plans/STATE.md`
  - **Overlap:** `0 files` (100% disjoint).

---

## 1. Architecture & Logic (Batch Specifications)

### Phase 1 — Parallel Wave 1

#### `Batch_1A` — Tarball-Error Extraction, Headroom-Aware Diff Budget & Honest `diffDropped` Stats

`[Score: 5/10 | Tier: FLASH | Model: flash | Independent]`

- **Preflight Findings:**
  - `packages/edge-worker/src/modules/mixer.ts` is `485` lines (only 14 lines below Probe 10's 500-line hard limit).
  - `diffPriorityTier` is already implemented in `mixDiff.ts:249–263` and tested in `test-only-last-commits-diff.mjs:260–266` (`package.json` = Tier 0). Do **not** alter `diffPriorityTier`.
  - `computeEffectiveDiffBudget` (`mixDiff.ts:83–99`) caps diffs at `platformMaxDiffChars` even when `<files>` leave large Part-1 headroom.
  - `fitPartXml` (`mixSerializer.ts:65–122`) does not report whether `diffText` was dropped, so `mixer.ts:426–431` emits stale `diffFileCount`/`diffChars`/`diffTruncated`.
- **Design:**
  1. Create `packages/edge-worker/src/modules/mixerTarErrors.ts` (~70 lines) moving `describeTarballNotFound` and `describeTarballAuthFailure` verbatim from `mixer.ts:31–88`.
  2. In `mixDiff.ts`:
     - Add optional `filesTotalChars?: number` to `computeEffectiveDiffBudget` params and `ScopedDiffForMixParams`.
     - Compute `const remaining = params.maxPackBudget - params.baseOverheadEstimate;`. Base cap stays `Math.min(params.platformMaxDiffChars, Math.floor(remaining * 0.4))`.
     - If `typeof params.filesTotalChars === 'number' && params.filesTotalChars >= 0`, compute `remainingAfterFiles = remaining - params.filesTotalChars`. When `remainingAfterFiles > params.platformMaxDiffChars`, allow `maxChars = Math.min(Math.floor(remainingAfterFiles * 0.6), params.platformMaxDiffChars * 2, Math.floor(remaining * 0.4))`, taking `Math.max(baseMaxChars, expandedMaxChars)`. Keep `maxFileChars = Math.min(params.platformMaxFileChars, Math.max(500, Math.floor(maxChars * 0.5)))`.
  3. In `mixSerializer.ts`: change `fitPartXml` return type to `{ xml: string; entries: T[]; metadata: string; diffDropped: boolean }` where `diffDropped = Boolean(params.diffText) && !diffText`.
  4. In `mixChunker.ts`: add `diffDropped?: boolean` to `ChunkMixResult`; capture `part1DiffDropped = fitted.diffDropped` when `partNum === 1` and return `...(part1DiffDropped ? { diffDropped: true } : {})`.
  5. In `mixer.ts`: import `describeTarballNotFound` & `describeTarballAuthFailure` from `./mixerTarErrors`; compute `filesTotalChars = files.reduce((sum, f) => sum + f.content.length + f.path.length + 32, 0)` and pass it to `buildScopedDiffXmlForMix`; when `includeDiffs`, emit `diffFileCount: mixResult.diffDropped ? 0 : diffResult.fileCount`, `diffChars: mixResult.diffDropped ? 0 : diffResult.xml.length`, `diffTruncated: mixResult.diffDropped ? true : diffResult.truncated`.
- **Exit Condition:** `mixer.ts < 440` lines, `mixDiff.ts < 475` lines, `mixChunker.ts < 460` lines, `edge-worker` typecheck passes.

#### `Batch_1B` — HUD Queue Button `isBusy` Locks & Explicit `HEAD OID` State Sync

`[Score: 4/10 | Tier: FLASH | Model: flash | Independent]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/ui/hudRender.ts:219–260` sets `applyBtn.disabled = isBusy` only; `restoreBtn`, `checkBtn`, and `reviseBtn` stay clickable during `MIXING` / `PATCHING`.
  - `packages/userscript-hud/src/ui/hudMixAction.ts:48,106,114` updates `state.headOid` via `setSourceHeadOid`, then calls `updateState({...})` without passing `headOid: state.headOid`.
- **Design:**
  1. In `hudRender.ts`, set `restoreBtn.disabled = isBusy`, `checkBtn.disabled = isBusy`, and `reviseBtn.disabled = isBusy` alongside `applyBtn.disabled = isBusy`.
  2. In `hudMixAction.ts`, include `headOid: state.headOid` in both `updateState({...})` calls on `res.status === 'OK'` (multi-part L106 and single-part L114) so `dom.oidBadge` always reflects `res.headOid`.
- **Exit Condition:** All 4 queue buttons disable on `MIXING`/`PATCHING`, `userscript-hud` typecheck passes, zero `.innerHTML`.

#### `Batch_1C` — Narrow `@google/genai` SDK Fallback & Configurable Webhook `GEMINI_MODEL`

`[Score: 4/10 | Tier: FLASH | Model: flash | Independent]`

- **Preflight Findings:**
  - `x-goog-api-key` header migration is **already complete** in both `localRunner.ts:82–85` and `webhookHandler.ts:256–259`.
  - `localRunner.ts:65–80` wraps `import('@google/genai')` AND `ai.models.generateContent(...)` + JSON parsing in one silent `try/catch {}`, causing duplicate paid REST calls when the SDK throws at runtime.
  - `webhookHandler.ts:256` hardcodes `gemini-2.0-flash`; `shared/hybridTypes.ts:30–35` lacks `GEMINI_MODEL?: string`.
- **Design:**
  1. In `packages/local-cli/src/localRunner.ts`:
     - Export `type GenAiModuleLoader = () => Promise<{ GoogleGenAI?: new (opts: { apiKey: string }) => any } | null>;` and add optional 5th param `loadGenAiModule?: GenAiModuleLoader` to `callGeminiForPatch`.
     - Resolve the module inside its own isolated `try { genaiMod = await loader(); } catch { genaiMod = null; }`.
     - Outside that `try/catch`, if `genaiMod?.GoogleGenAI` exists, run `new genaiMod.GoogleGenAI({ apiKey })`, `ai.models.generateContent(...)`, and payload parsing directly so any SDK API/parse error throws instead of falling back to REST `fetch`.
  2. In `shared/hybridTypes.ts`, add `GEMINI_MODEL?: string;` to `HybridWorkerEnv`.
  3. In `packages/edge-worker/src/modules/webhookHandler.ts`, read `const rawModel = (env.GEMINI_MODEL || '').trim();`, validate with `/^[a-zA-Z0-9._-]+$/` (default `'gemini-2.0-flash'` when empty; if non-empty and invalid, return `{ mode: 'worker', status: 'ERROR', message: 'Invalid GEMINI_MODEL configuration' }` and post comment if `commentsUrl` exists), and fetch `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent` with `'x-goog-api-key': geminiApiKey`.
- **Exit Condition:** `local-cli` and `edge-worker` typechecks pass; zero `?key=` query strings; SDK errors never trigger fallback `fetch`.

---

### Phase 2 — Serial Wave 2

#### `Batch_2A` — `.repomixignore*` Parse-Only Isolation & 1-Pass Streaming Related-Test Discovery

`[Score: 6/10 | Tier: FLASH | Model: flash | Depends on: Batch_1A]`

- **Preflight Findings:**
  - `mixerTarFilters.ts:146,161` unconditionally exempts `.repomixignore` and `.repomixignore.cf` from `includePaths`/`onlyPaths`; `mixerTarScan.ts:289–291` emits them unconditionally.
  - `mixRelated.ts` (74 lines) runs before TAR scanning; conventional non-colocated test directories (`scripts/patches_and_tests/test-*.mjs`, `tests/`, `test/`, `__tests__/`) must be matched against TAR headers in 1 streaming pass with 0 extra GitHub API subrequests.
- **Design:**
  1. **`packages/edge-worker/src/modules/mixRelated.ts`** (keep `expandRelatedPaths` untouched):
     - Export `MAX_RELATED_TEST_FILES = 8` and `MAX_RELATED_TEST_SCAN_CANDIDATES = 24`.
     - Export `createRelatedTestMatcher(changedPaths: readonly string[]): (candidatePath: string) => number`:
       - Conventional test dirs: `/^(?:scripts\/patches_and_tests|tests?|__tests__)\//i`.
       - Test basename guard: `/^test[-_.]/i` or `/\.(?:test|spec)\.[^/]+$/i`.
       - Exclude aggregate/helper basenames: `run-regressions.mjs`, `worker-smoke.mjs`, `worker-baseline.json`, `harvester-modules.mjs`, and any path already in `changedSet`.
       - From each changed non-test source file's stem, compute normalized stem (`lowercase alnum`) and split tokens (camelCase / `-` / `_` / `.`), removing generic noise (`index`, `types`, `type`, `utils`, `util`, `src`, `hud`, `mix`, `test`, `spec`, `handler`, `helper`, `helpers`, `common`, `shared`, `config`, `module`, `modules`, `service`, `services`).
       - Match score: `100` if candidate filename normalized alnum contains exact source stem (`len >= 5`), else count matching tokens between source tokens and candidate test basename tokens; return `matchedCount * 10 + matchedChars` if `matchedCount >= 2` or any matched token has `len >= 5`, otherwise `0`.
  2. **`packages/edge-worker/src/modules/mixerTarFilters.ts`**:
     - Add `matchRelatedTest?: (normalizedPath: string) => number` to `TarScanOptions` and `matchedRelatedTestPaths?: string[]` to `TarScanResult`.
     - Export `isIgnoreConfigPath(normalizedPath: string): boolean` and `matchesSelectionFilters(normalizedPath: string, includePaths?: string[], onlyPaths?: ReadonlySet<string>, includeFiles?: ReadonlySet<string>): boolean`.
     - Add optional 7th parameter `options?: { disableRepomixIgnore?: boolean; disableRepomixIgnoreCf?: boolean; matchRelatedTest?: (normalizedPath: string) => number }` to `shouldSkipTarEntry` (preserving existing 6-arg callers):
       - Exempt `.repomixignore` only when `options?.disableRepomixIgnore !== true`; exempt `.repomixignore.cf` only when `options?.disableRepomixIgnoreCf !== true`.
       - Under `onlyPaths`, if `!onlyPaths.has(normalized)` and `!(options?.matchRelatedTest && options.matchRelatedTest(normalized) > 0)`, skip with `NOT_INCLUDED`.
  3. **`packages/edge-worker/src/modules/mixerTarScan.ts`**:
     - Pass `{ disableRepomixIgnore: options?.disableRepomixIgnore, disableRepomixIgnoreCf: options?.disableRepomixIgnoreCf, matchRelatedTest: options?.matchRelatedTest }` as 7th arg to `shouldSkipTarEntry`.
     - Track `relatedTestCandidates: Array<{ path: string; score: number }>` for entries allowed solely via `matchRelatedTest` (not in `onlyPaths` and not in `includeFiles`). Once `relatedTestCandidates.length >= MAX_RELATED_TEST_SCAN_CANDIDATES`, stop admitting additional related-test-only entries during the TAR scan (discard bytes cleanly).
     - After parsing an active ignore config file (L262–279), if `!matchesSelectionFilters(relPath, includePaths, options?.onlyPaths, options?.includeFiles)`, `continue` (parse-only, never emit into `fileTreeEntries` or `files`).
     - After the TAR loop, filter `relatedTestCandidates` to those still surviving in `files` (not purged by dynamic `.repomixignore*`), sort by `(b.score - a.score) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)`, keep top `MAX_RELATED_TEST_FILES`, prune excess candidates from `files` and `fileTreeEntries`, and return `matchedRelatedTestPaths` when non-empty.
  4. **`packages/edge-worker/src/modules/mixer.ts`**:
     - Create `const relatedTestMatcher = includeRelatedFiles ? createRelatedTestMatcher(changedPaths) : undefined;` and pass `matchRelatedTest: relatedTestMatcher` into `scanTarGzipStream`.
     - If `scan.matchedRelatedTestPaths?.length`, merge them into `relatedSet` before computing `relatedFileCount`.
- **Exit Condition:** All 4 files `< 465` lines; `edge-worker` typecheck passes; 0 extra GitHub subrequests.

---

### Phase 3 — Parallel Wave 3

#### `Batch_3A` — Regression Test Coverage (4 Suites)

`[Score: 5/10 | Tier: FLASH | Model: flash | Depends on: Phase 1, Phase 2]`

- **Design:**
  1. `scripts/patches_and_tests/test-only-last-commits-diff.mjs`:
     - Headroom expansion in `computeEffectiveDiffBudget` / `buildScopedDiffXmlForMix` expands up to `min(2x, 40%)` when `filesTotalChars` is small and leaves tight/omitted cases unchanged.
     - `fitPartXml` diff-drop returns `diffDropped: true` and `handleMixRequest` reports `diffFileCount === 0`, `diffChars === 0`, `diffTruncated === true`.
     - `.repomixignore.cf` parse-only isolation in `onlyLastCommits` (`disableRepomixIgnoreCf: false` enforces rules without emitting `.repomixignore.cf`), `disableRepomixIgnore: true` (rules ignored AND file not leaked), and `includePaths` mode.
     - `createRelatedTestMatcher` + `handleMixRequest` (`webhookHandler.ts` → includes `test-webhook-worker.mjs`, excludes `worker-smoke.mjs` & `run-regressions.mjs`, enforces `MAX_RELATED_TEST_FILES = 8` cap with 0 extra GitHub calls).
  2. `scripts/patches_and_tests/test-hud-canvas-and-review.mjs`:
     - When `state.status` is `'PATCHING'` or `'MIXING'`, all 4 queue buttons (`Check`, `Apply`, `Revise`, `Restore`) have `disabled === true`.
     - Successful `Load Repo Mix` (both normal and `onlyLastCommits`) updates persisted scoped `head_oid` and renders `dom.oidBadge.textContent === res.headOid` with `#6ee7b7`.
  3. `scripts/patches_and_tests/test-local-cli.mjs`:
     - `callGeminiForPatch` with a mock `@google/genai` module that throws surfaces the SDK error with **0** REST `fetch` calls.
     - `callGeminiForPatch` with `loadGenAiModule: async () => null` falls back to REST sending `'x-goog-api-key'` header and no `?key=` in URL.
  4. `scripts/patches_and_tests/test-webhook-worker.mjs`:
     - `env.GEMINI_MODEL` override hits `/models/<custom-model>:generateContent` with `'x-goog-api-key'` header and zero `?key=` in URL; invalid `GEMINI_MODEL` (e.g. `foo/bar?x=1`) fails cleanly without calling Gemini.
- **Exit Condition:** All 4 suites pass individually and inside `run-regressions.mjs`.

#### `Batch_3B` — Documentation, Architecture Rules & `AGENTS.md` Link Hygiene

`[Score: 3/10 | Tier: FLASH (auto-upgraded from FLASH_LITE at 4 files) | Model: flash | Depends on: Phase 1, Phase 2]`

- **Design:**
  1. `AGENTS.md`: replace every `file:///y:/projekte2026/website/gitTrans/githubgeminibridge/` URL with its clean repo-relative path (verify 0 `file:///y:` matches); include `mixerTarErrors.ts` in the Edge-Worker module index.
  2. `.agents/rules/edge-worker-architecture.md`: document `mixerTarErrors.ts`, headroom-aware diff budget & honest `diffDropped` stats, `.repomixignore*` parse-only isolation, `mixRelated.ts` 1-pass streaming conventional test matcher (`MAX_RELATED_TEST_FILES = 8`), `GEMINI_MODEL` env var, and narrow `@google/genai` fallback in `localRunner.ts`.
  3. `.agents/rules/userscript-shadow-hud.md`: document `hudRender.ts` `isBusy` lock on `Check`/`Apply`/`Revise`/`Restore` and explicit `headOid` sync in `hudMixAction.ts`.
  4. `plans/STATE.md`: update `Aktuelle Phase` from `v0.80.43` to `v1.0.4` (`46855cb`), record `v1.0.4` release milestone, and append Plan 25 (`plan-20261201105637-1sac`) completion summary.
- **Exit Condition:** `AGENTS.md` has 0 `file:///y:` occurrences; all docs accurately reflect live `v1.0.4` + Plan 25.

---

## 2. File Inventory (Exact Anchor Snippets for Anti-Phantom Diff Audit)

### `Batch_1A` (5 files)

1. **`packages/edge-worker/src/modules/mixerTarErrors.ts`** _(NEW, ~70 lines)_
   - Instruction: Extract `describeTarballNotFound` and `describeTarballAuthFailure` from `mixer.ts:31–88` with their `github.ts` / `githubError.ts` imports.
2. **`packages/edge-worker/src/modules/mixDiff.ts`** _(449 lines → ~470 lines)_
   - Anchor L83–99: `export function computeEffectiveDiffBudget(params: {`
   - Anchor L373–448: `export interface ScopedDiffForMixParams {` / `export function buildScopedDiffXmlForMix(`
   - Instruction: Add optional `filesTotalChars?: number` for bounded headroom expansion (`<= min(2x, 40% remaining)`). Keep `diffPriorityTier` unchanged.
3. **`packages/edge-worker/src/modules/mixSerializer.ts`** _(292 lines → ~296 lines)_
   - Anchor L117–122: `if (xml.length > params.hardLimit && diffText) { diffText = ''; xml = build(metadata, diffText); } return { xml, entries: params.fileEntries, metadata };`
   - Instruction: Return `diffDropped: Boolean(params.diffText) && !diffText`.
4. **`packages/edge-worker/src/modules/mixChunker.ts`** _(445 lines → ~452 lines)_
   - Anchor L96–108 (`export interface ChunkMixResult`) and L381–444 (`const fitted = fitPart(...)`, `return { ... }`).
   - Instruction: Propagate `diffDropped?: boolean` from Part 1's `fitted.diffDropped`.
5. **`packages/edge-worker/src/modules/mixer.ts`** _(485 lines → ~435 lines)_
   - Anchor L31–88 (`describeTarballNotFound`, `describeTarballAuthFailure`), L353–371 (`buildScopedDiffXmlForMix`), L426–432 (`diffFileCount: diffResult.fileCount`).
   - Instruction: Import tarball error helpers from `./mixerTarErrors`, pass `filesTotalChars`, and zero out diff stats with `diffTruncated: true` when `mixResult.diffDropped === true`.

### `Batch_1B` (2 files)

6. **`packages/userscript-hud/src/ui/hudRender.ts`** _(268 lines → ~271 lines)_
   - Anchor L219–260 (`restoreBtn`, `checkBtn`, `applyBtn`, `reviseBtn`).
   - Instruction: Add `restoreBtn.disabled = isBusy;`, `checkBtn.disabled = isBusy;`, and `reviseBtn.disabled = isBusy;`.
7. **`packages/userscript-hud/src/ui/hudMixAction.ts`** _(246 lines → ~248 lines)_
   - Anchor L106–119 (`updateState({ status: 'IDLE', continuationQueue: nextContinuation, ... })`).
   - Instruction: Pass `headOid: state.headOid` explicitly in both `updateState` calls.

### `Batch_1C` (3 files)

8. **`packages/local-cli/src/localRunner.ts`** _(291 lines → ~302 lines)_
   - Anchor L51–81 (`export async function callGeminiForPatch(` and `try { const genaiMod = await import('@google/genai' as any)... } catch {}`).
   - Instruction: Isolate module loading via optional `loadGenAiModule`; let SDK runtime/parse errors throw without falling back to REST `fetch`.
9. **`shared/hybridTypes.ts`** _(99 lines → ~100 lines)_
   - Anchor L30–35 (`export interface HybridWorkerEnv extends WorkerEnv {`).
   - Instruction: Add `GEMINI_MODEL?: string;`.
10. **`packages/edge-worker/src/modules/webhookHandler.ts`** _(417 lines → ~430 lines)_
    - Anchor L255–260 (`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent`).
    - Instruction: Read & validate `env.GEMINI_MODEL`, default `'gemini-2.0-flash'`, interpolate via `encodeURIComponent(model)`.

### `Batch_2A` (4 files)

11. **`packages/edge-worker/src/modules/mixRelated.ts`** _(74 lines → ~195 lines)_
    - Anchor L14 (`export function expandRelatedPaths(changedPaths: readonly string[]): string[]`).
    - Instruction: Export `MAX_RELATED_TEST_FILES = 8`, `MAX_RELATED_TEST_SCAN_CANDIDATES = 24`, and `createRelatedTestMatcher(changedPaths)`.
12. **`packages/edge-worker/src/modules/mixerTarFilters.ts`** _(183 lines → ~230 lines)_
    - Anchor L10–24 (`TarScanOptions`, `TarScanResult`), L102–175 (`export function shouldSkipTarEntry(...)`).
    - Instruction: Export `isIgnoreConfigPath` & `matchesSelectionFilters`; add optional 7th `options` param to `shouldSkipTarEntry` for active-only ignore-config exemption and `matchRelatedTest` allow-pass.
13. **`packages/edge-worker/src/modules/mixerTarScan.ts`** _(311 lines → ~360 lines)_
    - Anchor L223–230 (`shouldSkipTarEntry(...)`), L261–292 (active ignore parsing & file emit), L303–310 (`return { ... }`).
    - Instruction: Enforce parse-only `.repomixignore*` suppression via `matchesSelectionFilters`; track, cap (`MAX_RELATED_TEST_SCAN_CANDIDATES`), deterministically prune to top `MAX_RELATED_TEST_FILES`, and return `matchedRelatedTestPaths`.
14. **`packages/edge-worker/src/modules/mixer.ts`** _(~435 lines → ~448 lines)_
    - Anchor L23 (`import { expandRelatedPaths } from './mixRelated';`), L173–175 (`relatedSet = ...`), L226–231 (`scanTarGzipStream(...)`), L413–420 (`relatedFileCount`).
    - Instruction: Pass `matchRelatedTest` to `scanTarGzipStream` and merge `scan.matchedRelatedTestPaths` into `relatedSet`.

### `Batch_3A` (4 files)

15. **`scripts/patches_and_tests/test-only-last-commits-diff.mjs`**
    - Instruction: Add headroom expansion, `diffDropped` honest stats, `.repomixignore*` parse-only isolation, and `mixRelated.ts` conventional test-directory matching tests.
16. **`scripts/patches_and_tests/test-hud-canvas-and-review.mjs`**
    - Instruction: Add `isBusy` lock tests (`Check`, `Apply`, `Revise`, `Restore`) and `Load Repo Mix` `dom.oidBadge` + scoped OID refresh assertions.
17. **`scripts/patches_and_tests/test-local-cli.mjs`**
    - Instruction: Add narrow `@google/genai` error propagation test (0 REST `fetch` calls) and missing-SDK REST `x-goog-api-key` fallback test.
18. **`scripts/patches_and_tests/test-webhook-worker.mjs`**
    - Instruction: Add `env.GEMINI_MODEL` override, default fallback, invalid-model guard, and `x-goog-api-key` header verification.

### `Batch_3B` (4 files)

19. **`AGENTS.md`**
    - Anchor L6–19, L50–56, L63 (`file:///y:/projekte2026/website/gitTrans/githubgeminibridge/...`).
    - Instruction: Replace all `file:///y:` links with repo-relative paths; add `mixerTarErrors.ts` to the Edge-Worker module index.
20. **`.agents/rules/edge-worker-architecture.md`**
    - Instruction: Document `mixerTarErrors.ts`, headroom diff budget, honest `diffDropped` stats, `.repomixignore*` parse-only rule, `mixRelated.ts` streaming matcher, `GEMINI_MODEL`, and narrow CLI SDK fallback.
21. **`.agents/rules/userscript-shadow-hud.md`**
    - Instruction: Document `isBusy` lock on all 4 queue buttons in `hudRender.ts` and explicit `headOid` sync in `hudMixAction.ts`.
22. **`plans/STATE.md`**
    - Instruction: Sync active version to `v1.0.4` (`46855cb`) and append Plan 25 completion entry.

### Phase 4 — Coordinator Only (Bundles & Test Log)

23. **`packages/userscript-hud/dist/gemini-bridge.user.js`**, **`gemini-bridge.user.js`**, **`packages/edge-worker/dist/worker.mjs`**, **`packages/local-cli/dist/cli.mjs`**, **`plans/TEST_LOG.md`**
    - Instruction: Rebuilt in-place (`v1.0.4`, no `--bump`) and logged by the Coordinator in Phase 4.

---

## 3. Risk & Complexity Matrix

| Phase / Batch                                                                     | Blast Radius & Risk                         |   Score    |    Tier     |    Model    | Red-Team (`>= 8`) |
| :-------------------------------------------------------------------------------- | :------------------------------------------ | :--------: | :---------: | :---------: | :---------------: |
| **Phase 1 — `Batch_1A`** (Tarball errors extract, diff headroom, `diffDropped`)   | Medium — touches `mixer.ts`/`mixChunker.ts` |   `5/10`   |   `FLASH`   |   `flash`   |        No         |
| **Phase 1 — `Batch_1B`** (HUD `isBusy` locks + `headOid` sync)                    | Low — localized 2-file UI polish            |   `4/10`   |   `FLASH`   |   `flash`   |        No         |
| **Phase 1 — `Batch_1C`** (CLI narrow SDK catch + Webhook `GEMINI_MODEL`)          | Low — isolated API wrappers                 |   `4/10`   |   `FLASH`   |   `flash`   |        No         |
| **Phase 2 — `Batch_2A`** (`.repomixignore*` parse-only + streaming related tests) | Medium — TAR header filter & stream pruning |   `6/10`   |   `FLASH`   |   `flash`   |        No         |
| **Phase 3 — `Batch_3A`** (4 regression test suites)                               | Low — test-only additions                   |   `5/10`   |   `FLASH`   |   `flash`   |        No         |
| **Phase 3 — `Batch_3B`** (`AGENTS.md` links, rules, `STATE.md`)                   | Low — documentation & link hygiene          |   `3/10`   |   `FLASH`   |   `flash`   |        No         |
| **Combined**                                                                      | **Medium (safely micro-batched)**           | **`6/10`** | **`FLASH`** | **`flash`** |      **No**       |

---

## 4. `#exec-wave` Coordinator Execution Protocol

1. **Plan Binding:**
   - Verify `git rev-parse HEAD` equals `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048`.
   - Run `node scripts/plan-registry.mjs start plan-20261201105637-1sac` and `lock` with the File Inventory paths.
2. **Batch Executor Prompt Template (used identically for every batch in Phases 1–3):**
   > Read the execution plan at `.tmp/plans/plan-20261201105637-1sac.md` (planId: `plan-20261201105637-1sac`, batchId: `<Batch_ID>`, baseSha: `46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048`). Implement all changes strictly as specified under `.agents/skills/flash/SKILL.md`. Only read/create/edit files — NO shell, `npm`, `tsc` or `git` commands. Inspect and modify every file in your File Inventory; touch nothing else. Report only: `1. Status: [SUCCESS | BLOCKED | FAILED]` `2. Files Modified: [relative paths actually changed]` `3. Summary: [1-2 sentences]` `4. planId` `5. batchId`. Never paste source code.
3. **Gather Gate (after Phase 1, Phase 2, and Phase 3):**
   - Run Combo Anti-Phantom Diff Audit (`git diff --name-only` ∪ `git status --porcelain`) against the wave's File Inventory.
   - Run `npm --prefix <touched-pkg> run typecheck` sequentially after Phase 1 and Phase 2.
   - Failure Ladder: at most 1 Coordinator fix → escalate that batch to `pro` (`Role: 'Batch Executor'`) or Graceful Pause (Dirty Inspection) under budget mode.
   - Checkpoint: stage explicitly (`git add <paths>`) and create one Conventional Commit per completed wave on `main`.
4. **Optimization Hint:** In Mode A (Antigravity), launch `Batch_1A`, `Batch_1B`, and `Batch_1C` concurrently in one turn (Phase 1), then `Batch_2A` serially (Phase 2), then `Batch_3A` and `Batch_3B` concurrently (Phase 3). In Mode B/E rate-limited environments, run batches FIFO per `.agents/rules/multi-ide-setup.md`.

---

## 5. Phase 4 — Final Verification & Checkpoint Policy (Single-Action Protocol)

Execute strictly sequentially in Coordinator terminal:

1. `npm --prefix packages/edge-worker run typecheck`
2. `npm --prefix packages/userscript-hud run typecheck`
3. `npm --prefix packages/local-cli run typecheck`
4. `node packages/userscript-hud/scripts/build-userscript.mjs` _(in-place `v1.0.4`, no `--bump` unless requested)_
5. `node packages/edge-worker/scripts/build-worker.mjs`
6. `node packages/local-cli/scripts/build-cli.mjs`
7. `node scripts/patches_and_tests/run-regressions.mjs` _(expect `29/29 PASS`)_
8. `node scripts/patches_and_tests/worker-smoke.mjs` _(expect `14/14 PASS`; Probe 10: 0 files `>= 500` lines + root/dist userscript SHA256 identical)_
9. `git diff --check`
10. Verify 0 matches for `file:///y:` in `AGENTS.md` and 0 matches for `?key=` in `packages/edge-worker/src` and `packages/local-cli/src`.
11. Append verification record to `plans/TEST_LOG.md`, run `node scripts/plan-registry.mjs complete plan-20261201105637-1sac` and `release plan-20261201105637-1sac`, and create final local Conventional Commit.
12. **HARD STOP:** Stop and report results (including awareness note on `packages/edge-worker/wrangler.jsonc:6` `account_id`). Never run `git push`, `wrangler deploy`, or `scripts/deploy-all.mjs` without explicit user approval.

---

## 6. Acceptance & Invariant Checklist

1. **Diff Headroom & Honest Stats Invariant:** `diffPriorityTier` keeps existing Tier 0/1/2 ranking (`package.json` = 0, tests = 1, docs = 2); `computeEffectiveDiffBudget` expands cleanly up to `min(2x, 40% remaining)` when `filesTotalChars` leaves headroom; when `fitPartXml` drops `diffText`, `stats` reports `diffFileCount === 0`, `diffChars === 0`, `diffTruncated === true`.
2. **Ignore-File Parse-Only Invariant:** In `onlyLastCommits` and `includePaths` modes, active `.repomixignore`/`.repomixignore.cf` rules are enforced while the ignore file itself is absent from `<file_tree>`/`<files>` unless changed in `onlyPaths` or passed in `includeFiles`; when disabled via `disableRepomixIgnore*`, rules are not applied and the file is never leaked.
3. **1-Pass Streaming Related-Test Invariant:** Changing `packages/edge-worker/src/modules/webhookHandler.ts` with `Only Last Commits` + `Related Files = ON` includes `packages/edge-worker/package.json`, `tsconfig.json`, `wrangler.jsonc`, and `scripts/patches_and_tests/test-webhook-worker.mjs`, excludes `worker-smoke.mjs`/`run-regressions.mjs`, caps at `<= 8` related tests, and uses `0` extra GitHub subrequests.
4. **HUD Concurrency & OID Invariant:** During `MIXING`/`PATCHING`, all 4 queue buttons (`Check`, `Apply`, `Revise`, `Restore`) are disabled; successful `Load Repo Mix` persists scoped `head_oid` and renders `dom.oidBadge` with `res.headOid`.
5. **API Hygiene & Modularity Invariant:** `@google/genai` runtime/parse failures in `localRunner.ts` do not trigger a fallback REST `fetch`; `webhookHandler.ts` honors validated `env.GEMINI_MODEL`; `grep` finds `0` `?key=` matches in worker/CLI sources and `0` `file:///y:` links in `AGENTS.md`; Probe 10 reports `0` active `.ts` files `>= 500` lines.
