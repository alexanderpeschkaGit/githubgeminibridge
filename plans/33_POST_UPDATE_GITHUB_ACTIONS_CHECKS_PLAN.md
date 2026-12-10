# Plan 33: Configurable Post-Update GitHub Actions Quality Checks, Head-OID Sync & Closed-Loop CI Failure Repair

## Execution Metadata

- **Plan ID:** plan-20261209185240-tdfb
- **Artifact Path:** .tmp/plans/plan-20261209185240-tdfb.md (mirrored at `plans/33_POST_UPDATE_GITHUB_ACTIONS_CHECKS_PLAN.md`)
- **Base SHA:** no-git
- **Recommended Workflow:** #exec
- **Recommended Execution Model:** HYBRID (FLASH + PRO)
- **Flash-Only Viability:** YES (Micro-Batched <= 6)
- **Complexity Assessment:** Cross-layer post-update CI check pipeline spanning a safe, zero-eval GitHub Actions workflow template (`.github/workflows/bridge-checks.yml`), an Edge Worker `/api/ci-checks` endpoint (`dispatch`, `status` with live branch HEAD detection, and sanitized failure-log extraction), and a generic Shadow-DOM HUD CI Checks bar with selectable command toggles (`check`, `test`, `prettier`), `prettier --write` HEAD-OID auto-sync, and 1-click `#solve` CI failure repair prompt injection.

---

## 1. Architecture & Logic

### Overview

Enable any repository connected to the Gemini-to-GitHub-Bridge to run selectable post-update quality checks via GitHub Actions (`npm run check` / `typecheck`, `npm test`, and `prettier` in `off` | `check` | `write` modes), monitor the live workflow run in the Shadow-DOM HUD, automatically synchronize the HUD's optimistic concurrency token (`headOid` / `targetHeadOid`) whenever `prettier --write` pushes an auto-format commit, and inject a structured `#solve` repair prompt with the failing step's log excerpt into the Gemini / AI Studio chat composer on CI failure (`autoSubmit = false`).

### Key Architectural Safeguards

1. **Zero Command Injection (Allowlisted Workflow Inputs Only):**
   - Never pass raw shell strings to `eval` in GitHub Actions.
   - `.github/workflows/bridge-checks.yml` triggers exclusively via `workflow_dispatch` with strictly typed inputs (`run_check: boolean`, `run_test: boolean`, `prettier_mode: choice ['off', 'check', 'write']`), avoiding duplicate runs when `Auto on Apply` is enabled while retaining a job-level `[skip ci]` guard against formatting loops.
   - Each step inspects `package.json` safely via `node -e` and runs only the canonical npm/prettier script (`npm run check` → fallback `npm run typecheck` → fallback `npm run lint`; `npm test`; `npx --yes prettier --check .` or `--write .`).
2. **Automatic Branch HEAD-OID Synchronization After `prettier --write`:**
   - When `prettier_mode == 'write'` modifies files, the workflow commits with `style: auto-format with prettier [skip ci] [no-bump]` and pushes to `github.ref_name`.
   - `POST /api/ci-checks` (`action: 'status'`) resolves the live branch ref SHA (`latestBranchHeadOid`) alongside the workflow run summary.
   - If the run succeeds and `latestBranchHeadOid` differs from the pre-run commit SHA (`headMoved: true`), the HUD automatically updates `state.targetHeadOid` (when a Target Branch is active) or `state.headOid` (when committing directly to the base branch) via `patchOidStore.ts`, preventing false `GIT_CONFLICT` errors on subsequent patches.
3. **Closed-Loop CI Failure → `#solve` Repair Prompt (`autoSubmit = false`):**
   - When a workflow run concludes with `failure`, `POST /api/ci-checks` (`includeFailureLogs: true`) locates the failed job/step, fetches `/repos/{owner}/{repo}/actions/jobs/{jobId}/logs`, strips ANSI escape sequences, redacts secret patterns (`ghp_`, `github_pat_`, `Bearer `, `AIza`), and extracts a bounded tail excerpt (`<= 4,000` chars).
   - The HUD displays `🔧 Send CI Failure to Chat`, which builds a `#solve CI Workflow Failure Repair Prompt` containing the repo, branch, evaluated commit SHA, failed step name, and log excerpt, and inserts it into the chat composer without auto-submitting.

### Sequenced Execution Steps

- **Step 1 — Shared Wire Contracts & Safe GitHub Actions Workflow Template (`[Score: 4/10 | Tier: FLASH | Independent]`):**
  - Extend `shared/types.ts` with `CiPrettierMode` (`'off' | 'check' | 'write'`), `CiCheckSelection` (`runCheck: boolean`, `runTest: boolean`, `prettierMode: CiPrettierMode`), `WorkerCiChecksRequest` (`action: 'status' | 'dispatch'`, `repo`, `branch`, `workflowFile?`, `headSha?`, `checks?`, `includeFailureLogs?`), and `WorkerCiChecksResponse` (`status`, `actionsAccess`, `run`, `latestBranchHeadOid?`, `failedStepName?`, `failureLogExcerpt?`, `dispatched?`, `errorMessage?`).
  - Create `.github/workflows/bridge-checks.yml` implementing `workflow_dispatch` (with `run_check`, `run_test`, `prettier_mode`) and `[skip ci]` loop protection.
- **Step 2 — Edge Worker `/api/ci-checks` Module & Route Wiring (`[Score: 6/10 | Tier: FLASH | Depends on: Step 1]`):**
  - Create `packages/edge-worker/src/modules/ciChecks.ts` (pure Web APIs, zero Node.js imports, `< 350` lines) implementing `handleCiChecksRequest`:
    - Input validation (`SAFE_REPO_SEGMENT_PATTERN`, `isValidBranchName`, `SAFE_WORKFLOW_FILE_PATTERN`, strict boolean/enum check sanitization).
    - `action === 'dispatch'`: calls `POST /repos/{owner}/{repo}/actions/workflows/${workflowFile}/dispatches` with `{ ref: branch, inputs: { run_check, run_test, prettier_mode } }`; classifies `403`/`404` into actionable `Actions: Read and write` or missing-workflow diagnostics.
    - `action === 'status'`: queries workflow runs for `workflowFile` (falling back to repo-wide `/actions/runs?branch=...` when `workflowFile` is omitted or `'auto'`), fetches `latestBranchHeadOid` from `/git/ref/heads/${encodeBranchPath(branch)}`, and when `includeFailureLogs` is true on a failed run, fetches and sanitizes the failed job's log tail (`sanitizeCiLogExcerpt`).
  - Wire `POST /api/ci-checks` in `packages/edge-worker/src/index.ts`.
- **Step 3 — HUD Config Storage, Worker Client & Pure CI Check Service (`[Score: 5/10 | Tier: FLASH | Depends on: Step 1, Step 2]`):**
  - Add `ciRunCheck: boolean`, `ciRunTest: boolean`, `ciPrettierMode: CiPrettierMode`, and `ciAutoTriggerOnCommit: boolean` to `HudConfig` in `packages/userscript-hud/src/types.ts` and persist them in `packages/userscript-hud/src/services/storage.ts`.
  - Add `requestCiChecks` in `packages/userscript-hud/src/services/workerClient.ts`.
  - Create `packages/userscript-hud/src/services/ciChecksMonitor.ts` (`< 260` lines) with pure state evaluation (`evaluateCiCheckRun`), `buildCiFailureRepairPrompt` (`#solve CI Workflow Failure Repair Prompt`), and `BRIDGE_CHECKS_WORKFLOW_TEMPLATE` (for 1-click workflow setup in target repos).
- **Step 4 — Shadow-DOM HUD CI Checks Bar, Auto-Trigger & OID Sync (`[Score: 6/10 | Tier: FLASH | Depends on: Step 3]`):**
  - Add compact `.hud-ci-checks-*` styles and `ciChecksSlot?: HTMLDivElement` in `packages/userscript-hud/src/ui/hudStylesAndDom.ts` and mount `ciChecksSlot` in `packages/userscript-hud/src/ui/hudDomSections.ts` + `hudDomTree.ts`.
  - Create `packages/userscript-hud/src/ui/hudCiChecks.ts` (`< 280` lines, zero `innerHTML`, monotonic `cycleToken` race guard) rendering:
    - Checkboxes `[x] check`, `[x] test`, `<select> Prettier: Off | Check | Write`, `[ ] Auto on Apply`
    - Buttons `▶️ Run`, `↻`, `Logs ↗`, `📋 Workflow`, and conditional `🔧 Send CI Failure to Chat`
    - Auto-syncing `state.headOid` / `state.targetHeadOid` via `setSourceHeadOid` / `setTargetHeadOid` when `latestBranchHeadOid` advances after a `prettier --write` run.
  - Wire `initHudCiChecks` in `packages/userscript-hud/src/ui/shadowHud.ts` and trigger `ciChecks?.onCommitLanded(effectiveBranch, newHeadOid)` from `packages/userscript-hud/src/ui/hudApplyPatch.ts` when `config.ciAutoTriggerOnCommit` is enabled.
- **Step 5 — Regression Suite, Documentation Sync & Verification Gates (`[Score: 5/10 | Tier: FLASH | Depends on: Step 2, Step 3, Step 4]`):**
  - Create `scripts/patches_and_tests/test-ci-checks.mjs` and register it in `scripts/patches_and_tests/run-regressions.mjs` covering:
    - `.github/workflows/bridge-checks.yml` YAML security invariants (zero `eval`, `[skip ci]` guard, typed inputs, `[no-bump]` on prettier commits).
    - `handleCiChecksRequest` (`dispatch`, `status`, rate-limit 403 vs `Actions: Read and write` 403, ANSI-stripped & token-redacted `failureLogExcerpt`, `latestBranchHeadOid` resolution).
    - HUD `hudCiChecks.ts` toggle persistence, `cycleToken` race cancellation, `prettier --write` HEAD-OID auto-sync, and `🔧 Send CI Failure to Chat` manual prompt injection (`autoSubmit = false`).
  - Sync `agents.md`, `.agents/rules/edge-worker-architecture.md`, and `.agents/rules/userscript-shadow-hud.md`.

---

## 2. File Inventory

1. `shared/types.ts` _(modify)_
   - Anchor: `// 3d. RELEASE & DEPLOY STATUS (/api/release-status)` -> add Section `3e. CONFIGURABLE CI CHECKS (/api/ci-checks)` with `CiPrettierMode`, `CiCheckSelection`, `WorkerCiChecksRequest`, and `WorkerCiChecksResponse`.
2. `.github/workflows/bridge-checks.yml` _(create)_
   - Reusable GitHub Actions workflow with `workflow_dispatch` inputs (`run_check`, `run_test`, `prettier_mode`) and safe `package.json` script execution.
3. `packages/edge-worker/src/modules/ciChecks.ts` _(create)_
   - Pure Web-API handler `handleCiChecksRequest` + `sanitizeCiLogExcerpt`.
4. `packages/edge-worker/src/index.ts` _(modify)_
   - Anchor: `if (request.method === 'POST' && path === '/api/release-status') {` -> add `POST /api/ci-checks` route delegating to `handleCiChecksRequest`.
5. `packages/userscript-hud/src/types.ts` _(modify)_
   - Anchor: `disableRepomixIgnoreCf: boolean;` -> add `ciRunCheck: boolean;`, `ciRunTest: boolean;`, `ciPrettierMode: 'off' | 'check' | 'write';`, `ciAutoTriggerOnCommit: boolean;`.
6. `packages/userscript-hud/src/services/storage.ts` _(modify)_
   - Anchor: `disableRepomixIgnoreCf: false,` in `DEFAULT_HUD_CONFIG`, `loadHudConfig`, and `saveHudConfig` -> persist `ci_run_check` (default `true`), `ci_run_test` (default `true`), `ci_prettier_mode` (default `'off'`), and `ci_auto_trigger_on_commit` (default `false`).
7. `packages/userscript-hud/src/services/workerClient.ts` _(modify)_
   - Anchor: `export async function requestReleaseStatus(` -> add `export async function requestCiChecks(cfg: HudConfig, req: WorkerCiChecksRequest): Promise<WorkerCiChecksResponse>`.
8. `packages/userscript-hud/src/services/ciChecksMonitor.ts` _(create)_
   - Pure evaluation helpers `evaluateCiCheckRun`, `buildCiFailureRepairPrompt`, and `BRIDGE_CHECKS_WORKFLOW_TEMPLATE`.
9. `packages/userscript-hud/src/ui/hudStylesAndDom.ts` _(modify)_
   - Anchor: `deployMonitorSlot?: HTMLDivElement;` -> add `ciChecksSlot?: HTMLDivElement;` and compact `.hud-ci-checks-*` CSS rules.
10. `packages/userscript-hud/src/ui/hudDomSections.ts` _(modify)_
    - Anchor: `const deployMonitorSlot = createHudElement('div', 'hud-deploy-slot');` -> create and append `ciChecksSlot` (`div.hud-ci-checks-slot`).
11. `packages/userscript-hud/src/ui/hudDomTree.ts` _(modify)_
    - Anchor: `deployMonitorSlot: shell.deployMonitorSlot,` -> forward `ciChecksSlot: shell.ciChecksSlot,`.
12. `packages/userscript-hud/src/ui/hudCiChecks.ts` _(create)_
    - Shadow-DOM controller `initHudCiChecks` (zero `innerHTML`, `cycleToken` guard, command checkboxes, `▶️ Run`, `↻`, `🔧 Send CI Failure to Chat`, and `prettier --write` OID auto-sync).
13. `packages/userscript-hud/src/ui/hudApplyPatch.ts` _(modify)_
    - Anchor: `onConversationRepoBound?: () => void;` -> add optional `onPatchCommitted?: (info: { branch: string; newHeadOid?: string }) => void;` and invoke after `COMMITTED` in `applyHudPatch` and `runHolisticQueuePatch`.
14. `packages/userscript-hud/src/ui/hudQueueActions.ts` _(modify)_
    - Anchor: `onConversationRepoBound?: () => void;` -> thread `onPatchCommitted` to `applyHudPatch` and `runHolisticQueuePatch`.
15. `packages/userscript-hud/src/ui/shadowHud.ts` _(modify)_
    - Anchor: `deployMonitor = initHudDeployMonitor({` -> initialize `initHudCiChecks` and pass `onPatchCommitted` into `bindHudQueueActions`.
16. `scripts/patches_and_tests/test-ci-checks.mjs` _(create)_
    - Comprehensive regression test suite for workflow YAML safety, Edge Worker `/api/ci-checks`, log sanitization, HUD toggles, OID auto-sync, and `#solve` failure repair prompt injection.
17. `scripts/patches_and_tests/run-regressions.mjs` _(modify)_
    - Anchor: `id: 'merge-fallback-and-deploy-monitor',` -> register `ci-checks` (`test-ci-checks.mjs`).
18. `agents.md`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md` _(modify)_
    - Sync module inventory and architectural rules.

---

## 3. Risk & Complexity

| Step                                                          | Score |  Tier   | Risk & Mitigation                                                                                                                          |
| :------------------------------------------------------------ | :---: | :-----: | :----------------------------------------------------------------------------------------------------------------------------------------- |
| Step 1 (Shared types & `bridge-checks.yml`)                   | 4/10  | `FLASH` | Enforce zero `eval`, `[skip ci]` guard, and `[no-bump]` on `prettier --write` commits.                                                     |
| Step 2 (Worker `ciChecks.ts` & `/api/ci-checks`)              | 6/10  | `FLASH` | Keep `ciChecks.ts` `< 350` lines, pure Web APIs only, rate-limit `403` guard before fallback, and strict token/ANSI scrubbing on job logs. |
| Step 3 (HUD storage, `workerClient.ts`, `ciChecksMonitor.ts`) | 5/10  | `FLASH` | Keep pure state machine and `#solve` prompt builder isolated in `ciChecksMonitor.ts` for fast Node testing.                                |
| Step 4 (Shadow-DOM `hudCiChecks.ts` & OID sync)               | 6/10  | `FLASH` | `hudStylesAndDom.ts` is 450 lines — keep new CSS concise (`<= 25` lines) so it stays `< 500` lines; zero `innerHTML`.                      |
| Step 5 (Regression suite & docs sync)                         | 5/10  | `FLASH` | Test all error paths, OID sync after `prettier --write`, and `cycleToken` race cancellation deterministically.                             |

---

## 4. Optimization Hint

- Can be executed in a single `#exec plan-20261209185240-tdfb all` pass or split into 2 chats (Chat 1: Steps 1–2 Worker + Workflow; Chat 2: Steps 3–5 HUD + Tests + Docs). The standalone `output.md` prompt provides the complete end-to-end execution specification for a fresh chat.

---

## 5. Checkpoint Policy

- **Touched Packages:** `shared`, `packages/edge-worker`, `packages/userscript-hud`, `.github/workflows`, `scripts/patches_and_tests`, `.agents`, `plans`.
- **Verification Gates (Run Sequentially):**
  1. `npm run typecheck`
  2. `node scripts/patches_and_tests/test-ci-checks.mjs`
  3. `npm test`
  4. `npm run test:smoke` (verify Probe 10 `< 500` line ceiling across all active `.ts` files)

---

## 6. Acceptance & Invariant Checklist

1. **Zero Command Injection:** `.github/workflows/bridge-checks.yml` uses only boolean/choice inputs (`run_check`, `run_test`, `prettier_mode`) and never interpolates untrusted strings into shell commands.
2. **Prettier `--write` Concurrency Token Sync:** When a workflow run pushes a formatting commit (`latestBranchHeadOid !== triggerHeadSha`), the HUD automatically updates its active branch OID (`headOid` or `targetHeadOid`) so subsequent patches never fail with a stale `GIT_CONFLICT`.
3. **Sanitized Closed-Loop CI Failure Repair:** Failed runs extract `failedStepName` and an ANSI-stripped, token-redacted `failureLogExcerpt` (`<= 4,000` chars), and clicking `🔧 Send CI Failure to Chat` injects a `#solve` repair prompt with `autoSubmit = false`.
4. **Actionable PAT Scope Diagnostics:** `403` responses on workflow dispatch clearly distinguish rate limits from missing `Actions: Read and write` permissions on `GITHUB_PAT`.
5. **Line-Count & Platform Invariants:** Every active `.ts` file remains strictly `< 500` lines (`hudStylesAndDom.ts < 500`, `shadowHud.ts < 500`), zero Node.js imports exist in `packages/edge-worker/src/`, and zero raw `innerHTML` exists in `packages/userscript-hud/src/`.
