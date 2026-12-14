/**
 * Pure state-evaluation, #solve CI failure repair prompt builder, and workflow
 * template generator for the generic HUD GitHub Actions Quality Checks bar.
 * Kept free of Shadow-DOM dependencies so it is deterministically unit-testable in Node.
 */

import type { CiChecksOutcome, CiPrettierMode, WorkflowRunSummary } from '../types';
import {
  ANCHOR_CONTEXT_RULE_SELF_HEALING,
  PLACEHOLDER_BAN_EXAMPLES_EXTENDED,
} from '../../../../shared/promptContracts';
export {
  CI_CHECKS_WORKFLOW_PATH,
  BRIDGE_CHECKS_WORKFLOW_YAML,
  buildBridgeChecksWorkflowPatchPayload,
} from './bridgeChecksWorkflowTemplate';

export const CI_CHECKS_POLL_INTERVAL_MS = 6_000;
export const CI_CHECKS_INITIAL_DELAY_MS = 2_500;
export const CI_CHECKS_MAX_POLLS = 35;
export const CI_FAILURE_PROMPT_HEADER_PREFIX = '#solve CI Workflow Failure Repair Prompt';

export type CiCheckMonitorPhase = 'idle' | 'running' | 'passed' | 'failed' | 'warn';

export interface CiCheckEvaluationInput {
  run: WorkflowRunSummary | null;
  actionsAccess?: 'ok' | 'unavailable';
  errorMessage?: string;
  branch: string;
  baselineBranchHeadOid?: string;
  latestBranchHeadOid?: string;
  failedStepName?: string;
  failureLogExcerpt?: string;
  polling: boolean;
  prettierMode?: CiPrettierMode;
  workflowMissing?: boolean;
  fallbackToRepoRuns?: boolean;
  checksOutcome?: CiChecksOutcome;
  coverageWarning?: string;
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
  highlightWorkflowButton?: boolean;
  shouldAutoExpand?: boolean;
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
    workflowMissing,
    fallbackToRepoRuns,
    checksOutcome,
    coverageWarning,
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
  const missingWf = Boolean(workflowMissing);
  const missingWfSuffix = missingWf
    ? fallbackToRepoRuns
      ? ' · ⚠️ bridge-checks.yml missing (fallback workflow shown — click "📋 +Workflow").'
      : ' · ⚠️ bridge-checks.yml missing (click "📋 +Workflow").'
    : '';

  if (actionsAccess === 'unavailable' && errorMessage) {
    return {
      phase: missingWf ? 'warn' : 'idle',
      badgeText: missingWf ? 'CI: no workflow' : 'CI: n/a',
      badgeTone: 'warn',
      summaryMessage: missingWf
        ? `⚠️ .github/workflows/bridge-checks.yml is missing on ${branch} — click "📋 +Workflow" to queue it.`
        : errorMessage,
      headMoved: false,
      shouldStopPolling: true,
      canInjectRepair: false,
      highlightWorkflowButton: missingWf,
      shouldAutoExpand: true,
    };
  }

  if (failed) {
    const stepSuffix = stepName ? ` at "${stepName}"` : '';
    const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : '';
    return {
      phase: 'failed',
      badgeText: `CI: ${run?.conclusion || 'failed'}`,
      badgeTone: 'error',
      summaryMessage: `❌ Checks failed on ${branch}${shaSuffix}${stepSuffix}. Click "🔧 Send CI Failure to Chat" to repair.${missingWfSuffix}`,
      headMoved,
      ...(headMoved ? { newBranchHeadOid: latestOid } : {}),
      shouldStopPolling: true,
      canInjectRepair: Boolean(stepName || failureLogExcerpt || run),
      highlightWorkflowButton: missingWf,
      shouldAutoExpand: true,
    };
  }

  if (running) {
    const statusLabel = run?.status === 'queued' ? 'CI: queued' : 'CI: running';
    const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : '';
    return {
      phase: 'running',
      badgeText: statusLabel,
      badgeTone: 'info',
      summaryMessage: `⏳ Running GitHub Actions checks on ${branch}${shaSuffix}…${missingWfSuffix}`,
      headMoved: false,
      shouldStopPolling: false,
      canInjectRepair: false,
      highlightWorkflowButton: missingWf,
      shouldAutoExpand: true,
    };
  }

  if (succeeded) {
    if (checksOutcome === 'no_checks') {
      const warnDetail =
        (coverageWarning || '').trim() ||
        `Workflow completed on ${branch} with 0 checks executed. Verify detected language/scripts or selected checks — open Logs ↗.`;
      return {
        phase: 'warn',
        badgeText: 'CI: no checks',
        badgeTone: 'warn',
        summaryMessage: `⚠️ ${warnDetail}${missingWfSuffix}`,
        headMoved,
        ...(headMoved ? { newBranchHeadOid: latestOid } : {}),
        shouldStopPolling: true,
        canInjectRepair: false,
        highlightWorkflowButton: missingWf,
        shouldAutoExpand: true,
      };
    }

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
      summaryMessage: `✅ GitHub Actions checks passed on ${branch}${shaLabel}${formattedSuffix}.${missingWfSuffix}`,
      headMoved,
      ...(headMoved ? { newBranchHeadOid: latestOid } : {}),
      shouldStopPolling: true,
      canInjectRepair: false,
      highlightWorkflowButton: missingWf,
      shouldAutoExpand: true,
    };
  }

  if (missingWf) {
    return {
      phase: 'warn',
      badgeText: 'CI: no workflow',
      badgeTone: 'warn',
      summaryMessage: `⚠️ .github/workflows/bridge-checks.yml is missing on ${branch} — click "📋 +Workflow" to add it.`,
      headMoved: false,
      shouldStopPolling: true,
      canInjectRepair: false,
      highlightWorkflowButton: true,
      shouldAutoExpand: true,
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
      shouldAutoExpand: true,
    };
  }

  return {
    phase: 'idle',
    badgeText: 'CI: idle',
    badgeTone: 'idle',
    summaryMessage: 'Select checks (check / test / build / audit / prettier) and click ▶️ Run.',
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
