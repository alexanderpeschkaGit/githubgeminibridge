/**
 * Part 3 of the bundled `.github/workflows/bridge-checks.yml` template:
 * dedicated read-only `pr-checks` job (`contents: read`, never writes to git)
 * with multi-language dependency caching.
 */

import {
  buildRunCheckStepYaml,
  buildRunTestsStepYaml,
  buildRuntimeSetupStepsYaml,
  COVERAGE_SUMMARY_STEPS_YAML,
  DETECT_STACKS_STEP_YAML,
  INSTALL_DEPS_STEP_YAML,
} from './bridgeChecksWorkflowSharedSteps';

export const BRIDGE_CHECKS_PR_JOB_YAML = `
  pr-checks:
    name: Pull Request Quality Checks (Read-Only)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    if: github.event_name == 'pull_request' && !contains(github.event.head_commit.message, '[skip ci]') && !contains(github.event.pull_request.title, '[skip ci]')
    permissions:
      contents: read

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

${DETECT_STACKS_STEP_YAML}
${buildRuntimeSetupStepsYaml()}
${INSTALL_DEPS_STEP_YAML}
${buildRunCheckStepYaml()}
${buildRunTestsStepYaml()}
${COVERAGE_SUMMARY_STEPS_YAML}`;
