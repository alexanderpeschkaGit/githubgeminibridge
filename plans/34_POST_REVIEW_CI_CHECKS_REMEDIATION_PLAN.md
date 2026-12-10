# Plan 34: Remediate Plan 33 (`plan-20261209185240-tdfb`) Review Findings F1–F5 (CI Checks OID Sync, Target-Branch Reset, Public Rate-Limit Parity & Line-Count Headroom)

## Execution Metadata

- **Plan ID:** plan-20261209210251-xq1y
- **Artifact Path:** .tmp/plans/plan-20261209210251-xq1y.md (mirrored at `plans/34_POST_REVIEW_CI_CHECKS_REMEDIATION_PLAN.md`)
- **Base SHA:** no-git
- **Recommended Workflow:** #exec
- **Recommended Execution Model:** FLASH
- **Flash-Only Viability:** YES (Micro-Batched <= 6)
- **Complexity Assessment:** Targeted post-review hardening of the Configurable GitHub Actions Quality Checks pipeline (`ciChecks.ts`, `hudCiChecks.ts`, `shadowHud.ts`, and `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md`) resolving Findings F1–F5 while increasing `< 500`-line headroom in `ciChecks.ts` and `hudCiChecks.ts` to `<= 435` lines each.

---

## 1. Architecture & Logic

### Overview

Address all 5 review findings (`F1`–`F5`) identified in the audit of `plan-20261209185240-tdfb` in a single, self-contained `#exec` pass:

1. **Finding F1 (Correctness — `headSha` Correlation & Manual `↻` / Target-Branch OID Sync):**

   - **Root Cause A (Manual `↻` misses `prettier --write` HEAD advance):** In `hudCiChecks.ts` (`runStatusCycle`), when `baselineBranchHeadOid` is empty on a manual `↻` click, `if (!baselineBranchHeadOid && res.latestBranchHeadOid) baselineBranchHeadOid = res.latestBranchHeadOid;` overwrites `baselineBranchHeadOid` _before_ calling `evaluateCiCheckRun(...)`. Consequently `baseOid === latestOid`, `headMoved` is `false`, and `state.headOid` / `state.targetHeadOid` remains stale at the pre-prettier SHA.
   - **Root Cause B (Target-branch fallback seeds wrong base-branch SHA):** In `dispatchChecksNow`, `baselineBranchHeadOid = res.latestBranchHeadOid || state.targetHeadOid || state.headOid || ''` falls back to `state.headOid` (the base branch's OID) even when a different `targetBranch` is active and `state.targetHeadOid` is empty. Sending that base-branch SHA as `headSha` on `status` polls causes `selectRelevantRun(runs, headSha)` to return `null` forever.
   - **Root Cause C (`prettier --write` pushes a new commit SHA during or after the run):** When `action === 'status'` passes `headSha`, `ciChecks.ts` calls `selectRelevantRun(runs, headSha)` (`releaseStatus.ts`), which returns `null` whenever no run matches `headSha` (e.g., if the run was triggered on a newer commit or manual `↻` is clicked after a branch advance).
   - **Fix:**
     - Add a pure helper `resolveKnownBranchOid(branch)` in `hudCiChecks.ts`: if `targetBranch` is active (`targetBranch && branch === targetBranch && targetBranch !== baseBranch`), return `state.targetHeadBranch === targetBranch ? state.targetHeadOid : ''`; else if `branch === baseBranch`, return `state.headOid || ''`; else `''`.
     - In `runStatusCycle`, track `trackedBranch`: if `trackedBranch !== branch`, reset `baselineBranchHeadOid = ''` and `trackedBranch = branch`. Seed `const comparisonBaseOid = baselineBranchHeadOid || resolveKnownBranchOid(branch);` _before_ updating `baselineBranchHeadOid`, and pass `comparisonBaseOid` as `baselineBranchHeadOid` into `evaluateCiCheckRun(...)`. If `!baselineBranchHeadOid && res.latestBranchHeadOid`, update `baselineBranchHeadOid = res.latestBranchHeadOid` _after_ `evaluateCiCheckRun` (or via `syncBranchOidIfMoved`).
     - Pass `headSha: baselineBranchHeadOid` in `runStatusCycle` **only** while `polling === true && Boolean(baselineBranchHeadOid)`.
     - In `ciChecks.ts`, use `selectRelevantRun(runs, headSha) || runs[0] || null` so a `workflow_dispatch` run whose `head_sha` advanced or differed from a stale local baseline still resolves the latest branch run instead of freezing in `CI: waiting`.

2. **Finding F2 (Edge-Case Correctness — Switching or Clearing `targetBranch` Leaves Stale CI Baseline/Polling):**

   - **Root Cause:** Changing `repoInput` or `branchInput` calls `resetPatchOidState` (which calls `ciChecks?.stopPolling()`), whereas changing `targetBranchInput` (`hudConfigBindings.ts`) or clicking `targetBranchClearBtn` (`hudMergeAction.ts`) only calls `clearTargetOidState(state)`.
   - **Fix:**
     - In `hudCiChecks.ts`, reset `baselineBranchHeadOid = ''` inside `stopPolling()`, and listen to `dom.targetBranchInput?.addEventListener?.('change', ...)` and `dom.targetBranchClearBtn?.addEventListener?.('click', ...)` (or wrap `clearTargetOidState` in `shadowHud.ts`) so any target-branch change or clear immediately calls `ciChecks?.stopPolling()` and clears `baselineBranchHeadOid`.

3. **Finding F3 (Diagnostics — Public Fallback `403` Rate-Limit Parity in `ciChecks.ts`):**

   - **Root Cause:** In `ciChecks.ts` (`action === 'status'`), when the authenticated request returns `403` (Fine-grained PAT lacking `Actions: Read`) and the unauthenticated public retry (`publicRes`) _also_ returns `403` due to a GitHub API rate limit (`x-ratelimit-remaining: 0` or rate-limit body), `ciChecks.ts` falls through and reports `'GitHub Actions status unavailable (grant "Actions: Read"...)'` instead of the rate-limit message.
   - **Fix:** Extract a shared helper `isRateLimitedResponse(res: Response, bodyText: string): boolean` inside `ciChecks.ts` and check it on both the primary `403` response and `publicRes.status === 403` (mirroring `releaseStatus.ts:316-335`).

4. **Finding F4 (Plan Spec Sync — `workflow_dispatch`-Only Trigger Documentation):**

   - **Fix:** Update `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md` Section 1 to accurately state that `.github/workflows/bridge-checks.yml` triggers strictly via `workflow_dispatch` (avoiding duplicate CI runs when `Auto on Apply` is enabled) while retaining the `[skip ci]` job condition guard.

5. **Finding F5 (Maintainability — Increase `< 500`-Line Headroom in `ciChecks.ts` and `hudCiChecks.ts`):**
   - **Root Cause:** `hudCiChecks.ts` is 488 lines (11 lines below 500) and `ciChecks.ts` is 478 lines (21 lines below 500).
   - **Fix:** Consolidate verbose multi-line object literals, helper declarations, and DOM element creation in `packages/edge-worker/src/modules/ciChecks.ts` and `packages/userscript-hud/src/ui/hudCiChecks.ts` so both files drop to **`<= 435` lines** (`>= 65` lines of safety headroom below the 500-line ceiling) without changing any public exports or behavior.

### Sequenced Execution Steps

- **Step 1 — Edge Worker `ciChecks.ts` Public Rate-Limit Parity, `headSha` Fallback & Line Compaction (`[Score: 4/10 | Tier: FLASH | Independent]`):**
  - Update `packages/edge-worker/src/modules/ciChecks.ts` for F1 (`selectRelevantRun(runs, headSha) || runs[0] || null`), F3 (public fallback `403` rate-limit detection via `isRateLimitedResponse`), and F5 (compact to `<= 435` lines).
- **Step 2 — HUD `hudCiChecks.ts` & `shadowHud.ts` Baseline OID Seeding, Target-Branch Reset & Line Compaction (`[Score: 5/10 | Tier: FLASH | Depends on: Step 1]`):**
  - Update `packages/userscript-hud/src/ui/hudCiChecks.ts` and `packages/userscript-hud/src/ui/shadowHud.ts` for F1 (`resolveKnownBranchOid`, pre-evaluation comparison baseline, `polling`-only `headSha`), F2 (`stopPolling()` + `baselineBranchHeadOid = ''` on target-branch change/clear), and F5 (compact `hudCiChecks.ts` to `<= 435` lines).
- **Step 3 — Regression Tests & Plan Doc Sync (`[Score: 4/10 | Tier: FLASH | Depends on: Step 1, Step 2]`):**
  - Extend `scripts/patches_and_tests/test-ci-checks.mjs` with explicit assertions for F1 (manual `↻` syncs `state.headOid` / `state.targetHeadOid` without prior `dispatch`, and target-branch dispatch does not leak base-branch `state.headOid`), F2 (changing/clearing `targetBranch` stops polling and resets baseline), F3 (public fallback `403` rate-limit diagnostic), and F5 (`ciChecks.ts <= 440` lines, `hudCiChecks.ts <= 440` lines).
  - Sync `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md` for F4.

---

## 2. File Inventory

1. `packages/edge-worker/src/modules/ciChecks.ts` _(modify)_

   - Anchor 1 (`L368–395`):
     ```ts
     if (res.status === 403) {
       const rateRemaining = res.headers?.get?.('x-ratelimit-remaining');
     ```
     -> Extract `isRateLimitedResponse(res, errBody)` and check rate-limit on both primary `403` and `publicRes.status === 403` (F3).
   - Anchor 2 (`L420–424`):
     ```ts
     const payload = (await res.json().catch(() => null)) as {
       workflow_runs?: RawWorkflowRun[];
     } | null;
     const runs = Array.isArray(payload?.workflow_runs)
       ? payload.workflow_runs
       : [];
     const selected = selectRelevantRun(runs, headSha);
     ```
     -> Use `const selected = selectRelevantRun(runs, headSha) || runs[0] || null;` so a run whose commit SHA moved is still surfaced (F1), and compact helper formatting to keep `ciChecks.ts <= 435` lines (F5).

2. `packages/userscript-hud/src/ui/hudCiChecks.ts` _(modify)_

   - Anchor 1 (`L184–204` & `L252–278`):
     ```ts
     let baselineBranchHeadOid = '';
     ...
     const stopPolling = (reason?: string) => {
     ```
     -> Add `let trackedBranch = '';` and `resolveKnownBranchOid(branch: string): string` (returning `state.targetHeadOid` only when `branch === targetBranch && state.targetHeadBranch === targetBranch`, or `state.headOid` when `branch === baseBranch`). In `stopPolling`, reset `baselineBranchHeadOid = '';`.
   - Anchor 2 (`L290–330` & `L419–422`):
     ```ts
     const runStatusCycle = async (fromPoll: boolean): Promise<void> => {
     ...
     baselineBranchHeadOid = res.latestBranchHeadOid || state.targetHeadOid || state.headOid || '';
     ```
     -> If `trackedBranch && trackedBranch !== branch`, reset `baselineBranchHeadOid = ''`. Set `trackedBranch = branch`. Compute `const comparisonBaseOid = baselineBranchHeadOid || resolveKnownBranchOid(branch);` _before_ calling `evaluateCiCheckRun({ ..., baselineBranchHeadOid: comparisonBaseOid, ... })`. Pass `...(polling && baselineBranchHeadOid ? { headSha: baselineBranchHeadOid } : {})` to `fetchCi`. In `dispatchChecksNow`, set `baselineBranchHeadOid = res.latestBranchHeadOid || resolveKnownBranchOid(branch);`. Compact file to `<= 435` lines (F1, F2, F5).

3. `packages/userscript-hud/src/ui/shadowHud.ts` _(modify)_

   - Anchor (`L272–294`):
     ```ts
     bindHudConfigInputs({
       dom,
       config,
       state,
       resetPatchOidState,
       clearTargetOidState,
     ```
     -> Pass a wrapper `(st) => { clearTargetOidState(st); ciChecks?.stopPolling(); }` (and stop `ciChecks` inside `dom.targetBranchClearBtn` / target branch change) so changing or clearing Target Branch always halts active CI polling and resets `baselineBranchHeadOid` (F2).

4. `scripts/patches_and_tests/test-ci-checks.mjs` _(modify)_

   - Anchor (`L374–408` & `L603–630`):
     -> Add assertions for:
     - Public fallback `403` rate-limit returning `'GitHub Actions API rate limit reached — wait 30-60 seconds and retry.'` (F3).
     - Manual `checkStatusNow()` (`↻` without prior `dispatchChecksNow()`) comparing `latestBranchHeadOid` against `state.headOid` (and `state.targetHeadOid` when `targetBranch` is set) and auto-syncing the OID when `prettier --write` advanced the branch (F1).
     - `stopPolling()` / target-branch switch clearing `baselineBranchHeadOid` so no cross-branch OID overwrite occurs (F2).
     - Line-count assertions verifying `ciChecks.ts <= 440` lines and `hudCiChecks.ts <= 440` lines (F5).

5. `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md` _(modify)_
   - Anchor (`L20–24`):
     -> Clarify that `.github/workflows/bridge-checks.yml` uses `on: workflow_dispatch` exclusively (avoiding duplicate runs alongside `Auto on Apply`) while keeping the `[skip ci]` job guard (F4).

---

## 3. Risk & Complexity

| Step                                                                                   | Score |  Tier   | Risk & Mitigation                                                                                                                              |
| :------------------------------------------------------------------------------------- | :---: | :-----: | :--------------------------------------------------------------------------------------------------------------------------------------------- | --- | ------- | --- | --------------------------------------------------------------------------------------- |
| Step 1 (`ciChecks.ts` rate-limit parity, `headSha` fallback & compaction)              | 4/10  | `FLASH` | Keep `selectRelevantRun(runs, headSha)                                                                                                         |     | runs[0] |     | null`scoped to`ciChecks.ts`so`releaseStatus.ts` strict merge-SHA matching is untouched. |
| Step 2 (`hudCiChecks.ts` & `shadowHud.ts` baseline seeding, target reset & compaction) | 5/10  | `FLASH` | Never fall back to base `state.headOid` when `targetBranch !== baseBranch`; keep `shadowHud.ts < 410` lines and `hudCiChecks.ts <= 435` lines. |
| Step 3 (`test-ci-checks.mjs` & `Plan 33` doc sync)                                     | 4/10  | `FLASH` | Deterministically test manual `↻` OID sync, target-branch isolation, public `403` rate-limit, and line-count caps.                             |

- **Combined Complexity Score:** `5/10` (`FLASH`)

---

## 4. Optimization Hint

- Execute all 3 steps together in a single fresh chat via `#exec plan-20261209210251-xq1y all` (or paste `output.md` directly into the new chat).

---

## 5. Checkpoint Policy

- **Touched Packages:** `packages/edge-worker`, `packages/userscript-hud`, `scripts/patches_and_tests`, `plans`.
- **Sequential Verification Gates:**
  1. `npm run typecheck`
  2. `node scripts/patches_and_tests/test-ci-checks.mjs`
  3. `node scripts/patches_and_tests/run-regressions.mjs --skip-smoke`
  4. `node scripts/patches_and_tests/worker-smoke.mjs --skip-live-health --skip-dist-sync`

---

## 6. Acceptance & Invariant Checklist

1. **Manual `↻` & Target-Branch OID Sync (F1):** Clicking `↻` (`checkStatusNow`) without a prior `dispatchChecksNow` compares `latestBranchHeadOid` against the active branch's known HUD token (`state.targetHeadOid` on a target branch, `state.headOid` on the base branch) and auto-syncs it when `prettier --write` advances the branch; active target branches never inherit base-branch `state.headOid` as `baselineBranchHeadOid`.
2. **Target-Branch Change/Clear Reset (F2):** Changing or clearing `Target Branch` immediately stops active CI polling and resets `baselineBranchHeadOid` so no cross-branch OID overwrite can occur.
3. **Public Fallback `403` Rate-Limit Diagnostic (F3):** If an authenticated `status` call returns `403` and the unauthenticated public retry also returns `403` with `x-ratelimit-remaining: 0` or a rate-limit body, `handleCiChecksRequest` returns the rate-limit message rather than `"Actions: Read"`.
4. **Spec Alignment & `< 440`-Line Headroom (F4 & F5):** `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md` reflects `workflow_dispatch`-only triggering, and both `packages/edge-worker/src/modules/ciChecks.ts` and `packages/userscript-hud/src/ui/hudCiChecks.ts` are `<= 440` lines (`< 500` invariant passes with `>= 60` lines of headroom).
