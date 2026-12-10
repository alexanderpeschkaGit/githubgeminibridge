# Plan 18: AI Studio Activation & Platform-Adaptive RepoMix Limits

> **Status:** `READY_FOR_EXECUTION` (Reviewed & adapted against live codebase `v0.80.27`)
> **Recommended Workflow:** `#exec-wave` > **Recommended Execution Model:** `PRO` (Wave 1 Core Chunker) + `FLASH` (Wave 2 HUD, DOM & Regressions)
> **Flash-Only Viability:** NO — Refactoring `mixChunker.ts` / `mixContinuation.ts` budget ladders, legacy byte/token ceilings, and preserving 100% Gemini backward compatibility + `< 500`-line modularity requires `PRO` reasoning in Wave 1.
> **Complexity Assessment:** `7/10`

---

## 0. Plan Review & Key Adaptations (Compared to Initial Draft)

A codebase audit against `v0.80.27` uncovered **6 critical gaps** in the initial draft that are resolved in this plan:

1. **Legacy Byte/Token Ceilings Would Silently Cap AI Studio at 500k Chars:**
   - `mixChunker.ts` currently computes `Math.min(maxChunkChars, maxChunkBytes, maxChunkTokens * 4, hardLimit)` with `DEFAULT_MAX_CHUNK_BYTES = 524_288` and `DEFAULT_MAX_CHUNK_TOKENS = 125_000` (`500_000` chars).
   - **Adaptation:** Derive default byte/token ceilings from the active platform's `hardLimit` (or only apply `maxChunkBytes` / `maxChunkTokens` when explicitly provided in `MixRequest`).
2. **Hardcoded `95_000` Budget Ladder Step Breaks AI Studio Escalation:**
   - Both `mixChunker.ts` (L315) and `mixContinuation.ts` (L191) hardcode `Math.min(95_000, hardLimit)`. On AI Studio (`effectiveMaxChars = 950_000`), this would insert a smaller `95_000` step into the ladder.
   - **Adaptation:** Use `limits.escalateChars` (`95_000` for Gemini, `980_000` for AI Studio) and only escalate to steps `> effectiveMaxChars`.
3. **Preserve Exported Constants & Enforce `< 500`-Line Invariant (`Probe 10`):**
   - `mixChunker.ts` is already **457 lines** (hard limit: `< 500` lines). Adding platform config inline risks breaching Probe 10, and removing `HARD_GEMINI_CHAR_LIMIT` / `MAX_GEMINI_PARTS` / `DEFAULT_MAX_CHUNK_CHARS` / `MAX_CONTINUATION_PARTS` breaks existing tests unnecessarily. Also, `packFilesIntoBuckets` in `mixSerializer.ts` **already** takes `maxParts` and `partBudget` as parameters.
   - **Adaptation:** Extract a shared SSOT module `shared/platformLimits.ts` (consumed by both `edge-worker` and `userscript-hud`) and keep existing Gemini constant exports as aliases to `PLATFORM_MIX_LIMITS.gemini.*`. `buildChunkedMixXml` defaults to `'gemini'` when `clientPlatform` is omitted.
4. **Cross-Host `GM_setValue` Storage Pollution (`max_chunk_chars`):**
   - Tampermonkey `GM_getValue('max_chunk_chars')` is shared across `gemini.google.com` and `aistudio.google.com`. A saved Gemini value (`85000`) would override AI Studio's default (`950000`), and vice versa. Furthermore, `workerClient.ts` L172 hardcodes `cfg.maxChunkChars !== 85000` (which would disable `canEscalateBudget` on AI Studio) and `hudConfigBindings.ts` hardcodes fallback `85000`.
   - **Adaptation:** Scope storage by platform (`max_chunk_chars` for Gemini/legacy, `aistudio_max_chunk_chars` for AI Studio), compare against `limits.defaultChars` in `workerClient.ts`, and update `hudConfigBindings.ts` to use platform limits.
5. **Hardcoded Continuation Batch Size (`10`) in `hudMixAction.ts` AND `hudRender.ts`:**
   - `hudMixAction.ts` (L56, L61–62, L110) and `hudRender.ts` (L157–158) hardcode `10` and `11` for continuation batch slicing and labels.
   - **Adaptation:** Drive continuation batch size (`slice(0, limits.maxParts)`), slot warning threshold (`>= limits.maxParts - 1`), and part-range labels dynamically from `getPlatformMixLimits(detectClientPlatform())`.
6. **AI Studio Activation & DOM Hardening (`aistudio.google.com`):**
   - `build-userscript.mjs` already includes `@match https://aistudio.google.com/*` and `injector.ts` already includes `ms-autosize-textarea textarea` and `ms-run-button button`.
   - **Adaptation:** Add `ms-code-block` support in `harvester.ts` (`resolveCodeBlockScope` + `scanDOM`) so inline `🔍 Check Patch` / `⚡ Push Patch` buttons attach cleanly to AI Studio code block headers instead of falling back to absolute overlays; include userscript bundle rebuild (`build-userscript.mjs`) so `dist/gemini-bridge.user.js` and root `gemini-bridge.user.js` stay byte-identical.

---

## 1. Platform Limit Matrix (`shared/platformLimits.ts`)

| Limit / Parameter      | `'gemini'` (`gemini.google.com`, default) | `'aistudio'` (`aistudio.google.com`) | Notes                                                  |
| :--------------------- | :---------------------------------------: | :----------------------------------: | :----------------------------------------------------- |
| `defaultChars`         |                 `85_000`                  |              `950_000`               | Default target budget per `.txt` part                  |
| `escalateChars`        |                 `95_000`                  |              `980_000`               | Intermediate step in `budgetLadder`                    |
| `hardLimit`            |                 `100_000`                 |             `1_000_000`              | Absolute per-part character ceiling (~1 MB `.txt`)     |
| `maxParts`             |                   `10`                    |                 `50`                 | Max primary parts per prompt turn                      |
| `maxContinuationParts` |                   `40`                    |                `100`                 | Pre-packed continuation parts for follow-up turns      |
| `maxTreeChars`         |                 `14_000`                  |               `40_000`               | Part 1 `<file_tree>` character cap                     |
| `label`                |                `'Gemini'`                 |            `'AI Studio'`             | Used in HUD labels, slot warnings & truncation notices |

> **RAM Safety Invariant (Unchanged):**
> Keep `MAX_TOTAL_TAR_BYTES = 24 * 1024 * 1024` (24 MB) and the single-file `512 KB` skip threshold in `packages/edge-worker/src/modules/mixerTarScan.ts` **unchanged**. 24 MB source + XML serialization stays safely within the 128 MB Cloudflare Worker memory limit while allowing AI Studio to pack an entire repo into 1–3 large `.txt` attachments instead of 10+ fragmented parts.

---

## 2. Architecture & Execution Steps

### Wave 1 — Shared Contracts & Edge-Worker Chunker (`PRO`, Sequential)

#### Step 1: Shared Platform Limits & Type Contracts `[Score: 2/10 | Tier: FLASH_LITE | Independent]`

- **Create `shared/platformLimits.ts`:**
  - Export `type ClientPlatform = 'gemini' | 'aistudio'`.
  - Export `interface PlatformMixLimits` (`platform`, `label`, `defaultChars`, `escalateChars`, `hardLimit`, `maxParts`, `maxContinuationParts`, `maxTreeChars`).
  - Export `PLATFORM_MIX_LIMITS: Record<ClientPlatform, PlatformMixLimits>`.
  - Export `getPlatformMixLimits(platform?: ClientPlatform): PlatformMixLimits` (defaults to `'gemini'` for `undefined` or unknown values).
- **Edit `shared/types.ts`:**
  - Re-export `ClientPlatform`, `PlatformMixLimits`, `PLATFORM_MIX_LIMITS`, `getPlatformMixLimits` from `./platformLimits`.
  - Add `clientPlatform?: ClientPlatform;` to `MixRequest`.
  - Update comments on `MixRequest.maxChunkChars` / `enableContinuation` to reflect platform-adaptive limits.

#### Step 2: Dynamic Platform Limits in Edge-Worker Chunker `[Score: 7/10 | Tier: PRO | Depends on: Step 1]`

- **Edit `packages/edge-worker/src/modules/mixChunker.ts` (keep `< 480` lines!):**
  - Import `getPlatformMixLimits`, `PLATFORM_MIX_LIMITS`, and `ClientPlatform` from `../types`.
  - Keep `DEFAULT_MAX_CHUNK_CHARS`, `HARD_GEMINI_CHAR_LIMIT`, `MAX_GEMINI_PARTS` exported as aliases to `PLATFORM_MIX_LIMITS.gemini.*` for 100% backward compatibility.
  - Add `clientPlatform?: ClientPlatform` to `ChunkMixInput`.
  - Resolve `const limits = getPlatformMixLimits(input.clientPlatform);` at the start of `buildChunkedMixXml`.
  - Fix ceiling calculation so legacy `DEFAULT_MAX_CHUNK_BYTES` / `DEFAULT_MAX_CHUNK_TOKENS` do **not** clamp AI Studio:
    - Only apply `input.maxChunkBytes` / `input.maxChunkTokens * 4` when explicitly passed (or default them to `limits.hardLimit` and `Math.ceil(limits.hardLimit / 4)`).
    - `canEscalateBudget` checks `(input.maxChunkChars === undefined || input.maxChunkChars === limits.defaultChars) && input.maxChunkBytes === undefined && input.maxChunkTokens === undefined`.
  - Replace internal references to `HARD_GEMINI_CHAR_LIMIT`, `MAX_GEMINI_PARTS`, `DEFAULT_MAX_CHUNK_CHARS`, `MAX_CONTINUATION_PARTS`, `14_000`, and `95_000` with `limits.hardLimit`, `limits.maxParts`, `limits.defaultChars`, `limits.maxContinuationParts`, `limits.maxTreeChars`, and `limits.escalateChars`.
  - Filter `budgetLadder` so escalation steps are strictly `>= effectiveMaxChars` and deduplicated.
  - Pass `maxContinuationParts: limits.maxContinuationParts` and `escalateChars: limits.escalateChars` to `buildContinuationParts(...)`.
  - Pass `platformLabel: limits.label` to `buildTruncationNotice(...)`.
- **Edit `packages/edge-worker/src/modules/mixContinuation.ts`:**
  - Keep `export const MAX_CONTINUATION_PARTS = PLATFORM_MIX_LIMITS.gemini.maxContinuationParts;` for backward compatibility.
  - Add optional `maxContinuationParts?: number` (default `MAX_CONTINUATION_PARTS`) and `escalateChars?: number` to `BuildContinuationPartsParams`.
  - Use `const maxContParts = params.maxContinuationParts ?? MAX_CONTINUATION_PARTS;` throughout `buildContinuationParts` instead of the module constant.
  - Replace hardcoded `Math.min(95_000, hardLimit)` in `budgetLadder` with `params.escalateChars` (filtered to `> effectiveMaxChars && < hardLimit`).
- **Edit `packages/edge-worker/src/modules/mixSelection.ts`:**
  - Add optional `platformLabel?: string` (default `'Gemini'`) to `TruncationSummary` and use it in `buildTruncationNotice`: `RepoMix is TRUNCATED to fit ${platformLabel}'s ${summary.availableParts}-file attachment limit.`
- **Edit `packages/edge-worker/src/modules/mixer.ts`:**
  - Forward `clientPlatform: req.clientPlatform` into `buildChunkedMixXml(...)`.

---

### Wave 2 — Userscript HUD, AI Studio DOM & Regression Tests (`FLASH`, Concurrent)

#### Step 3: Platform Detection, Scoped Storage & HUD Updates `[Score: 5/10 | Tier: FLASH | Depends on: Step 1]`

- **Create `packages/userscript-hud/src/services/platform.ts`** (tiny focused helper, `< 40` lines):
  - Export `detectClientPlatform(hostname?: string): ClientPlatform` (`hostname === 'aistudio.google.com'` → `'aistudio'`, else `'gemini'`).
  - Export `getActivePlatformLimits(hostname?: string): PlatformMixLimits`.
  - Export `getMaxChunkCharsStorageKey(platform?: ClientPlatform): string` (`'aistudio_max_chunk_chars'` for AI Studio, `'max_chunk_chars'` for Gemini).
- **Edit `packages/userscript-hud/src/services/storage.ts`:**
  - In `loadHudConfig()`: read `maxChunkChars` from `getMaxChunkCharsStorageKey(platform)` with fallback `limits.defaultChars` and clamp `[10_000, limits.hardLimit]` (or `[10_000, 2_000_000]` with default `limits.defaultChars`).
  - In `saveHudConfig()`: write `cfg.maxChunkChars` to `getMaxChunkCharsStorageKey(platform)`.
- **Edit `packages/userscript-hud/src/services/workerClient.ts`:**
  - In `requestRepoMix()`: detect `clientPlatform = req?.clientPlatform ?? detectClientPlatform()`, include `clientPlatform` in payload, and omit `maxChunkChars` when `cfg.maxChunkChars === limits.defaultChars` (instead of hardcoded `85000`).
- **Edit `packages/userscript-hud/src/ui/hudDomTree.ts`:**
  - Render dynamic label: `Max Chunk Chars (${limits.label}: ${limits.defaultChars.toLocaleString()}, Max ${limits.maxParts} Parts)`.
  - Set `maxChunkCharsInput.max = String(limits.hardLimit)` and default value to `String(config.maxChunkChars || limits.defaultChars)`.
- **Edit `packages/userscript-hud/src/ui/hudConfigBindings.ts`:**
  - Replace hardcoded `85000` / `2000000` fallback in `dom.maxChunkCharsInput.onchange` with `limits.defaultChars` and `limits.hardLimit`.
- **Edit `packages/userscript-hud/src/ui/hudMixAction.ts` & `packages/userscript-hud/src/ui/hudRender.ts`:**
  - Replace hardcoded `10` / `11` / `9` / `'Gemini'` with `limits.maxParts`, `nextContinuation[0].partIndex`, `limits.maxParts - 1`, and `limits.label`:
    - `hudMixAction.ts`: continuation hint (`Parts ${first}–${last}`), slot warning (`res.parts.length >= Math.max(1, limits.maxParts - 1)`), and `state.continuationQueue.slice(0, limits.maxParts)`.
    - `hudRender.ts`: `const nextBatch = state.continuationQueue.slice(0, limits.maxParts);` and `first = nextBatch[0]?.partIndex ?? (limits.maxParts + 1)`.
- **Edit `packages/userscript-hud/src/dom/harvester.ts` (keep `< 500` lines; currently 486 lines!):**
  - Extend `resolveCodeBlockScope` and `scanDOM` selector to recognize `ms-code-block` alongside `code-block` for clean AI Studio inline button attachment (do not add bloat; keep net line delta ≤ +4 lines).
- **Rebuild Userscript Bundle:**
  - Run `node packages/userscript-hud/scripts/build-userscript.mjs` (or with `--bump=patch` when preparing a release) so `packages/userscript-hud/dist/gemini-bridge.user.js` and root `gemini-bridge.user.js` stay byte-identical.

#### Step 4: Regression Tests & Verification `[Score: 5/10 | Tier: FLASH | Depends on: Step 2, Step 3]`

- **Keep existing Gemini regression suites green without weakening assertions:**
  - `scripts/patches_and_tests/test-metadata-budget-hard-limit.mjs`
  - `scripts/patches_and_tests/test-mix-capacity.mjs`
  - `scripts/patches_and_tests/test-mix-continuation-and-hud-layout.mjs`
  - `scripts/patches_and_tests/worker-smoke.mjs`
- **Add new regression suite `scripts/patches_and_tests/test-aistudio-platform-limits.mjs`** (and register it in `scripts/patches_and_tests/run-regressions.mjs`):
  1. `clientPlatform: undefined` and `clientPlatform: 'gemini'` strictly enforce `100_000` char hard limit, `10` primary parts, `40` continuation parts.
  2. `clientPlatform: 'aistudio'` packs > 500k chars into a single part (verifying the legacy 500k token/byte cap bug is gone!) up to `1_000_000` chars without splitting prematurely.
  3. `clientPlatform: 'aistudio'` scales up to `50` primary parts without truncation and pre-packs continuation parts starting at Part `51` (up to `100` continuation parts, Parts `51..150`).
  4. `budgetLadder` on AI Studio escalates cleanly (`950_000 -> 980_000 -> 1_000_000`) and never tries `95_000`.
  5. HUD platform detection & storage isolation: `aistudio.google.com` defaults `maxChunkChars` to `950_000` (using `aistudio_max_chunk_chars`) without overwriting Gemini's `85_000` (`max_chunk_chars`), `requestRepoMix` sends `clientPlatform: 'aistudio'`, and `hudDomTree`/`hudRender` display AI Studio labels and 50-part continuation batches.
- **Sync Rules & State:**
  - Update `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`, and `plans/STATE.md` once verified.

---

## 3. File Inventory

| File                                                                                | Action                                                                               | Wave / Step |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- | :---------: |
| `shared/platformLimits.ts`                                                          | **Create** — SSOT platform limit matrix & resolver                                   |   W1 / S1   |
| `shared/types.ts`                                                                   | **Edit** — Re-export limits, add `clientPlatform` to `MixRequest`                    |   W1 / S1   |
| `packages/edge-worker/src/modules/mixChunker.ts`                                    | **Edit** — Dynamic limits, fix byte/token cap & ladder, keep aliases (`< 480` lines) |   W1 / S2   |
| `packages/edge-worker/src/modules/mixContinuation.ts`                               | **Edit** — Parameterize `maxContinuationParts` & `escalateChars`, keep alias         |   W1 / S2   |
| `packages/edge-worker/src/modules/mixSelection.ts`                                  | **Edit** — Dynamic `platformLabel` in `buildTruncationNotice`                        |   W1 / S2   |
| `packages/edge-worker/src/modules/mixer.ts`                                         | **Edit** — Forward `req.clientPlatform` to `buildChunkedMixXml`                      |   W1 / S2   |
| `packages/userscript-hud/src/services/platform.ts`                                  | **Create** — `detectClientPlatform`, `getActivePlatformLimits`, storage key helper   |   W2 / S3   |
| `packages/userscript-hud/src/services/storage.ts`                                   | **Edit** — Platform-scoped `max_chunk_chars` storage & defaults                      |   W2 / S3   |
| `packages/userscript-hud/src/services/workerClient.ts`                              | **Edit** — Send `clientPlatform` & platform-aware `maxChunkChars` omission           |   W2 / S3   |
| `packages/userscript-hud/src/ui/hudDomTree.ts`                                      | **Edit** — Dynamic platform limit label & input `max`/default                        |   W2 / S3   |
| `packages/userscript-hud/src/ui/hudConfigBindings.ts`                               | **Edit** — Platform-aware fallback & clamp on `maxChunkCharsInput`                   |   W2 / S3   |
| `packages/userscript-hud/src/ui/hudMixAction.ts`                                    | **Edit** — Dynamic `maxParts` for slot warning & continuation batching               |   W2 / S3   |
| `packages/userscript-hud/src/ui/hudRender.ts`                                       | **Edit** — Dynamic `maxParts` for `continueMixBtn` batch preview                     |   W2 / S3   |
| `packages/userscript-hud/src/dom/harvester.ts`                                      | **Edit** — Support `ms-code-block` selector for AI Studio (`< 500` lines)            |   W2 / S3   |
| `packages/userscript-hud/dist/gemini-bridge.user.js` + root `gemini-bridge.user.js` | **Rebuild** — via `build-userscript.mjs` (byte-identical)                            |   W2 / S3   |
| `scripts/patches_and_tests/test-aistudio-platform-limits.mjs`                       | **Create** — Dedicated AI Studio + backward-compat regression suite                  |   W2 / S4   |
| `scripts/patches_and_tests/run-regressions.mjs`                                     | **Edit** — Register new AI Studio suite                                              |   W2 / S4   |

---

## 4. Checkpoint & Verification Gate (Single-Action Commands)

Touched packages: `shared`, `packages/edge-worker`, `packages/userscript-hud`, `scripts/patches_and_tests`.

Run sequentially (never chain with `&&` or `;` on Windows PowerShell):

1. `npx tsc --noEmit -p packages/edge-worker/tsconfig.json`
2. `npx tsc --noEmit -p packages/userscript-hud/tsconfig.json`
3. `npx tsc --noEmit -p packages/local-cli/tsconfig.json`
4. `node packages/userscript-hud/scripts/build-userscript.mjs`
5. `node scripts/patches_and_tests/run-regressions.mjs`
6. `node scripts/patches_and_tests/worker-smoke.mjs` _(verifies Probe 10: all TS files `< 500` lines + userscript bundle byte-identity)_

> **Hard Stops (Ask User First):**
>
> - Do **not** run `npx wrangler deploy` (Worker 1 & 2) or `git push` without explicit user approval.
> - Live browser verification on `https://aistudio.google.com/` should confirm that `ClipboardEvent('paste')` attaches `.txt` files on the current AI Studio UI; if AI Studio ignores synthetic `paste` for files, add a `<input type="file">` / `drop` fallback in `injector.ts` as a follow-up.

---

## 5. Acceptance & Invariant Checklist

- [ ] `gemini.google.com` (and omitted `clientPlatform`) strictly enforces `85_000` default / `100_000` hard limit / `10` primary parts / `40` continuation parts.
- [ ] `aistudio.google.com` sends `clientPlatform: 'aistudio'`, defaults to `950_000` chars (`1_000_000` hard limit), scales up to `50` primary parts + `100` continuation parts (Parts `51..150`), and is **not** clamped by legacy 500k byte/token defaults.
- [ ] `max_chunk_chars` overrides in GM storage do not leak between Gemini Web and AI Studio.
- [ ] `MAX_TOTAL_TAR_BYTES` (`24 MB`) and per-file `512 KB` skip threshold in `mixerTarScan.ts` remain untouched (128 MB Cloudflare Worker RAM protection).
- [ ] Every active `.ts` file remains strictly `< 500` lines (especially `mixChunker.ts` and `harvester.ts`), and root `gemini-bridge.user.js` is byte-identical to `dist/gemini-bridge.user.js`.
- [ ] All existing regression suites + new `test-aistudio-platform-limits.mjs` + `worker-smoke.mjs` pass.
