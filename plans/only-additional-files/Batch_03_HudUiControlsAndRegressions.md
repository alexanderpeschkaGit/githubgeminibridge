# Batch 03 — HUD Conditional Checkbox UI, Regressions & Bundle Sync

- **Recommended Antigravity Setting:** `Orchestrator (Neon)` · **Thinking: Medium**
- **Escalation Trigger:** If any regression suite, typecheck, or smoke probe fails after 2 consecutive self-healing attempts, raise Thinking to `High` or escalate to `Orchestrator (Carbon)` with the exact failing output.
- **Scope:** Shadow-DOM styles & element refs, conditional `🎯 Only Additional Files (N)` checkbox under `Additional Files`, live `input`/`change` + non-destructive dimming + dynamic mix button label in `hudConfigBindings.ts`, status summary in `hudMixAction.ts`, interactive DOM tests + `run-regressions.mjs` registration, and lockstep bundle rebuild (no version bump).

---

## Pre-Flight Read (Mandatory Before Editing)

1. `agents.md` and `.agents/rules/userscript-shadow-hud.md`
2. `plans/only-additional-files/01_ROADMAP.md` and `plans/only-additional-files/HANDOFF_STATE.md`
3. `packages/userscript-hud/src/ui/hudStylesAndDom.ts` (301 lines)
4. `packages/userscript-hud/src/ui/hudDomSections.ts` (256 lines)
5. `packages/userscript-hud/src/ui/hudDomTree.ts` (214 lines)
6. `packages/userscript-hud/src/ui/hudConfigBindings.ts` (296 lines)
7. `packages/userscript-hud/src/ui/hudMixAction.ts` (246 lines)
8. `scripts/patches_and_tests/run-regressions.mjs` (410 lines)
9. `scripts/patches_and_tests/test-mix-extra-files.mjs` (lines 590–612, source substring assertions)
10. `scripts/patches_and_tests/test-only-last-commits-diff.mjs` (lines 695–735, partial `stubDom` contract)

---

## Tasks

### Task 3.1 — Add Disabled Input Style & DOM Element Refs (`packages/userscript-hud/src/ui/hudStylesAndDom.ts`)

- **Line Budget:** `301 -> ~308` lines (limit `< 500`).
- **Anchor Snippets:**
  ```css
  .hud-input:focus {
    border-color: #38bdf8;
    box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2);
  }
  ```
  ```ts
  includePathsInput: HTMLInputElement;
  includeFilesInput: HTMLInputElement;
  maxChunkCharsInput: HTMLInputElement;
  ```
- **Implementation:**
  1. Add `.hud-input:disabled { opacity: 0.45; cursor: not-allowed; }` and `.hud-only-files-row { display: flex; align-items: center; padding-top: 2px; }` to `HUD_STYLES`.
  2. Add `onlyIncludeFilesRow: HTMLDivElement;`, `onlyIncludeFilesLabel: HTMLLabelElement;`, `onlyIncludeFilesCheck: HTMLInputElement;`, `onlyIncludeFilesText: HTMLSpanElement;`, `recentCommitsLabel: HTMLLabelElement;`, and `onlyLastCommitsLabel: HTMLLabelElement;` to `HudDomElements`.

### Task 3.2 — Render Conditional Checkbox & Export Labels (`hudDomSections.ts` + `hudDomTree.ts`)

- **Line Budgets:** `hudDomSections.ts` `256 -> ~277` lines; `hudDomTree.ts` `214 -> ~216` lines (limit `< 500`, strictly zero raw `innerHTML`).
- **Anchor Snippet (`hudDomSections.ts`):**
  ```ts
  includeFilesRow.appendChild(includeFilesLabel);
  includeFilesRow.appendChild(includeFilesInput);
  body.appendChild(includeFilesRow);
  ```
- **Implementation:**
  1. Inside `buildHudRepoAndAccountFormSection` (`hudDomSections.ts`), directly beneath `includeFilesInput` inside `includeFilesRow`, create via `createHudElement`:
     - `onlyIncludeFilesRow` (`div.hud-only-files-row`, `style.display = initialCount > 0 ? 'flex' : 'none'`)
     - `onlyIncludeFilesLabel` (`label.hud-toggle-label`, helpful tooltip explaining strict exact-files mode)
     - `onlyIncludeFilesCheck` (`input[type="checkbox"]`, `checked = config.onlyIncludeFiles === true && initialCount > 0`)
     - `onlyIncludeFilesText` (`span`, `🎯 Only Additional Files (${initialCount})`)
  2. Return `onlyIncludeFilesRow`, `onlyIncludeFilesLabel`, `onlyIncludeFilesCheck`, `onlyIncludeFilesText` from `buildHudRepoAndAccountFormSection`.
  3. In `buildHudMixTogglesAndQueueSection` (`hudDomTree.ts`), include `recentCommitsLabel` and `onlyLastCommitsLabel` in the returned controls object.
  4. Preserve the exact label `'Additional Files (comma-separated, exact paths)'` and identifier `includeFilesInput` checked by `test-mix-extra-files.mjs`.

### Task 3.3 — Wire Live Visibility, Non-Destructive Dimming & Dynamic Mix Label (`packages/userscript-hud/src/ui/hudConfigBindings.ts`)

- **Line Budget:** `296 -> ~388` lines (limit `< 500`).
- **Anchor Snippet:**
  ```ts
    dom.includeFilesInput.onchange = () => {
      try {
        const normalized = normalizeIncludeFileList(dom.includeFilesInput.value);
        const saved = saveHudConfig({ includeFiles: normalized });
        config.includeFiles = saved.includeFiles;
        dom.includeFilesInput.value = saved.includeFiles.join(', ');
  ```
- **Implementation:**
  1. Add `syncOnlyIncludeFilesUi(candidateFiles?: string[])`:
     - Computes `activeFiles = candidateFiles ?? normalizeIncludeFileList(dom.includeFilesInput.value)`, `count = activeFiles.length`, `hasFiles = count > 0`.
     - Shows/hides `dom.onlyIncludeFilesRow` (`'flex'` vs `'none'`) and updates `dom.onlyIncludeFilesText.textContent = \`🎯 Only Additional Files (${count})\``.
     - Auto-unchecks and persists `onlyIncludeFiles: false` if `!hasFiles && config.onlyIncludeFiles`.
     - Computes `onlyFilesActive = hasFiles && config.onlyIncludeFiles === true`.
     - Non-destructively sets `.disabled` + `.classList.toggle('disabled', ...)` + helpful tooltip on: `includePathsInput`, `recentCommitsCheck`/`Label`, `onlyLastCommitsCheck`/`Label`, `lastCommitsCountInput`, `includeDiffsCheck`/`Label`, `includeRelatedFilesCheck`/`Label`, `disableRepomixIgnoreCheck`/`Label`, `disableRepomixIgnoreCfCheck`/`Label` — **never clearing their saved values**. When `onlyFilesActive` becomes `false`, restores commit/ignore tooltips and delegates sub-option enablement back to `syncOnlyLastCommitsUi()`.
     - Updates `dom.mixBtn.textContent` to `🎯 Load Only Additional Files (${count})` when active, else `'📦 Load Repo Mix (/api/mix)'`.
  2. Bind `dom.includeFilesInput.addEventListener('input', ...)` to invoke `syncOnlyIncludeFilesUi(normalizeIncludeFileList(dom.includeFilesInput.value))` live.
  3. In `dom.includeFilesInput.onchange`, preserve the exact line `const saved = saveHudConfig({ includeFiles: normalized });` (required by `test-mix-extra-files.mjs`), sync `config.onlyIncludeFiles = saved.onlyIncludeFiles`, and call `syncOnlyIncludeFilesUi(saved.includeFiles)`.
  4. Guard `if (dom.onlyIncludeFilesCheck) { dom.onlyIncludeFilesCheck.onchange = ... }` (critical so `test-only-last-commits-diff.mjs`'s partial `stubDom` never throws!) to persist `{ includeFiles: liveFiles, onlyIncludeFiles: nextOnly }` inside `try/catch` and sync UI.
  5. Invoke `syncOnlyIncludeFilesUi(config.includeFiles || [])` on initial bind right after `syncOnlyLastCommitsUi()`.

### Task 3.4 — Surface Mode in Mix Status Summary (`packages/userscript-hud/src/ui/hudMixAction.ts`)

- **Line Budget:** `246 -> ~248` lines (limit `< 500`).
- **Anchor Snippet:**
  ```ts
          const metaCommits = (res.stats.changedFileCount !== undefined
            ? ` (only last ${res.stats.recentCommitsCount ?? config.lastCommitsCount} commits: ${res.stats.changedFileCount} changed files${relatedSuffix}${diffSuffix})${diffTruncatedNotice}`
  ```
- **Implementation:**
  1. Check `res.stats.onlyIncludeFiles === true` first in `metaCommits`, emitting `' (only additional files)'` before falling through to `changedFileCount` / `recentCommitsCount`.
  2. Preserve `res.missingIncludeFiles`, `'Additional file(s) not included:'`, and `${missingIncludeFilesNotice}` verbatim.

### Task 3.5 — Complete Interactive DOM Tests, Register Suite & Rebuild Bundles

- **Implementation:**
  1. Append interactive `bindHudConfigInputs` tests to `scripts/patches_and_tests/test-only-include-files.mjs` covering: initial hidden state -> live `input` reveal with `(2)` -> check disables competing controls while preserving `includePathsInput.value` and updating `mixBtn` -> uncheck restores controls -> re-check + clear auto-unchecks, hides, persists `false`, and restores controls.
  2. Register `{ id: 'mix-only-include-files', script: 'test-only-include-files.mjs', finding: '...' }` directly after `mix-include-files` in `scripts/patches_and_tests/run-regressions.mjs`.
  3. Rebuild bundles without bumping version (`build-userscript.mjs`, `build-worker.mjs`, `build-cli.mjs`) so `gemini-bridge.user.js`, `packages/userscript-hud/dist/gemini-bridge.user.js`, `packages/edge-worker/dist/worker.mjs`, and `packages/local-cli/dist/cli.mjs` stay in parity.

---

## Sequential Verification Gates (Windows PowerShell 5.1+, run one by one)

1. `npm --prefix packages/edge-worker run typecheck`
2. `npm --prefix packages/userscript-hud run typecheck`
3. `npm --prefix packages/local-cli run typecheck`
4. `node packages/userscript-hud/scripts/build-userscript.mjs`
5. `node packages/edge-worker/scripts/build-worker.mjs`
6. `node packages/local-cli/scripts/build-cli.mjs`
7. `node scripts/patches_and_tests/run-regressions.mjs`

---

## Acceptance Criteria

- [ ] Conditional `🎯 Only Additional Files (N)` checkbox is hidden when `Additional Files` is empty, appears live on typing, updates `(N)` and `mixBtn` live, dims competing controls non-destructively when checked, and auto-resets when cleared.
- [ ] Zero raw `innerHTML` anywhere in `packages/userscript-hud/src/*`; all active `.ts` files strictly `< 500` lines.
- [ ] All 30/30 local regression suites in `run-regressions.mjs` pass (including `only-last-commits-diff`, `mix-include-files`, `mix-only-include-files`, and `release-workflow`).
- [ ] `gemini-bridge.user.js` matches `packages/userscript-hud/dist/gemini-bridge.user.js`; lockstep version remains `1.0.4` (no version bump, no `git push`).
