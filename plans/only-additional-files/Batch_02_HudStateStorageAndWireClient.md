# Batch 02 — HUD State, Storage & Wire Client (`onlyIncludeFiles`)

- **Recommended Antigravity Setting:** `Orchestrator (Neon)` · **Thinking: Medium**
- **Escalation Trigger:** If typecheck or any test fails after 2 consecutive self-healing attempts, raise Thinking to `High` or escalate to `Orchestrator (Carbon)` with the exact error trace.
- **Scope:** HUD config/state types, `only_include_files` storage persistence + empty-list invariant, `requestRepoMix` payload scoping, `buildBatchFormulaPrompt` formatting, and corresponding offline unit tests.

---

## Pre-Flight Read (Mandatory Before Editing)

1. `agents.md` and `.agents/rules/userscript-shadow-hud.md`
2. `plans/only-additional-files/01_ROADMAP.md` and `plans/only-additional-files/HANDOFF_STATE.md`
3. `packages/userscript-hud/src/types.ts` (131 lines)
4. `packages/userscript-hud/src/services/storage.ts` (347 lines)
5. `packages/userscript-hud/src/services/workerClient.ts` (283 lines)
6. `packages/userscript-hud/src/services/batchFormula.ts` (34 lines)
7. `scripts/patches_and_tests/test-only-include-files.mjs` (created in Batch 01)

---

## Tasks

### Task 2.1 — Extend HUD Config & State Types (`packages/userscript-hud/src/types.ts`)
- **Line Budget:** `131 -> ~133` lines (limit `< 500`).
- **Anchor Snippets:**
  ```ts
    includePaths: string[];
    includeFiles: string[];
    persistToGitHub: boolean;
  ```
  ```ts
      diffChars?: number;
      diffTruncated?: boolean;
    } | null;
  ```
- **Implementation:**
  1. Add `onlyIncludeFiles: boolean;` to `HudConfig` directly beneath `includeFiles: string[];`.
  2. Add `onlyIncludeFiles?: boolean;` to `HudState['lastMixStats']` directly beneath `diffTruncated?: boolean;`.

### Task 2.2 — Persist & Normalize `only_include_files` (`packages/userscript-hud/src/services/storage.ts`)
- **Line Budget:** `347 -> ~358` lines (limit `< 500`).
- **Anchor Snippets:**
  ```ts
    includePaths: [],
    includeFiles: [],
    persistToGitHub: false,
  ```
  ```ts
    if (cfg.includeFiles !== undefined) {
      const normalized = normalizeIncludeFileList(updated.includeFiles);
      setStoredValue('include_files', JSON.stringify(normalized));
      updated.includeFiles = normalized;
    }
  ```
- **Implementation:**
  1. Add `onlyIncludeFiles: false,` to `DEFAULT_HUD_CONFIG`.
  2. In `loadHudConfig()`: read `onlyIncludeFilesStr = getStoredValue('only_include_files', 'false')` and compute `const onlyIncludeFiles = onlyIncludeFilesStr === 'true' && includeFiles.length > 0;` so stale stored `"true"` with an empty `include_files` list always normalizes to `false`.
  3. In `saveHudConfig()`: directly **after** the `if (cfg.includeFiles !== undefined)` block (preserving PAT guardrail rejection order so a rejected PAT throws before mutating storage), add:
     - Whenever `cfg.onlyIncludeFiles !== undefined || cfg.includeFiles !== undefined`, compute `normalizedOnly = (cfg.onlyIncludeFiles ?? current.onlyIncludeFiles) === true && updated.includeFiles.length > 0`, assign `updated.onlyIncludeFiles = normalizedOnly`, and call `setStoredValue('only_include_files', normalizedOnly ? 'true' : 'false')`.
  4. Keep `only_include_files` global (not profile-scoped), matching `include_files`.

### Task 2.3 — Scope `requestRepoMix` Wire Payload (`packages/userscript-hud/src/services/workerClient.ts`)
- **Line Budget:** `283 -> ~295` lines (limit `< 500`).
- **Anchor Snippet:**
  ```ts
    const effectiveIncludeFiles = req?.includeFiles ?? cfg.includeFiles;
    const onlyLast = req?.onlyLastCommits ?? cfg.onlyLastCommits;
  ```
- **Implementation:**
  1. Compute `hasIncludeFiles = Array.isArray(effectiveIncludeFiles) && effectiveIncludeFiles.length > 0` and `onlyIncludeFiles = (req?.onlyIncludeFiles ?? cfg.onlyIncludeFiles) === true && hasIncludeFiles`.
  2. Compute `onlyLast = !onlyIncludeFiles && (req?.onlyLastCommits ?? cfg.onlyLastCommits)`.
  3. In `payload: MixRequest`:
     - Set `onlyIncludeFiles: onlyIncludeFiles ? true : undefined` (omitted from wire JSON when false for backward compatibility with older workers).
     - When `onlyIncludeFiles` is `true`, set `includePaths`, `includeRecentCommits`, `onlyLastCommits`, `recentCommitsCount`, `includeDiffs`, `includeRelatedFiles`, `disableRepomixIgnore`, and `disableRepomixIgnoreCf` to `undefined` so `JSON.stringify` strips them cleanly while keeping `repo`, `branch`, `includeFiles`, `persistToGitHub`, `clientPlatform`, chunk limits, and `enableContinuation`.

### Task 2.4 — Update Batch Formula Scope Label (`packages/userscript-hud/src/services/batchFormula.ts`)
- **Line Budget:** `34 -> ~38` lines (limit `< 500`).
- **Anchor Snippet:**
  ```ts
  export function buildBatchFormulaPrompt(
    config: Pick<HudConfig, 'repo' | 'branch' | 'targetBranch' | 'includePaths'> & Partial<Pick<HudConfig, 'includeFiles'>>,
    state: Pick<HudState, 'headOid'>
  ): string {
  ```
- **Implementation:**
  1. Extend the `config` parameter type with `| 'onlyIncludeFiles'`.
  2. When `config.onlyIncludeFiles === true && Boolean(config.includeFiles?.length)`:
     - Omit `\n- Active path scope: ...`.
     - Emit `\n- Active file scope (only): ${config.includeFiles.join(', ')}` instead of `\n- Additional files (always include): ...`.

### Task 2.5 — Extend Offline Unit Tests (`scripts/patches_and_tests/test-only-include-files.mjs`)
- **Implementation:** Append `node:test` cases verifying:
  1. `storage.ts`: `only_include_files` round-trip, empty-list auto-reset on `saveHudConfig({ includeFiles: [] })`, and stale `only_include_files='true'` normalization on `loadHudConfig()`.
  2. `workerClient.ts`: `requestRepoMix` sends `onlyIncludeFiles: true` + `includeFiles` and omits all 8 competing scope keys when active; omits `onlyIncludeFiles` when `includeFiles` is empty or `onlyIncludeFiles` is false.
  3. `batchFormula.ts`: renders `Active file scope (only): ...` and omits `Active path scope:` when `onlyIncludeFiles: true`.

---

## Sequential Verification Gates (Windows PowerShell 5.1+, run one by one)

1. `npm --prefix packages/userscript-hud run typecheck`
2. `node scripts/patches_and_tests/test-only-include-files.mjs`
3. `node scripts/patches_and_tests/test-mix-extra-files.mjs`

---

## Acceptance Criteria

- [ ] `loadHudConfig()` and `saveHudConfig()` guarantee `includeFiles.length === 0 => onlyIncludeFiles === false`.
- [ ] `requestRepoMix()` strips competing scope fields when `onlyIncludeFiles` is active and omits `onlyIncludeFiles` from JSON when inactive.
- [ ] `buildBatchFormulaPrompt()` reflects exact target files when `onlyIncludeFiles` is active and preserves existing output when inactive.
- [ ] All modified `.ts` files remain well under 500 lines and all 3 sequential gates exit `0`.
