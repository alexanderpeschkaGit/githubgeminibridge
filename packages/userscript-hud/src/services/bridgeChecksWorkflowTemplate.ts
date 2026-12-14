/**
 * Bundled multi-language auto-detect GitHub Actions workflow template for
 * `.github/workflows/bridge-checks.yml`, kept byte-identical to the repository
 * workflow file and verified by `scripts/patches_and_tests/test-ci-checks.mjs`.
 */

import type { GeminiPatchPayload } from '../types';
import { BRIDGE_CHECKS_DISPATCH_SETUP_YAML } from './bridgeChecksWorkflowDispatchSetup';
import { BRIDGE_CHECKS_DISPATCH_CHECKS_YAML } from './bridgeChecksWorkflowDispatchChecks';
import { BRIDGE_CHECKS_PR_JOB_YAML } from './bridgeChecksWorkflowPrJob';

export const CI_CHECKS_WORKFLOW_PATH = '.github/workflows/bridge-checks.yml';

export const BRIDGE_CHECKS_WORKFLOW_YAML =
  BRIDGE_CHECKS_DISPATCH_SETUP_YAML + BRIDGE_CHECKS_DISPATCH_CHECKS_YAML + BRIDGE_CHECKS_PR_JOB_YAML;

/**
 * Generates a ready-to-apply V2 GeminiPatchPayload creating `.github/workflows/bridge-checks.yml`
 * so any target repository can install the universal multi-language checks workflow in 1 click.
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
