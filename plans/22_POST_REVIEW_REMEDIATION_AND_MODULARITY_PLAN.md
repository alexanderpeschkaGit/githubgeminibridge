# Plan 22 — Post-Review Remediation, Context-Pollution Hygiene, API Header Hardening, Clean-Clone Smoke & Top-3 Modularity Splits

## Execution Metadata

- **Plan ID:** `plan-20261127235747-fkv8`
- **Artifact Path:** `plans/22_POST_REVIEW_REMEDIATION_AND_MODULARITY_PLAN.md` (mirrored at `.tmp/plans/plan-20261127235747-fkv8.md`)
- **Base SHA:** `bba78ecd12f22d2873afd3465360f01d78e92151`
- **Recommended Workflow:** `#exec-wave`
- **Recommended Execution Model:** `FLASH`
- **Flash-Only Viability:** `YES (Micro-Batched <= 6; all 3 waves score 3–5/10 across self-contained modules under 500 lines)`
- **Complexity Assessment:** `Consolidates all 6 whole-application review findings into 3 disjoint execution waves: Wave 1 (RepoMix hygiene, Gemini API header hardening, clean-clone Smoke Probe 1, and STATE/docs sync), Wave 2 (proactive < 500-line splits for mixerTarScan.ts, syntaxScanner.ts, and hudDomTree.ts), and Wave 3 (lockstep bundle rebuild, 28-suite regression gate, 14-probe smoke verification, and Hard-Stop live Cloudflare Worker deployment runbook).`

---

## 1. Architecture & Logic

This plan resolves all 6 findings from the whole-application `/review` audit of `v0.80.45` in three context-isolated waves suitable for `#exec-wave` or sequential `#exec` execution.

### Wave 1 — Repository Hygiene, Gemini Header Hardening, Clean-Clone Smoke Probe 1 & Docs/STATE Sync

`[Score: 4/10 | Tier: FLASH | Independent]`

#### Step 1.1 — Context-Pollution Guard & Root Diff Cleanup (`session-changes.diff`, `.gitignore`, `.repomixignore.cf`, `mixerTarScan.ts`, `test-mix-extra-files.mjs`)

- **Preflight Findings:**
  1. `/session-changes.diff` (8,665 lines / 437 KB) is an untracked session diff in the repository root below the 512 KB per-file cap (`MAX_FILE_BYTES = 524288`).
  2. `/public/assets/aistudio/repo-mix*.txt` contains temporary AI Studio RepoMix dumps.
  3. `isDefaultIgnoredPath` in `packages/edge-worker/src/modules/mixerTarScan.ts` (L75–84) ignores `repomix-output*` and `*-bundle*.txt`, but does **not** ignore `repo-mix*.txt`, `session-changes.diff`, or `public/assets/aistudio/*`.
- **Design:**
  1. Delete `/session-changes.diff` from the workspace root (leaving `/public/assets/aistudio/` on disk as locally ignored files).
  2. Add `session-changes.diff`, `repo-mix*.txt`, and `public/assets/aistudio/` to `.gitignore` (under `# Repomix & Context Bundles` at L81–87) and `.repomixignore.cf` (L4–6).
  3. In `isDefaultIgnoredPath(normalizedPath)` (`packages/edge-worker/src/modules/mixerTarScan.ts` L58–93, extracted to `mixerTarFilters.ts` in Wave 2):
     - Reject any path starting with `public/assets/aistudio/`.
     - Reject `filename === 'session-changes.diff'` or `/^repo-mix(?:\.part\d+)?(?:_[0-9a-f]+)?\.(?:txt|xml)$/i.test(filename)`.
  4. Add assertions in `scripts/patches_and_tests/test-mix-extra-files.mjs` verifying that `isDefaultIgnoredPath('session-changes.diff')`, `isDefaultIgnoredPath('repo-mix.part1_07e8284f.txt')`, and `isDefaultIgnoredPath('public/assets/aistudio/repo-mix_618cf036.txt')` return `true` (and are skipped by `shouldSkipTarEntry` unless explicitly listed in `includeFiles`).
- **Exit Condition:** `session-changes.diff` is removed; git, `.repomixignore.cf`, and `isDefaultIgnoredPath()` all block `session-changes.diff`, `repo-mix*.txt`, and `public/assets/aistudio/*`.

#### Step 1.2 — Gemini API Key Header Hardening (`webhookHandler.ts`, `localRunner.ts`, `test-worker-security-hygiene.mjs`)

- **Preflight Findings:**
  1. `packages/edge-worker/src/modules/webhookHandler.ts` (L255–260) passes `geminiApiKey` in the URL query string (`?key=${geminiApiKey}`).
  2. `packages/local-cli/src/localRunner.ts` (L82–86) passes `apiKey` in the URL query string (`?key=${apiKey}`).
- **Design:**
  1. In `packages/edge-worker/src/modules/webhookHandler.ts` (L255–260), change the URL to `'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent'` and pass `headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey }`.
  2. In `packages/local-cli/src/localRunner.ts` (L82–86), change `endpoint` to `` `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` `` and pass `headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }`.
  3. Extend `scripts/patches_and_tests/test-worker-security-hygiene.mjs` to assert that neither `webhookHandler.ts` nor `localRunner.ts` contains `:generateContent?key=` and both pass `'x-goog-api-key'`.
- **Exit Condition:** Zero Gemini REST calls leak API keys in request URLs; all use `x-goog-api-key`.

#### Step 1.3 — Clean-Clone Smoke Probe 1 Compatibility (`scripts/patches_and_tests/worker-smoke.mjs`)

- **Preflight Findings:** `scripts/patches_and_tests/worker-smoke.mjs` (L46–47) includes `'_v1_backup/gemini-bridge.user.js'` and `'_v1_backup/cf-gemini-git-bridge/src/patch.ts'` inside `requiredFiles`. Because `*_v1_backup/` is gitignored (`.gitignore` L74), Probe 1 fails on any clean checkout or cloud container where `_v1_backup/` does not exist.
- **Design:**
  1. Split `requiredFiles` in Probe 1 (L19–55) into `requiredFiles` (active monorepo files only) and `optionalLegacyBackupFiles = ['_v1_backup/gemini-bridge.user.js', '_v1_backup/cf-gemini-git-bridge/src/patch.ts']`.
  2. Compute `missing = requiredFiles.filter(...)` and `missingOptionalLegacy = optionalLegacyBackupFiles.filter(...)`.
  3. Return `{ pass: missing.length === 0, checkedCount: requiredFiles.length, missing, v1BackupPresent: missingOptionalLegacy.length === 0, missingOptionalLegacy }`.
- **Exit Condition:** `node scripts/patches_and_tests/worker-smoke.mjs` passes Probe 1 (`14/14 PASS`) in clean checkouts while still reporting `v1BackupPresent`.

#### Step 1.4 — Documentation & `STATE.md` Synchronization (`Gemini-to-GitHub-Bridge.info`, `plans/STATE.md`)

- **Preflight Findings:**
  1. `Gemini-to-GitHub-Bridge.info` (L125) still mentions _"If unresolvable paths exist, a sequential FIFO fail-fast fallback applies."_ Plan 20 unified production `⚡ Apply All` onto `runHolisticQueuePatch({ dryRun: false })`.
  2. `plans/STATE.md` (L8, L10, L160) still states `Version 0.80.43 lokal` instead of the current lockstep version (`0.80.45` pre-bump / `0.80.46` post-checkpoint).
- **Design:**
  1. Update `Gemini-to-GitHub-Bridge.info` L125 to state that `⚡ Apply All` runs the unified holistic batch patch pipeline and aggregates any unresolvable target paths across the queue non-fail-fast into the manual path-repair prompt.
  2. Update `plans/STATE.md` to record Plan 22 and synchronize the active local version vs. deployed Cloudflare Worker version.
- **Exit Condition:** Zero stale FIFO fallback claims in `.info` and up-to-date `plans/STATE.md`.

---

### Wave 2 — Proactive `< 500`-Line Modularity Split for Top 3 Modules (> 460 Lines)

`[Score: 5/10 | Tier: FLASH | Depends on: Wave 1]`

#### Step 2.1 — Decompose `mixerTarScan.ts` (`474` lines → `~300` lines + `~190` lines)

- **Preflight Findings:** `packages/edge-worker/src/modules/mixerTarScan.ts` is 474 lines (26 lines below the hard 500-line ceiling). Lines 13–180 define `TarScanOptions`, `TarScanResult`, `TarScanError`, `escapeCdata`, `MAX_TOTAL_TAR_BYTES`, `isDefaultIgnoredPath`, `shouldSkipTarEntry`, and `extractHeadOidFromPaxHeader`, while lines 186–474 implement `scanTarGzipStream`.
- **Design:**
  1. Create `packages/edge-worker/src/modules/mixerTarFilters.ts` (~190 lines) containing `TarScanOptions`, `TarScanResult`, `TarScanError`, `escapeCdata`, `MAX_TOTAL_TAR_BYTES`, `isDefaultIgnoredPath` (with the new `session-changes.diff`, `repo-mix*.txt`, and `public/assets/aistudio/` filters from Step 1.1), `shouldSkipTarEntry`, and `extractHeadOidFromPaxHeader`.
  2. In `packages/edge-worker/src/modules/mixerTarScan.ts` (~300 lines), import these helpers from `./mixerTarFilters` and re-export them (`export { ... } from './mixerTarFilters'`) so all existing imports across `edge-worker` and `scripts/patches_and_tests/*.mjs` continue working unchanged.
  3. Update `.agents/rules/edge-worker-architecture.md` if module responsibilities are listed.
- **Exit Condition:** `mixerTarScan.ts` and `mixerTarFilters.ts` are both `< 320` lines and all mix regression suites pass.

#### Step 2.2 — Decompose `syntaxScanner.ts` (`475` lines → `~310` lines + `~180` lines)

- **Preflight Findings:** `packages/edge-worker/src/modules/syntaxScanner.ts` is 475 lines (the largest `.ts` file in the monorepo). Lines 1–112 (`OxcWasmParser`, `registerOxcWasmParser`, `SUPPORTED_EXTENSIONS`, `REGEX_PRECEDING_KEYWORDS`, `BracketEntry`, `validateJson`, `runOxcWasm`) and lines 445–472 (EOF & unclosed bracket diagnostics) are cleanly separable from the core state-machine loop in `validateSyntaxInWorker`.
- **Design:**
  1. Create `packages/edge-worker/src/modules/syntaxScannerHelpers.ts` (~180 lines) containing `OxcWasmParser`, `OxcWasmParserFn`, `registerOxcWasmParser`, `SUPPORTED_EXTENSIONS`, `REGEX_PRECEDING_KEYWORDS`, `BracketEntry`, `validateJson`, `runOxcWasm`, and `collectEofAndBracketDiagnostics(filePath, state, stringStartLine, stringStartCol, bracketStack, getSnippet)`.
  2. In `packages/edge-worker/src/modules/syntaxScanner.ts` (~310 lines), import and re-export the public types/functions from `./syntaxScannerHelpers` and invoke `collectEofAndBracketDiagnostics(...)` at the end of `validateSyntaxInWorker`.
- **Exit Condition:** `syntaxScanner.ts` and `syntaxScannerHelpers.ts` are both `< 325` lines and `test-jsx-syntax-scan.mjs` + Probe 12 pass.

#### Step 2.3 — Decompose `hudDomTree.ts` (`461` lines → `~245` lines + `~235` lines)

- **Preflight Findings:** `packages/userscript-hud/src/ui/hudDomTree.ts` is 461 lines. It constructs the Shadow-DOM root, trigger, header, update banner, config form grids (lines 91–248), and mix/toggles/queue sections (lines 249–405).
- **Design:**
  1. Create `packages/userscript-hud/src/ui/hudDomSections.ts` (~235 lines) exporting two pure Trusted-Types-safe builder helpers:
     - `buildHudRepoAndAccountFormSection(body: HTMLElement, config: HudConfig, state: HudState, initialFullRepo: string)`
     - `buildHudMixTogglesAndQueueSection(body: HTMLElement, config: HudConfig, state: HudState)`
  2. In `packages/userscript-hud/src/ui/hudDomTree.ts` (~245 lines), call those two section builders inside `buildHudDomTree(config, state): HudDomElements` and return the exact same `HudDomElements` object shape.
- **Exit Condition:** `hudDomTree.ts` and `hudDomSections.ts` are both `< 260` lines, contain zero raw `.innerHTML` assignments, and pass all HUD layout/canvas/review tests.

---

### Wave 3 — Lockstep Bundle Rebuilds, Verification Gate & Post-Approval Live Deployment Runbook

`[Score: 3/10 | Tier: FLASH | Depends on: Waves 1–2]`

#### Step 3.1 — Rebuild Bundles & Run Full Multi-Package Verification Gate

- **Design:**
  1. Rebuild `packages/local-cli/dist/cli.mjs` (`npm --prefix packages/local-cli run build`) so the `x-goog-api-key` header change from Step 1.2 is reflected in the built CLI bundle.
  2. Rebuild `gemini-bridge.user.js` (`npm --prefix packages/userscript-hud run build`) so `hudDomSections.ts` is bundled into `packages/userscript-hud/dist/gemini-bridge.user.js` and copied to root `gemini-bridge.user.js`.
  3. Run typechecks across all 3 packages (`edge-worker`, `userscript-hud`, `local-cli`).
  4. Run `node scripts/patches_and_tests/run-regressions.mjs` (`28/28 PASS`).
  5. Run `node scripts/patches_and_tests/worker-smoke.mjs` (`14/14 PASS`, verifying `overLimitFilesCount === 0` and max file line count `< 455`).
- **Exit Condition:** All 3 typechecks, 28 regression suites, and 14 smoke probes pass with 0 errors.

#### Step 3.2 — Coordinator Checkpoint & Post-Approval Live Cloudflare Worker Deployment Runbook

- **Design:**
  - Present the exact Hard-Stop deployment commands to synchronize live Cloudflare Worker 1 (`gemini-git-bridge`) and Worker 2 (`gemini-git-bridge-account2`) from `0.80.44` to the new lockstep version and update `scripts/patches_and_tests/worker-baseline.json`:
    1. `npx wrangler deploy` (in `packages/edge-worker`)
    2. `npx wrangler deploy --env account2` (in `packages/edge-worker`)
    3. `node scripts/patches_and_tests/worker-smoke.mjs --write-baseline`
    4. `git push origin <currentBranch>`

---

## 2. File Inventory

1. **`session-changes.diff`** (deleted — temporary 8,665-line root diff dump)

   - Instruction: Delete file from repository root so it cannot be staged or mixed.

2. **`.gitignore`** (96 lines)

   - Anchor L81–87:
     ```gitignore
     # Repomix & Context Bundles
     repomix-output/
     repomix_*/
     *bundle*.txt
     *.bundle
     repmixBridge.txt
     ```
   - Instruction: Append `repo-mix*.txt`, `session-changes.diff`, and `public/assets/aistudio/` under `# Repomix & Context Bundles`.

3. **`.repomixignore.cf`** (6 lines)

   - Anchor L1–6:
     ```gitignore
     # ==============================================================================
     # .repomixignore.cf — Cloudflare Worker-specific overrides
     # ==============================================================================
     gemini-bridge.user.js
     cf-gemini-git-bridge/
     ```
   - Instruction: Append `session-changes.diff`, `repo-mix*.txt`, and `public/assets/aistudio/`.

4. **`packages/edge-worker/src/modules/mixerTarFilters.ts`** (new file, ~190 lines)

   - Anchor (extracted from `mixerTarScan.ts` L13–180):
     ```ts
     export function isDefaultIgnoredPath(normalizedPath: string): boolean
     export function shouldSkipTarEntry(...): { skip: boolean; reason?: ... }
     export function extractHeadOidFromPaxHeader(paxText: string): string | null
     ```
   - Instruction: Extract TAR filter types, constants, and predicates from `mixerTarScan.ts`, and extend `isDefaultIgnoredPath` to ignore `session-changes.diff`, `/^repo-mix(?:\.part\d+)?(?:_[0-9a-f]+)?\.(?:txt|xml)$/i`, and `public/assets/aistudio/*`.

5. **`packages/edge-worker/src/modules/mixerTarScan.ts`** (474 lines → ~300 lines)

   - Anchor L13–186:
     ```ts
     export interface TarScanOptions { ... }
     ...
     export async function scanTarGzipStream(
     ```
   - Instruction: Replace lines 13–180 with imports and re-exports from `./mixerTarFilters`.

6. **`packages/edge-worker/src/modules/syntaxScannerHelpers.ts`** (new file, ~180 lines)

   - Anchor (extracted from `syntaxScanner.ts` L1–112 & L445–472):
     ```ts
     export function registerOxcWasmParser(parser: OxcWasmParser | null): void
     export function validateJson(filePath: string, content: string, getSnippet: (l: number) => string): LinterError[]
     export async function runOxcWasm(filePath: string, content: string, getSnippet: (l: number) => string): Promise<LinterError[] | null>
     export function appendEofAndBracketDiagnostics(...): void
     ```
   - Instruction: Extract JSON/OXC pre-validators, lexer constants/types, and EOF/unclosed-bracket diagnostics into `syntaxScannerHelpers.ts`.

7. **`packages/edge-worker/src/modules/syntaxScanner.ts`** (475 lines → ~310 lines)

   - Anchor L1–118 & L445–474:
     ```ts
     export async function validateSyntaxInWorker(
       filePath: string,
       content: string,
     ): Promise<LinterError[]>;
     ```
   - Instruction: Import and re-export types/helpers from `./syntaxScannerHelpers` and delegate EOF/bracket diagnostics to `appendEofAndBracketDiagnostics`.

8. **`packages/userscript-hud/src/ui/hudDomSections.ts`** (new file, ~235 lines)

   - Anchor (extracted from `hudDomTree.ts` L91–405):
     ```ts
     export function buildHudRepoAndAccountFormSection(
       body: HTMLElement,
       config: HudConfig,
       state: HudState,
       initialFullRepo: string,
     );
     export function buildHudMixTogglesAndQueueSection(
       body: HTMLElement,
       config: HudConfig,
       state: HudState,
     );
     ```
   - Instruction: Extract the form grid rows and mix/toggles/queue DOM builders into `hudDomSections.ts` using `createHudElement` only (zero `.innerHTML`).

9. **`packages/userscript-hud/src/ui/hudDomTree.ts`** (461 lines → ~245 lines)

   - Anchor L8–460:
     ```ts
     export function buildHudDomTree(
       config: HudConfig,
       state: HudState,
     ): HudDomElements;
     ```
   - Instruction: Delegate form and toggle/queue section construction to `buildHudRepoAndAccountFormSection` and `buildHudMixTogglesAndQueueSection`.

10. **`packages/edge-worker/src/modules/webhookHandler.ts`** (418 lines)

    - Anchor L255–260:
      ```ts
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiApiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
      ```
    - Instruction: Remove `?key=${geminiApiKey}` from the URL and add `'x-goog-api-key': geminiApiKey` to `headers`.

11. **`packages/local-cli/src/localRunner.ts`** (292 lines)

    - Anchor L82–86:
      ```ts
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      ```
    - Instruction: Remove `?key=${apiKey}` from `endpoint` and add `'x-goog-api-key': apiKey` to `headers`.

12. **`scripts/patches_and_tests/worker-smoke.mjs`** (1074 lines)

    - Anchor L45–55:
      ```js
        'packages/local-cli/src/cli.ts',
        '_v1_backup/gemini-bridge.user.js',
        '_v1_backup/cf-gemini-git-bridge/src/patch.ts'
      ];
      const missing = requiredFiles.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
      ```
    - Instruction: Move `_v1_backup/*` entries into `optionalLegacyBackupFiles` so Probe 1 passes in clean checkouts while reporting `v1BackupPresent`.

13. **`scripts/patches_and_tests/test-mix-extra-files.mjs`** & **`scripts/patches_and_tests/test-worker-security-hygiene.mjs`**

    - Instruction: Add unit assertions for `isDefaultIgnoredPath` (`session-changes.diff`, `repo-mix*.txt`, `public/assets/aistudio/*`) and `x-goog-api-key` header usage (zero `:generateContent?key=` URLs).

14. **`Gemini-to-GitHub-Bridge.info`** (145 lines) & **`plans/STATE.md`**

    - Anchor `Gemini-to-GitHub-Bridge.info` L125:
      ```markdown
      - **Atomic Batch Commit (`⚡ Apply All`):** Coalesces all valid patches across multiple files into **one single atomic batch commit** via GitHub GraphQL `createCommitOnBranch`. If unresolvable paths exist, a sequential FIFO fail-fast fallback applies.
      ```
    - Instruction: Update L125 to reflect unified holistic missing-path aggregation into the manual repair prompt; update `plans/STATE.md` with Plan 22 status and current lockstep version.

15. **`packages/local-cli/dist/cli.mjs`**, **`packages/userscript-hud/dist/gemini-bridge.user.js`**, **`gemini-bridge.user.js`**
    - Instruction: Rebuild in Wave 3 to preserve bundle parity in Smoke Probe 10.

---

## 3. Risk & Complexity

| Wave / Step                                                                           | Blast Radius & Risk                                                                      |  Score   |     Tier     | Notes                                                                                   |
| :------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------- | :------: | :----------: | :-------------------------------------------------------------------------------------- |
| **Wave 1** (Hygiene, `x-goog-api-key`, Probe 1, Docs/STATE)                           | Low — additive ignore filters, standard Gemini header, test/doc updates                  |   4/10   |   `FLASH`    | All changes covered by existing + extended regression tests                             |
| **Wave 2** (Top-3 `< 500`-Line Splits: `mixerTarScan`, `syntaxScanner`, `hudDomTree`) | Low-Medium — pure structural extraction with re-exports preserving all public signatures |   5/10   |   `FLASH`    | Drops max file line count from 475L to 454L (`mixer.ts`), and top-3 targets to `< 325L` |
| **Wave 3** (Bundle Rebuilds, 28 Regressions, 14 Smoke Probes, Live Deploy Runbook)    | Low — deterministic verification & operator-gated deploy commands                        |   3/10   | `FLASH_LITE` | Respects Hard Stop on `wrangler deploy` and `git push`                                  |
| **Combined**                                                                          | **Low-Medium**                                                                           | **5/10** | **`FLASH`**  | Fully Flash-viable (`<= 6/10` per step)                                                 |

---

## 4. Optimization Hint

- **Execution Mode:** Run via `#exec-wave plan-20261127235747-fkv8` (or `#exec plan-20261127235747-fkv8 all`).
- Wave 1 and Wave 2 touch disjoint logic except for `mixerTarScan.ts` (`isDefaultIgnoredPath`), so running Wave 1 followed by Wave 2 (or combining Step 1.1's `isDefaultIgnoredPath` update directly into `mixerTarFilters.ts` during Wave 2) avoids double-editing `mixerTarScan.ts`.

---

## 5. Checkpoint Policy

- **Touched Packages:** `packages/edge-worker`, `packages/userscript-hud`, `packages/local-cli`, `scripts/patches_and_tests/`, root config/docs.
- **Verification Gate (Single-Action Protocol):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `npm --prefix packages/userscript-hud run typecheck`
  3. `npm --prefix packages/local-cli run typecheck`
  4. `npm --prefix packages/local-cli run build`
  5. `npm --prefix packages/userscript-hud run build`
  6. `node scripts/patches_and_tests/run-regressions.mjs` (`28/28 PASS`)
  7. `node scripts/patches_and_tests/worker-smoke.mjs` (`14/14 PASS`)
  8. `git diff --check`
- **Hard Stop:** Coordinator creates local Conventional Commit only when running `#exec` / `#exec-wave`; never runs `git push` or `npx wrangler deploy` without explicit operator approval.

---

## 6. Acceptance & Invariant Checklist

1. **Context-Pollution Invariant:** `session-changes.diff` no longer exists in the workspace root, and `isDefaultIgnoredPath()` returns `true` for `session-changes.diff`, `repo-mix.part1_07e8284f.txt`, and `public/assets/aistudio/repo-mix_618cf036.txt`.
2. **Gemini Header Invariant:** `grep -rn "generateContent?key=" packages/` returns `0` matches; both `webhookHandler.ts` and `localRunner.ts` send `'x-goog-api-key'`.
3. **Clean-Clone Smoke Invariant:** `node scripts/patches_and_tests/worker-smoke.mjs` exits `0` (`14/14 PASS`) in environments without `_v1_backup/`.
4. **Modularity Headroom Invariant:** `mixerTarScan.ts`, `mixerTarFilters.ts`, `syntaxScanner.ts`, `syntaxScannerHelpers.ts`, `hudDomTree.ts`, and `hudDomSections.ts` are each `< 325` lines, and Probe 10 reports `overLimitFilesCount === 0`.
5. **Lockstep Bundle Parity Invariant:** Root `gemini-bridge.user.js` and `packages/userscript-hud/dist/gemini-bridge.user.js` are byte-identical, and `packages/local-cli/dist/cli.mjs` passes Probe 10 parity markers.
