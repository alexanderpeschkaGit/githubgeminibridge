# Plan 36: CI Checks Hardening, Collapsible HUD Bar & Prettier Safety

> **Base Snapshot:** `main` @ `d1e7811b` (`v3.5.2`)
> **Target Branch:** `fix/ci-checks-hardening` > **Scope:** All 4 High-Priority + 3 Medium/Minor review findings, collapsible CI Checks card, `.prettierignore`, regression suites, and `.agents/rules/*` docs.

---

## 1. Decision Summary

| Area                        | Decision                                                                                                                                                                                                                                                                                                                                                                |
| :-------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ---------------------------------------------------------- |
| **Run Correlation**         | Add `afterRunId` / `minCreatedAt` (request) and `baselineRunId` / `dispatchedAt` (dispatch response). Remove stale `                                                                                                                                                                                                                                                    |     | runs[0]` fallback whenever correlation filters are active. |
| **Private-Repo 403 Parity** | In `ciChecks.ts`, adopt unauthenticated fallback only when `publicRes.ok` (or unauthenticated `/actions/runs` is `ok`); otherwise preserve original authenticated `403` (`Actions: Read`).                                                                                                                                                                              |
| **Bounded Log Reader**      | Stream `/actions/jobs/{id}/logs` via `body.getReader()` with a 64 KB rolling tail and 10 MB read cap (with `logRes.text()` fallback for mocks) before `sanitizeCiLogExcerpt`.                                                                                                                                                                                           |
| **HUD State & Sync**        | Reset all failure UI/state (`ciPill`, `openRunBtn`, `repairBtn`, `lastFailed*`, `baselineRunId`, `dispatchedAt`) in `stopPolling()`; call `updateState({})` in `syncBranchOidIfMoved`; show warning on manual `↻` without `workerSecret`; reset OID/CI on `ownerInput` change when resolved `owner/repo` changes.                                                       |
| **Collapsible CI Bar**      | Compact 1-line header (`🧪 CI`, `▸`/`▾` toggle, `ciPill`, `▶️ Run`, `↻`) always visible; secondary buttons (`Logs ↗`, `📋 +Workflow`), toggles, status message, and `🔧 Send CI Failure to Chat` inside collapsible `.hud-ci-checks-body` (default collapsed, persisted via `ci_checks_expanded`, auto-expands on failure/warning without overriding user preference). |
| **Workflow & Prettier**     | Support non-workspace monorepo installs (`packages/*/package.json` with `dependencies`/`devDependencies`), prefer local `./node_modules/.bin/prettier` else pinned `prettier@3.4.2`, fallback `/tmp/.bridge-prettierignore` when target repo has no `.prettierignore`, and add root `.prettierignore` in `githubgeminibridge`.                                          |
| **Harvester Defense**       | Add `#solve CI Workflow Failure Repair Prompt` to `isInsideRepairPromptContainer` in `harvesterGuards.ts`.                                                                                                                                                                                                                                                              |

---

## 2. Hard Invariants (Must Pass Every Batch)

- **Line-count guard:** `packages/edge-worker/src/modules/ciChecks.ts` <= **440 lines**, `packages/userscript-hud/src/ui/hudCiChecks.ts` <= **440 lines** (asserted by `test-ci-checks.mjs` #8); all active `.ts` files strictly `< 500` lines.
- **Template sync:** `.github/workflows/bridge-checks.yml` and `BRIDGE_CHECKS_WORKFLOW_YAML` in `packages/userscript-hud/src/services/ciChecksMonitor.ts` MUST stay byte-identical (after CRLF normalization) and contain zero `eval`.
- **Trusted-Types:** Zero raw `innerHTML` / `outerHTML` / `insertAdjacentHTML` across all HUD files.
- **Bundle hygiene:** Never patch `shared/version.ts`, `gemini-bridge.user.js`, or `packages/*/dist/*` — CI rebuilds them on Squash & Merge into `main`.

---

## 3. Multi-Chat & Batch Roadmap

> **HUD Operation Rules (Read Before Starting):**
>
> - **Step 0 (Create Feature Branch):** Commit `plans/36_ci_checks_hardening_plan.md` with **HUD `Branch` = `main`** and **`Target Branch` = `fix/ci-checks-hardening`** (the worker creates the branch automatically).
> - **Branch Switch for Chat 1–3:** After Step 0, set **HUD `Branch` = `fix/ci-checks-hardening`** and **`Target Branch` = empty** so every `Load Repo Mix` reads the live branch state without `main` anchor drift. Switch back to **`Branch` = `main`** + **`Target Branch` = `fix/ci-checks-hardening`** only for the final Squash & Merge.
> - **Scope Guard (`Only these files`):** Before loading Repo Mix in each chat, turn **Only these files** ON and **Only these folders** OFF (or clear `Include Paths`); otherwise the HUD mixes the union of folders + files.
> - **CI `Auto on Apply` OFF for Batch 1 & 2:** Keep **Auto on Apply** disabled and do not click `▶️ Run` until **Batch 3** is committed (`test-ci-checks.mjs` test `5c` is updated in Batch 3 and will fail red in the interim).
> - **Fresh Snapshot & Queue Hygiene:** At the start of each new chat, click `🗑️ Clear` if leftover patches remain in the HUD queue, then run a fresh **`📦 Load Repo Mix`** so `headOid` syncs to the latest `fix/ci-checks-hardening` commit.

| Chat                                        | Batch       | Files                                                                                                                                                                                                                                                                                                        | Goal                                                                                                                                                                      |
| :------------------------------------------ | :---------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Chat 1**                                  | **Batch 1** | `shared/types.ts`, `packages/edge-worker/src/modules/ciChecks.ts`, `.github/workflows/bridge-checks.yml`, `packages/userscript-hud/src/services/ciChecksMonitor.ts`, `.prettierignore`                                                                                                                       | Worker run correlation, private-repo 403 preservation, streaming log tail cap, portable monorepo/Prettier workflow + root `.prettierignore`                               |
| **Chat 2**                                  | **Batch 2** | `packages/userscript-hud/src/types.ts`, `packages/userscript-hud/src/services/storage.ts`, `packages/userscript-hud/src/ui/hudStylesAndDom.ts`, `packages/userscript-hud/src/ui/hudCiChecks.ts`, `packages/userscript-hud/src/ui/hudConfigBindings.ts`, `packages/userscript-hud/src/dom/harvesterGuards.ts` | Collapsible CI card, `stopPolling` failure reset, `afterRunId`/`dispatchedAt` wiring, OID `updateState({})` sync, `ownerInput` bare-repo reset, CI repair harvester guard |
| **Chat 2** _(or Chat 3 if context is full)_ | **Batch 3** | `scripts/patches_and_tests/test-ci-checks.mjs`, `scripts/patches_and_tests/test-harvest-dedupe.mjs`, `scripts/patches_and_tests/test-hud-oid-scope.mjs`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`                                                               | Full regression coverage for all fixes + architecture doc sync                                                                                                            |

---

## 4. Detailed Implementation Specs

### Batch 1 — Worker, Shared Types, Workflow & `.prettierignore`

1. **`shared/types.ts`**
   - Add `afterRunId?: number;` and `minCreatedAt?: string;` to `WorkerCiChecksRequest`.
   - Add `baselineRunId?: number;` and `dispatchedAt?: string;` to `WorkerCiChecksResponse`.
2. **`packages/edge-worker/src/modules/ciChecks.ts`** _(keep <= 440 lines)_
   - Validate `afterRunId` (non-negative safe integer) and `minCreatedAt` (parseable ISO date string) before any GitHub fetch.
   - Add `fetchBaselineRunId(repoApiBase, workflowFile, branch, githubToken): Promise<number | undefined>`: queries `.../actions/workflows/{wf}/runs?branch={b}&per_page=1` (returning `runs[0].id` or `0` if empty, `undefined` on error). Call it in parallel with `fetchLatestBranchHeadOid` **before** `POST .../dispatches` in `action === 'dispatch'`, then return `baselineRunId` (when defined) and `dispatchedAt: new Date().toISOString()`.
   - In `action === 'status'`:
     - Fix private-repo 403 fallback: only adopt `publicRes` when `publicRes.ok`. If `publicRes.status === 404 && !isAutoWorkflow`, try `fallbackRunsUrl` unauthenticated and adopt it **only** if `ok`; otherwise preserve the original authenticated `403` so private repos return the `Actions: Read` guidance.
     - Strict run correlation: when `afterRunId !== undefined`, filter `runs` to `r.id > afterRunId`. Else when `minCreatedAt` is set, filter `runs` to `Date.parse(r.created_at) >= minCreatedAtMs - 5_000`. Then run `selectRelevantRun(filteredRuns, headSha)`. **Remove `|| runs[0]`** when any of `headSha`, `afterRunId`, or `minCreatedAt` is present — return `run: null` so the HUD stays in `CI: waiting`. When none of those filters are provided (manual `↻`), `selectRelevantRun(runs, undefined)` returns `runs[0] || null`.
   - Add bounded `readResponseTailText(res, maxTailBytes = 65_536, maxReadBytes = 10 * 1024 * 1024)` using `res.body?.getReader()` (falling back to `res.text()` when `res.body` is null/undefined in mocks) and use it inside `fetchFailedJobDetails` before `sanitizeCiLogExcerpt`.
3. **`.github/workflows/bridge-checks.yml` & `packages/userscript-hud/src/services/ciChecksMonitor.ts`**
   - Update `Install Dependencies`: run root `npm ci || npm install --no-package-lock`, then via `node -e` (zero `eval`, `execFileSync` only) check root `package.json`; if no `workspaces` field exists, iterate `packages/*/package.json` and run `npm install --no-package-lock --no-audit --no-fund` in any sub-package with non-empty `dependencies` or `devDependencies`.
   - Update `Run Prettier (Check)` and `Run Prettier (Write & Commit)`: prefer `./node_modules/.bin/prettier` if present, else `npx --yes prettier@3.4.2`; if `.prettierignore` is missing at repo root, generate `/tmp/.bridge-prettierignore` excluding `node_modules/`, `dist/`, `packages/*/dist/`, `build/`, `.wrangler/`, `coverage/`, `package-lock.json`, `*.min.*`, `gemini-bridge.user.js` and pass `--ignore-path /tmp/.bridge-prettierignore`.
   - Keep `BRIDGE_CHECKS_WORKFLOW_YAML` in `ciChecksMonitor.ts` byte-identical to `.github/workflows/bridge-checks.yml`.
4. **`.prettierignore`** _(create)_
   - Exclude `node_modules/`, `dist/`, `packages/*/dist/`, `build/`, `coverage/`, `.wrangler/`, `gemini-bridge.user.js`, `package-lock.json`, `*.min.js`, `*.min.mjs`, `*.min.css`.

### Batch 2 — HUD CI Bar, Storage, Config Bindings & Harvester Guard

1. **`packages/userscript-hud/src/types.ts` & `packages/userscript-hud/src/services/storage.ts`**
   - Add `ciChecksExpanded?: boolean;` to `HudConfig` (default `false` in `DEFAULT_HUD_CONFIG`, persisted under `'ci_checks_expanded'`).
2. **`packages/userscript-hud/src/ui/hudStylesAndDom.ts`**
   - Add minimal styles for `.hud-ci-checks-body` (`display: flex; flex-direction: column; gap: 6px;`), `.hud-ci-checks-body.collapsed` (`display: none;`), `.hud-ci-toggle-btn` (compact `▸`/`▾` button), and `.hud-ci-secondary-actions` (row holding `Logs ↗` & `📋 +Workflow`).
3. **`packages/userscript-hud/src/ui/hudCiChecks.ts`** _(keep <= 440 lines)_
   - Header row: collapse toggle button (`▸`/`▾`) + concise title (`🧪 CI` / `🧪 CI (N/M)`) + `ciPill`, `▶️ Run`, `↻`.
   - Collapsible `.hud-ci-checks-body`: `togglesRow` (`check`, `test`, `prettierSelect`, `Auto on Apply`), secondary actions (`openRunBtn`, `templateBtn`), `msgEl`, `repairBtn`.
   - Toggle button flips `isExpanded`, saves `ciChecksExpanded` via `saveHudConfig`, and updates glyph (`▸`/`▾`) and `aria-expanded`.
   - Auto-expand body (in-memory only, without overwriting saved `ciChecksExpanded`) when a failure (`canInjectRepair`), dispatch/status error, missing-secret warning, or `+Workflow` feedback occurs.
   - Track `baselineRunId: number | undefined` and `dispatchedAt: string` from `dispatch` response; send `afterRunId` / `minCreatedAt` during `polling === true`.
   - Harden `stopPolling(reason?)`: reset `activeRunUrl`, `openRunBtn.style.display = 'none'`, `repairBtn.style.display = 'none'`, `lastFailedStepName = ''`, `lastFailureLogExcerpt = ''`, `lastFailedHeadSha = ''`, `baselineRunId = undefined`, `dispatchedAt = ''`, reset `ciPill` to `hud-deploy-pill idle` / `'CI: idle'`, and restore default `msgEl` when `reason` is omitted.
   - In `syncBranchOidIfMoved`: call `updateState({})` after updating source/target OID so `oidBadge` color and `▶ Next Batch` stay in sync.
   - In `runStatusCycle(fromPoll)`: when `!config.workerSecret`, if `!fromPoll` show `'⚠️ Set your Worker Secret before checking GitHub Actions status.'` and expand body before returning.
4. **`packages/userscript-hud/src/ui/hudConfigBindings.ts`**
   - In `dom.ownerInput.onchange`, compare `formatFullRepoName(config.repo, prevOwner)` vs. `formatFullRepoName(config.repo, sanitized)`; if the resolved slug changed, call `resetPatchOidState(...)` (clears OIDs and stops CI polling).
5. **`packages/userscript-hud/src/dom/harvesterGuards.ts`**
   - Export `CI_FAILURE_PROMPT_HEADER_MARKER = '#solve CI Workflow Failure Repair Prompt'` and check both repair prompt markers in `isInsideRepairPromptContainer`.

### Batch 3 — Regression Tests & Architecture Docs

1. **`scripts/patches_and_tests/test-ci-checks.mjs`**
   - Update dispatch mocks to answer baseline run pre-check (`.../runs?branch=...&per_page=1`) and assert `baselineRunId` + `dispatchedAt` are returned.
   - Replace stale-run assertion in `5c` with strict correlation tests: (a) absent new run returns `run: null` instead of `runs[0]`; (b) same-SHA re-run ignores `id <= afterRunId` and picks `id > afterRunId`; (c) private-repo `403 -> 404` preserves `Actions: Read` guidance; (d) multi-chunk streaming job log caps read bytes and keeps sanitized tail.
   - Add HUD tests in section `7`: (a) `stopPolling()` clears `repairBtn`, `openRunBtn`, `ciPill`, and prevents stale failure log leakage; (b) `ciChecksExpanded` toggle persists and auto-expands on failure/missing secret; (c) manual `↻` without `workerSecret` displays warning; (d) `syncBranchOidIfMoved` triggers `updateState`.
   - Keep assertion `8` (`ciChecks.ts <= 440`, `hudCiChecks.ts <= 440`).
2. **`scripts/patches_and_tests/test-harvest-dedupe.mjs`**
   - Add test confirming a `#solve CI Workflow Failure Repair Prompt` turn container is never harvested.
3. **`scripts/patches_and_tests/test-hud-oid-scope.mjs`**
   - Add test verifying `ownerInput` change on a bare repo name triggers `resetPatchOidState`, while `ownerInput` change on an explicit `owner/repo` slug does not.
4. **`.agents/rules/edge-worker-architecture.md` & `.agents/rules/userscript-shadow-hud.md`**
   - Sync `/api/ci-checks` and HUD CI Checks Bar documentation with `afterRunId`/`baselineRunId`, private-repo `403` parity, streaming log tail cap, collapsible card (`ci_checks_expanded`), and `stopPolling()` failure-state reset.

---

## 5. Ready-to-Paste Prompts for New Gemini Chats

### Chat 1 Prompt — Batch 1 (Worker, Shared Types, Workflow & `.prettierignore`)

**HUD Setup before loading Repo Mix:**

- `Branch`: `fix/ci-checks-hardening` | `Target Branch`: _(empty)_
- CI Checks Bar: keep **Auto on Apply** OFF (tests update in Batch 3); click `🗑️ Clear` if the patch queue is non-empty
- Check **Only these files** ON, uncheck **Only these folders** (or clear `Include Paths`), and paste into **Additional Files**:
  `plans/36_ci_checks_hardening_plan.md, shared/types.ts, packages/edge-worker/src/modules/ciChecks.ts, packages/edge-worker/src/modules/releaseStatus.ts, packages/edge-worker/src/utils/githubRest.ts, packages/edge-worker/src/utils/githubError.ts, .github/workflows/bridge-checks.yml, packages/userscript-hud/src/services/ciChecksMonitor.ts, packages/edge-worker/package.json, packages/local-cli/package.json`

**Prompt to paste:**

```text
Implement Batch 1 of plans/36_ci_checks_hardening_plan.md on branch fix/ci-checks-hardening.

Scope (strictly these 5 files):
1. shared/types.ts (add afterRunId, minCreatedAt, baselineRunId, dispatchedAt)
2. packages/edge-worker/src/modules/ciChecks.ts (dispatch baselineRunId + dispatchedAt, strict run correlation without stale runs[0] fallback, private-repo 403->404 Actions: Read preservation, streaming 64KB tail log reader with 10MB read cap; MUST stay <= 440 lines)
3. .github/workflows/bridge-checks.yml (non-workspace packages/*/package.json install, local or pinned prettier@3.4.2, fallback /tmp/.bridge-prettierignore, zero eval)
4. packages/userscript-hud/src/services/ciChecksMonitor.ts (keep BRIDGE_CHECKS_WORKFLOW_YAML byte-identical to .github/workflows/bridge-checks.yml)
5. .prettierignore (create root ignore file excluding generated/forbidden merge artifacts)

Output a SINGLE atomic V2 GeminiPatchPayload JSON block (payload only, exact verbatim search anchors from the attached snapshot, zero placeholders, no dist/ or shared/version.ts changes).
```

---

### Chat 2 Prompt — Batch 2 (HUD CI Bar, Config Bindings & Harvester Guard)

**HUD Setup before loading Repo Mix (after Batch 1 is committed to `fix/ci-checks-hardening`):**

- `Branch`: `fix/ci-checks-hardening` | `Target Branch`: _(empty)_
- CI Checks Bar: keep **Auto on Apply** OFF; click `🗑️ Clear` if needed and load a fresh **`📦 Load Repo Mix`**
- Check **Only these files** ON, uncheck **Only these folders** (or clear `Include Paths`), and paste into **Additional Files**:
  `plans/36_ci_checks_hardening_plan.md, shared/types.ts, packages/userscript-hud/src/types.ts, packages/userscript-hud/src/services/storage.ts, packages/userscript-hud/src/services/ciChecksMonitor.ts, packages/userscript-hud/src/ui/hudStylesAndDom.ts, packages/userscript-hud/src/ui/hudCiChecks.ts, packages/userscript-hud/src/ui/hudConfigBindings.ts, packages/userscript-hud/src/ui/shadowHud.ts, packages/userscript-hud/src/dom/harvesterGuards.ts`

**Prompt to paste:**

```text
Implement Batch 2 of plans/36_ci_checks_hardening_plan.md on branch fix/ci-checks-hardening.

Scope (strictly these 6 files):
1. packages/userscript-hud/src/types.ts (add ciChecksExpanded?: boolean)
2. packages/userscript-hud/src/services/storage.ts (persist ci_checks_expanded, default false)
3. packages/userscript-hud/src/ui/hudStylesAndDom.ts (styles for collapsible .hud-ci-checks-body, .hud-ci-toggle-btn, .hud-ci-secondary-actions)
4. packages/userscript-hud/src/ui/hudCiChecks.ts (collapsible CI bar with compact header + auto-expand on error/failure, pass afterRunId/minCreatedAt while polling, full failure-state reset in stopPolling(), updateState({}) in syncBranchOidIfMoved, warning on manual ↻ without workerSecret; zero innerHTML; MUST stay <= 440 lines)
5. packages/userscript-hud/src/ui/hudConfigBindings.ts (ownerInput.onchange resets OID/CI when resolved formatFullRepoName changes)
6. packages/userscript-hud/src/dom/harvesterGuards.ts (add #solve CI Workflow Failure Repair Prompt to isInsideRepairPromptContainer)

Output a SINGLE atomic V2 GeminiPatchPayload JSON block (payload only, exact verbatim search anchors from the attached snapshot, zero placeholders, no dist/ or shared/version.ts changes). Stop after Batch 2 and wait for "Next batch" before emitting Batch 3.
```

---

### Chat 2 Continuation OR Chat 3 Fallback Prompt — Batch 3 (Tests & Architecture Docs)

Use this in a **new Chat 3** if Chat 2's context feels heavy after committing Batch 2 (or attach the files below as a follow-up in Chat 2).

**HUD Setup before loading Repo Mix (after Batch 2 is committed to `fix/ci-checks-hardening`):**

- `Branch`: `fix/ci-checks-hardening` | `Target Branch`: _(empty)_
- Click `🗑️ Clear` if needed and load a fresh **`📦 Load Repo Mix`** (after Batch 3 commits, `▶️ Run` / `Auto on Apply` can be used normally)
- Check **Only these files** ON, uncheck **Only these folders** (or clear `Include Paths`), and paste into **Additional Files**:
  `plans/36_ci_checks_hardening_plan.md, shared/types.ts, packages/edge-worker/src/modules/ciChecks.ts, packages/userscript-hud/src/ui/hudCiChecks.ts, packages/userscript-hud/src/ui/hudConfigBindings.ts, packages/userscript-hud/src/dom/harvesterGuards.ts, scripts/patches_and_tests/test-ci-checks.mjs, scripts/patches_and_tests/test-harvest-dedupe.mjs, scripts/patches_and_tests/test-hud-oid-scope.mjs, .agents/rules/edge-worker-architecture.md, .agents/rules/userscript-shadow-hud.md`

**Prompt to paste:**

```text
Implement Batch 3 of plans/36_ci_checks_hardening_plan.md on branch fix/ci-checks-hardening.

Scope (strictly these 5 files):
1. scripts/patches_and_tests/test-ci-checks.mjs (baselineRunId dispatch mocks, strict correlation tests replacing stale 5c fallback, private-repo 403->404 test, streaming log tail cap test, HUD stopPolling reset + collapsible toggle + missing-secret + updateState sync tests; keep <= 440 line assertions)
2. scripts/patches_and_tests/test-harvest-dedupe.mjs (assert #solve CI Workflow Failure Repair Prompt turn is never harvested)
3. scripts/patches_and_tests/test-hud-oid-scope.mjs (assert ownerInput bare-repo slug change resets OID/CI while explicit owner/repo does not)
4. .agents/rules/edge-worker-architecture.md (document afterRunId/baselineRunId, private-repo 403 parity, streaming log cap)
5. .agents/rules/userscript-shadow-hud.md (document collapsible CI bar ci_checks_expanded, stopPolling failure reset, and CI repair harvester guard)

Output a SINGLE atomic V2 GeminiPatchPayload JSON block (payload only, exact verbatim search anchors from the attached snapshot, zero placeholders).
```

---

## 6. Final Verification & Release Checklist

1. Run `npm run typecheck` and `npm test` (`node scripts/patches_and_tests/run-regressions.mjs`) — or trigger **Bridge Quality Checks** (`check` + `test`) directly on `fix/ci-checks-hardening` once Batch 3 lands.
2. In the HUD, switch **`Branch` = `main`** and **`Target Branch` = `fix/ci-checks-hardening`**, choose `Auto` (patch) or `Minor` in the Merge bump selector, and click **`🔀 Merge`**.
3. Confirm **Release Userscript & Deploy Edge Worker** succeeds on `main`, `/health` reports the new `BRIDGE_VERSION`, and update Tampermonkey (`⟳` -> `⬆ Update`) + reload.
