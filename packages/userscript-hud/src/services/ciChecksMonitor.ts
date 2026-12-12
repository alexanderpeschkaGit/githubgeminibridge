/**
 * Pure state-evaluation, #solve CI failure repair prompt builder, and workflow
 * template generator for the generic HUD GitHub Actions Quality Checks bar.
 * Kept free of Shadow-DOM dependencies so it is deterministically unit-testable in Node.
 */

import type { CiPrettierMode, GeminiPatchPayload, WorkflowRunSummary } from '../types';
import {
  ANCHOR_CONTEXT_RULE_SELF_HEALING,
  PLACEHOLDER_BAN_EXAMPLES_EXTENDED,
} from '../../../../shared/promptContracts';

export const CI_CHECKS_WORKFLOW_PATH = '.github/workflows/bridge-checks.yml';
export const CI_CHECKS_POLL_INTERVAL_MS = 6_000;
export const CI_CHECKS_INITIAL_DELAY_MS = 2_500;
export const CI_CHECKS_MAX_POLLS = 35;
export const CI_FAILURE_PROMPT_HEADER_PREFIX = '#solve CI Workflow Failure Repair Prompt';

export type CiCheckMonitorPhase = 'idle' | 'running' | 'passed' | 'failed';

export interface CiCheckEvaluationInput {
  run: WorkflowRunSummary | null;
  actionsAccess?: 'ok' | 'public_fallback' | 'unavailable';
  errorMessage?: string;
  branch: string;
  baselineBranchHeadOid?: string;
  latestBranchHeadOid?: string;
  failedStepName?: string;
  failureLogExcerpt?: string;
  polling: boolean;
  prettierMode?: CiPrettierMode;
}

export interface CiCheckEvaluationResult {
  phase: CiCheckMonitorPhase;
  badgeText: string;
  badgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  summaryMessage: string;
  headMoved: boolean;
  newBranchHeadOid?: string;
  shouldStopPolling: boolean;
  canInjectRepair: boolean;
}

const FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;

function isFailureConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

export function evaluateCiCheckRun(input: CiCheckEvaluationInput): CiCheckEvaluationResult {
  const {
    run,
    actionsAccess,
    errorMessage,
    branch,
    baselineBranchHeadOid,
    latestBranchHeadOid,
    failedStepName,
    failureLogExcerpt,
    polling,
    prettierMode,
  } = input;

  const baseOid = (baselineBranchHeadOid || '').trim();
  const latestOid = (latestBranchHeadOid || '').trim();
  const headMoved = Boolean(
    FULL_SHA_REGEX.test(latestOid) &&
      baseOid &&
      FULL_SHA_REGEX.test(baseOid) &&
      latestOid.toLowerCase() !== baseOid.toLowerCase(),
  );

  const completed = run?.status === 'completed';
  const succeeded = completed && run?.conclusion === 'success';
  const failed = completed && isFailureConclusion(run?.conclusion);
  const running = Boolean(run && !completed);
  const stepName = (failedStepName || run?.failedStepName || '').trim();

  if (actionsAccess === 'unavailable' && errorMessage) {
    return {
      phase: 'idle',
      badgeText: 'CI: n/a',
      badgeTone: 'warn',
      summaryMessage: errorMessage,
      headMoved: false,
      shouldStopPolling: true,
      canInjectRepair: false,
    };
  }

  if (failed) {
    const stepSuffix = stepName ? ` at "${stepName}"` : '';
    const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : '';
    return {
      phase: 'failed',
      badgeText: `CI: ${run?.conclusion || 'failed'}`,
      badgeTone: 'error',
      summaryMessage: `❌ Checks failed on ${branch}${shaSuffix}${stepSuffix}. Click "🔧 Send CI Failure to Chat" to repair.`,
      headMoved,
      ...(headMoved ? { newBranchHeadOid: latestOid } : {}),
      shouldStopPolling: true,
      canInjectRepair: Boolean(stepName || failureLogExcerpt || run),
    };
  }

  if (running) {
    const statusLabel = run?.status === 'queued' ? 'CI: queued' : 'CI: running';
    const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : '';
    return {
      phase: 'running',
      badgeText: statusLabel,
      badgeTone: 'info',
      summaryMessage: `⏳ Running GitHub Actions checks on ${branch}${shaSuffix}…`,
      headMoved: false,
      shouldStopPolling: false,
      canInjectRepair: false,
    };
  }

  if (succeeded) {
    const shortSha = (latestOid || run?.headSha || '').slice(0, 7);
    const shaLabel = shortSha ? ` (@${shortSha})` : '';
    const formattedSuffix =
      headMoved && prettierMode === 'write'
        ? ` · ✨ Prettier formatted branch (HEAD synced to @${latestOid.slice(0, 7)})`
        : headMoved
          ? ` · 🔄 Branch HEAD synced to @${latestOid.slice(0, 7)}`
          : '';
    return {
      phase: 'passed',
      badgeText: 'CI: passed ✓',
      badgeTone: 'success',
      summaryMessage: `✅ GitHub Actions checks passed on ${branch}${shaLabel}${formattedSuffix}.`,
      headMoved,
      ...(headMoved ? { newBranchHeadOid: latestOid } : {}),
      shouldStopPolling: true,
      canInjectRepair: false,
    };
  }

  if (polling) {
    return {
      phase: 'running',
      badgeText: 'CI: waiting',
      badgeTone: 'info',
      summaryMessage: `⏳ Waiting for GitHub Actions run to start on ${branch}…`,
      headMoved: false,
      shouldStopPolling: false,
      canInjectRepair: false,
    };
  }

  return {
    phase: 'idle',
    badgeText: 'CI: idle',
    badgeTone: 'idle',
    summaryMessage: 'Select checks (check / test / prettier) and click ▶️ Run.',
    headMoved: false,
    shouldStopPolling: true,
    canInjectRepair: false,
  };
}

export interface CiFailureRepairPromptInput {
  repo: string;
  branch: string;
  headSha?: string;
  failedStepName?: string;
  failureLogExcerpt?: string;
  runUrl?: string;
}

/**
 * Builds a manual-only #solve repair prompt from a failed GitHub Actions check run.
 */
export function buildCiFailureRepairPrompt(input: CiFailureRepairPromptInput): string {
  const repo = (input.repo || '').trim() || '(unknown-repo)';
  const branch = (input.branch || '').trim() || 'main';
  const headSha = (input.headSha || '').trim() || '(latest)';
  const stepName = (input.failedStepName || '').trim() || 'Quality Checks';
  const logExcerpt = (input.failureLogExcerpt || '').trim();
  const runUrlLine = input.runUrl ? `\nWorkflow Run URL: ${input.runUrl}` : '';

  const logSection = logExcerpt
    ? `\nGitHub Actions Failure Log Excerpt ("${stepName}"):\n\`\`\`text\n${logExcerpt}\n\`\`\`\n`
    : `\nFailed Step: "${stepName}" (no log excerpt available — inspect the repository context and fix the failing check/test script).\n`;

  return `${CI_FAILURE_PROMPT_HEADER_PREFIX}

GitHub Actions quality checks failed for repository "${repo}" on branch "${branch}" at commit "${headSha}".
Failed Step: "${stepName}"${runUrlLine}
${logSection}
Fix Instructions:
1. Analyze the CI failure log above and fix ALL reported TypeScript, lint, test, or formatting errors across the affected files.
2. Hard Guardrail: NEVER use placeholder comments like ${PLACEHOLDER_BAN_EXAMPLES_EXTENDED}. Always provide complete search/replace blocks or full file content.
3. ${ANCHOR_CONTEXT_RULE_SELF_HEALING}
4. Output Format: Emit exactly ONE directly importable Markdown/JSON patch block (\`\`\`json or \`\`\`md) containing a single valid GeminiPatchPayload JSON object (payload only — do NOT include worker fields like "branch" or "expectedHeadOid") with "commitMessage": "fix(ci): resolve ${stepName} failure" and "patches": [...].
`;
}

export const BRIDGE_CHECKS_WORKFLOW_YAML = `name: Bridge Quality Checks (Check, Test & Prettier)

on:
  workflow_dispatch:
    inputs:
      run_check:
        description: 'Run check / typecheck / lint from package.json'
        required: false
        default: true
        type: boolean
      run_test:
        description: 'Run unit / regression tests (npm test)'
        required: false
        default: true
        type: boolean
      prettier_mode:
        description: 'Prettier mode (off, check, or write)'
        required: false
        default: 'off'
        type: choice
        options:
          - 'off'
          - 'check'
          - 'write'

permissions:
  contents: write

concurrency:
  group: bridge-checks-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  quality-checks:
    name: Configurable Quality Checks
    runs-on: ubuntu-latest
    timeout-minutes: 10
    if: github.event_name == 'workflow_dispatch' || !contains(github.event.head_commit.message, '[skip ci]')

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Install Dependencies
        run: |
          if [ -f package-lock.json ]; then
            npm ci || npm install --no-package-lock
          elif [ -f package.json ]; then
            npm install --no-package-lock
          fi
          node -e '
            const fs = require("fs");
            const path = require("path");
            const { execFileSync } = require("child_process");
            if (!fs.existsSync("package.json")) process.exit(0);
            const rootPkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
            if (rootPkg && rootPkg.workspaces) process.exit(0);
            if (!fs.existsSync("packages")) process.exit(0);
            for (const entry of fs.readdirSync("packages", { withFileTypes: true })) {
              if (!entry.isDirectory()) continue;
              const pkgDir = path.join("packages", entry.name);
              const pkgPath = path.join(pkgDir, "package.json");
              if (!fs.existsSync(pkgPath)) continue;
              const subPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
              const hasDeps =
                (subPkg.dependencies && Object.keys(subPkg.dependencies).length > 0) ||
                (subPkg.devDependencies && Object.keys(subPkg.devDependencies).length > 0);
              if (!hasDeps) continue;
              execFileSync("npm", ["install", "--no-package-lock", "--no-audit", "--no-fund"], {
                cwd: pkgDir,
                stdio: "inherit",
              });
            }
          '

      - name: Run Prettier (Write)
        if: \${{ inputs.prettier_mode == 'write' }}
        run: |
          IGNORE_ARGS=()
          if [ ! -f .prettierignore ]; then
            cat <<'EOF' > /tmp/.bridge-prettierignore
          node_modules/
          dist/
          packages/*/dist/
          build/
          .wrangler/
          .github/workflows/
          coverage/
          package-lock.json
          *.min.*
          *.jsonc
          *.md
          gemini-bridge.user.js
          EOF
            IGNORE_ARGS=(--ignore-path /tmp/.bridge-prettierignore)
          fi
          if [ -x ./node_modules/.bin/prettier ]; then
            ./node_modules/.bin/prettier "\${IGNORE_ARGS[@]}" --end-of-line auto --write . '!.github/workflows/**'
          else
            npx --yes prettier@3.4.2 "\${IGNORE_ARGS[@]}" --end-of-line auto --write . '!.github/workflows/**'
          fi
          git checkout -- .github/workflows/ 2>/dev/null || true

      - name: Run Check / Typecheck
        if: \${{ inputs.run_check != false && inputs.run_check != 'false' }}
        run: |
          node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            if (!fs.existsSync("package.json")) process.exit(0);
            const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
            const scripts = (pkg && pkg.scripts) || {};
            const chosen = ["check", "typecheck", "lint"].find((n) => typeof scripts[n] === "string" && scripts[n].trim());
            if (!chosen) process.exit(0);
            execFileSync("npm", ["run", chosen], { stdio: "inherit" });
          '

      - name: Run Tests
        if: \${{ inputs.run_test != false && inputs.run_test != 'false' }}
        run: |
          node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            if (!fs.existsSync("package.json")) process.exit(0);
            const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
            const scripts = (pkg && pkg.scripts) || {};
            if (typeof scripts.test !== "string" || !scripts.test.trim()) process.exit(0);
            execFileSync("npm", ["test"], { stdio: "inherit" });
          '

      - name: Run Prettier (Check)
        if: \${{ inputs.prettier_mode == 'check' }}
        run: |
          IGNORE_ARGS=()
          if [ ! -f .prettierignore ]; then
            cat <<'EOF' > /tmp/.bridge-prettierignore
          node_modules/
          dist/
          packages/*/dist/
          build/
          .wrangler/
          .github/workflows/
          coverage/
          package-lock.json
          *.min.*
          *.jsonc
          *.md
          gemini-bridge.user.js
          EOF
            IGNORE_ARGS=(--ignore-path /tmp/.bridge-prettierignore)
          fi
          if [ -x ./node_modules/.bin/prettier ]; then
            ./node_modules/.bin/prettier "\${IGNORE_ARGS[@]}" --end-of-line auto --check . '!.github/workflows/**'
          else
            npx --yes prettier@3.4.2 "\${IGNORE_ARGS[@]}" --end-of-line auto --check . '!.github/workflows/**'
          fi

      - name: Commit & Push Prettier Changes
        if: \${{ inputs.prettier_mode == 'write' }}
        env:
          TARGET_BRANCH: \${{ github.ref_name }}
        run: |
          git checkout -- .github/workflows/ 2>/dev/null || true
          if ! git diff --quiet; then
            git config user.name "github-actions[bot]"
            git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
            git add -u
            git commit -m "style: auto-format with prettier [skip ci] [no-bump]"
            git pull --rebase --autostash origin "$TARGET_BRANCH"
            git push origin "HEAD:$TARGET_BRANCH"
          fi
`;

/**
 * Generates a ready-to-apply V2 GeminiPatchPayload creating `.github/workflows/bridge-checks.yml`
 * so any target repository can install the configurable checks workflow in 1 click.
 */
export function buildBridgeChecksWorkflowPatchPayload(): GeminiPatchPayload {
  return {
    commitMessage: 'ci: add configurable bridge-checks GitHub Actions workflow',
    patches: [
      {
        path: CI_CHECKS_WORKFLOW_PATH,
        action: 'create',
        fullContent: BRIDGE_CHECKS_WORKFLOW_YAML,
      },
    ],
  };
}
