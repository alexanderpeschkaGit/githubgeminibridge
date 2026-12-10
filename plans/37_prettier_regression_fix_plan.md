# Plan 37: Fix Post-Prettier Release Regression, Smoke Quote Parity & CI Ordering

> **Base Snapshot:** `main` @ `44baafc8` (`v3.5.3`)
> **Target Branch:** `fix/prettierFix` *(no leading `/`)*
> **Scope:** Fix `Run Regression Suite` failures from `Prettier: Write` (`44baafc8`), restore single-quote / `< 500L` / `.jsonc` invariants, harden `worker-smoke.mjs` probes against quote-style drift, and run Prettier *before* check & test in `bridge-checks.yml`.

---

## 1. Confirmed Findings (from Full 16-File Audit)

| Area | Confirmed Breakage | Planned Fix |
| :--- | :--- | :--- |
| **`ciChecks.ts` & `hudCiChecks.ts` Line Ceilings** | `test-ci-checks.mjs` #8 asserts `<= 440` lines for both files; Prettier's default 80-col wrap pushed both over 440L (and `ciChecks.ts` near/over the global `< 500L` Probe 10 ceiling). | Extract pure validation & response mappers from `ciChecks.ts` into `packages/edge-worker/src/modules/ciChecksHelpers.ts` (target `ciChecks.ts <= 370L`). Move branch/OID/repo resolvers & toggle bindings from `hudCiChecks.ts` into `hudCiChecksDom.ts` (target `hudCiChecks.ts <= 380L`). |
| **Prettier Default `singleQuote: false` Broke Static Probes** | `worker-smoke.mjs` Probes 6, 7, 9, 11, 12, and 13 assert single-quoted source fragments (`path === '/api/mix'`, `from './linter'`, `type: 'text/plain'`, `'.map'`, `'bun.lock'`, `from './recentCommits'`, `getStoredValue('include_recent_commits', 'false')`), which Prettier rewrote to double quotes. Other `run-regressions.mjs` suites may hit the same drift. | Pin `"singleQuote": true` and `"printWidth": 100` in root `.prettierrc` (matching repo style and reducing vertical line inflation), and update `worker-smoke.mjs` string checks to quote-agnostic regexes so Probes 6–13 never break on quote style again. |
| **`.jsonc` Trailing Commas & Mangled Markdown Tables** | Prettier added trailing commas to `packages/edge-worker/wrangler.jsonc` and `kilo.jsonc` and mangled pipe-heavy Markdown tables (`agents.md`, `.agents/rules/edge-worker-architecture.md`). | Remove trailing commas in `wrangler.jsonc` and `kilo.jsonc`; append `*.jsonc` and `*.md` to `.prettierignore` (and `/tmp/.bridge-prettierignore` fallback). |
| **CI Step Ordering (`bridge-checks.yml`)** | `Run Prettier (Write & Commit)` currently runs *after* `Run Check / Typecheck` and `Run Tests` and commits with `[skip ci] [no-bump]`, letting formatting regressions reach `main` untested. | Move `Run Prettier (Write & Commit)` *before* `Run Check / Typecheck` and `Run Tests` in `.github/workflows/bridge-checks.yml`, and keep `BRIDGE_CHECKS_WORKFLOW_YAML` in `ciChecksMonitor.ts` byte-identical. |
| **Additional Failing Suites (Actions Log)** | `release-and-deploy.yml` runs all 35 suites via `node scripts/patches_and_tests/run-regressions.mjs`. | Run the Antigravity (Hydrogen Low) audit before Chat 1 and paste its exact failure list into Chat 1 so every broken test or `>= 500L` `.ts` file (e.g. `chatRepoContext.ts`) is fixed in Batch 1 (or Batch 1b if >8 files). |

---

## 2. Hard Invariants & HUD Patch-Formatting Contract

### Code & Release Invariants
- **Line ceilings:** `ciChecks.ts <= 440L` (target `<= 370L`), `hudCiChecks.ts <= 440L` (target `<= 380L`), and every active `.ts` file strictly `< 500L` (`worker-smoke.mjs` Probe 10).
- **Template sync:** `.github/workflows/bridge-checks.yml` and `BRIDGE_CHECKS_WORKFLOW_YAML` in `packages/userscript-hud/src/services/ciChecksMonitor.ts` MUST stay byte-identical (after CRLF normalization) with zero `eval`.
- **Trusted-Types:** Zero raw `innerHTML` / `outerHTML` / `insertAdjacentHTML` in HUD source files.
- **Bundle hygiene:** Never patch `shared/version.ts`, `gemini-bridge.user.js`, or `packages/*/dist/*`.
- **Valid Target Branch name:** Always use `fix/prettierFix` (NEVER leading slash `/fix/prettierFix`, which `isValidBranchName` rejects).

### Mandatory HUD Patch-Formatting Contract (So `⚡ Push Patch` Always Renders)
Every modification chat MUST follow these rules so `harvester.ts` and `parseV2PatchPayloadFromCode` attach the inline Apply/Check buttons:
1. Emit **exactly ONE** standalone top-level ```json code block — never wrap it inside an outer ```markdown block.
2. Top-level JSON keys must be strictly `commitMessage` (non-empty string) and `patches` (non-empty array), optionally `preflight` — NEVER include worker fields (`repo`, `branch`, `expectedHeadOid`, `targetBranch`).
3. Valid JSON only (`JSON.parse`-clean): escape every newline in string values as `\n`, every double quote as `\"`, and omit trailing commas.
4. Each file path may appear **at most once** in `patches` (`action`: `modify` with `blocks: [{ search, replace }]`, `create` with `fullContent`, or `delete`).
5. Never include canonical example paths or ellipsis/truncation placeholders inside any `replace` or `fullContent` string (even in `.md` files, because `checkPlaceholderErrors` scans all created files).

---

## 3. Pre-Flight Step (Antigravity — Hydrogen Low, Read-Only)

Run this read-only diagnostic in Antigravity before starting Chat 1 and paste its short report into the Chat 1 prompt:

- `gh run list --workflow release-and-deploy.yml --branch main --limit 3 --json databaseId,headSha,status,conclusion,createdAt`
- `gh run view <RUN_ID> --log-failed`
- `git fetch origin main` followed by the `node -e` `origin/main` `.ts` line-count check (`>= 440` lines).

---

## 4. Multi-Chat Batch Roadmap

> **PAT Isolation:** Batch 1 touches zero `.github/workflows/*` files so it immediately unblocks releases even if `GITHUB_PAT` lacks `Workflows: Read and write`. Workflow ordering lives in Batch 2.

| Chat | Batch | Files | Goal |
| :--- | :--- | :--- | :--- |
| **Chat 1** | **Batch 1** | `packages/edge-worker/src/modules/ciChecksHelpers.ts` *(create)*, `packages/edge-worker/src/modules/ciChecks.ts`, `packages/userscript-hud/src/ui/hudCiChecksDom.ts`, `packages/userscript-hud/src/ui/hudCiChecks.ts`, `packages/edge-worker/wrangler.jsonc`, `kilo.jsonc`, `.prettierignore`, `.prettierrc` *(create)*, `scripts/patches_and_tests/worker-smoke.mjs` *(+ any extra failing file from Antigravity log)* | Fix line-count failures, JSONC trailing commas, Prettier config/ignores, and quote-agnostic smoke probes. |
| **Chat 1b** *(only if Antigravity log lists 3+ extra broken files)* | **Batch 1b** | Additional `>= 500L` `.ts` files or failing test files from the Actions log | Keep every batch atomic and well within context limits. |
| **Chat 2** | **Batch 2** | `.github/workflows/bridge-checks.yml`, `packages/userscript-hud/src/services/ciChecksMonitor.ts`, `scripts/patches_and_tests/test-ci-checks.mjs` | Move `Run Prettier (Write & Commit)` ahead of `Run Check` & `Run Tests`, sync fallback ignore list & HUD template, and add regression assertions. |

---

## 5. Ready-to-Paste Prompts for Gemini App

### Chat 1 — Batch 1 (Regression Fixes, Prettier Config & Smoke Hardening)

**HUD Setup before clicking `📦 Load Repo Mix`:**
- `Branch`: `fix/prettierFix` | `Target Branch`: *(empty — since this plan commit already created `fix/prettierFix`)*
- CI Checks Bar: **Auto on Apply** = `OFF` | Click `🗑️ Clear` if queue is non-empty
- **Only these files**: `ON` | **Only these folders**: `OFF`
- **Additional Files** *(add any extra failing file reported by Antigravity)*:
  `plans/37_prettier_regression_fix_plan.md, packages/edge-worker/src/modules/ciChecks.ts, packages/edge-worker/src/modules/ciChecksLogs.ts, packages/userscript-hud/src/ui/hudCiChecks.ts, packages/userscript-hud/src/ui/hudCiChecksDom.ts, packages/edge-worker/wrangler.jsonc, kilo.jsonc, .prettierignore, scripts/patches_and_tests/worker-smoke.mjs, scripts/patches_and_tests/test-ci-checks.mjs, shared/types.ts`

**Prompt to paste:**

    Implement Batch 1 of plans/37_prettier_regression_fix_plan.md on branch fix/prettierFix.

    Antigravity Actions Log Report:
    <PASTE COMPACT FAILURE REPORT HERE>

    Scope (strictly these files, plus any extra failing file named in the report above):
    1. packages/edge-worker/src/modules/ciChecksHelpers.ts (create: pure Web APIs only — extract RawWorkflowRun, DEFAULT_BRANCH, DEFAULT_CI_WORKFLOW_FILE, RATE_LIMIT_MSG, sanitizeGithubHtmlUrl, isRateLimitedResponse, normalizePrettierMode, toWorkflowRunSummary, buildStatusError, and validateCiChecksRequest from ciChecks.ts)
    2. packages/edge-worker/src/modules/ciChecks.ts (modify: import/re-export DEFAULT_CI_WORKFLOW_FILE and normalizePrettierMode from ./ciChecksHelpers; preserve all existing exports; keep <= 370 lines)
    3. packages/userscript-hud/src/ui/hudCiChecksDom.ts (modify: add pure branch/OID/repo resolvers, phase-to-card-class mapper, and config-toggle binding helper; zero innerHTML; zero runtime imports from hudStylesAndDom.ts)
    4. packages/userscript-hud/src/ui/hudCiChecks.ts (modify: delegate to ./hudCiChecksDom helpers; preserve all exports and runtime behavior; keep <= 380 lines)
    5. packages/edge-worker/wrangler.jsonc and kilo.jsonc (modify: remove trailing commas)
    6. .prettierignore (modify: append *.jsonc and *.md)
    7. .prettierrc (create: {"printWidth": 100, "singleQuote": true, "trailingComma": "all"})
    8. scripts/patches_and_tests/worker-smoke.mjs (modify: make quote-sensitive includes() assertions in Probes 6, 7, 9, 11, 12, and 13 quote-agnostic using regexes matching both single and double quotes)

    HUD Patch-Formatting Rules (STRICT):
    - Output EXACTLY ONE standalone top-level ```json code block (never wrapped in ```markdown).
    - Valid JSON with ONLY top-level keys "commitMessage" and "patches" (no branch/expectedHeadOid).
    - Each file path appears at most once; 2-4 lines verbatim search context from the attached snapshot; zero placeholders; no shared/version.ts or dist/ changes.

---

### Chat 2 — Batch 2 (CI Workflow Ordering & Template Sync)

**HUD Setup before clicking `📦 Load Repo Mix` (after Batch 1 commits):**
- `Branch`: `fix/prettierFix` | `Target Branch`: *(empty)*
- CI Checks Bar: **Auto on Apply** = `OFF` | Click `🗑️ Clear` if queue is non-empty
- **Only these files**: `ON` | **Only these folders**: `OFF`
- **Additional Files**:
  `plans/37_prettier_regression_fix_plan.md, .github/workflows/bridge-checks.yml, packages/userscript-hud/src/services/ciChecksMonitor.ts, .prettierignore, scripts/patches_and_tests/test-ci-checks.mjs`

**Prompt to paste:**

    Implement Batch 2 of plans/37_prettier_regression_fix_plan.md on branch fix/prettierFix.

    Scope (strictly these 3 files):
    1. .github/workflows/bridge-checks.yml (move "Run Prettier (Write & Commit)" step BEFORE "Run Check / Typecheck" and "Run Tests"; add *.jsonc and *.md to the /tmp/.bridge-prettierignore fallback; preserve zero eval, .github/workflows/** exclusions, git checkout -- .github/workflows/, and [skip ci] [no-bump])
    2. packages/userscript-hud/src/services/ciChecksMonitor.ts (update BRIDGE_CHECKS_WORKFLOW_YAML so it is byte-identical to .github/workflows/bridge-checks.yml)
    3. scripts/patches_and_tests/test-ci-checks.mjs (assert .prettierignore excludes *.jsonc and *.md, and assert "Run Prettier (Write & Commit)" appears before "Run Check / Typecheck" and "Run Tests" in .github/workflows/bridge-checks.yml)

    HUD Patch-Formatting Rules (STRICT):
    - Output EXACTLY ONE standalone top-level ```json code block (never wrapped in ```markdown).
    - Valid JSON with ONLY top-level keys "commitMessage" and "patches" (no branch/expectedHeadOid).
    - Each file path appears at most once; 2-4 lines verbatim search context from the attached snapshot; zero placeholders; no shared/version.ts or dist/ changes.

---

## 6. Verification & Release Checklist

1. On `fix/prettierFix`, click `▶️ Run` in the HUD CI Checks bar with `check` = ON, `test` = ON, `Prettier` = `Write` (verifies the new `.prettierrc` + Prettier-first ordering + full 35-suite regression gate in one run).
2. Switch HUD to `Branch` = `main`, `Target Branch` = `fix/prettierFix`, Bump = `Auto` (patch), and click `🔀 Merge`.
3. Confirm `Release Userscript & Deploy Edge Worker` finishes green in the Self-Deploy Monitor, then update Tampermonkey (`⟳` -> `⬆ Install`) and reload.
4. *(Optional follow-up)* Restore Prettier-mangled Markdown tables in `agents.md`, `.agents/rules/edge-worker-architecture.md`, and `plans/36_ci_checks_hardening_plan.md` from `46e4a555`.
