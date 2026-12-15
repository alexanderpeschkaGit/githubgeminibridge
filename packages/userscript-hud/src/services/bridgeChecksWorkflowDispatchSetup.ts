/**
 * Part 1 of the bundled `.github/workflows/bridge-checks.yml` template:
 * workflow triggers, least-privilege top-level `contents: read`, and
 * `quality-checks` (`workflow_dispatch`) stack detection, caching, install,
 * and Prettier write steps.
 */

import {
  buildRuntimeSetupStepsYaml,
  DETECT_STACKS_STEP_YAML,
  INSTALL_DEPS_STEP_YAML,
} from './bridgeChecksWorkflowSharedSteps';

export const BRIDGE_CHECKS_DISPATCH_SETUP_YAML = `name: Bridge Quality Checks (Multi-Language Auto-Detect)

on:
  workflow_dispatch:
    inputs:
      run_check:
        description: 'Run static checks / typecheck / lint (Node, Python, Go, Rust)'
        required: false
        default: true
        type: boolean
      run_test:
        description: 'Run unit / regression tests (Node, Python, Go, Rust)'
        required: false
        default: true
        type: boolean
      prettier_mode:
        description: 'Prettier mode (off, check, or write — write only on workflow_dispatch)'
        required: false
        default: 'off'
        type: choice
        options:
          - 'off'
          - 'check'
          - 'write'
      run_build:
        description: 'Run optional build / compile check (Node, Python, Go, Rust)'
        required: false
        default: false
        type: boolean
      run_audit:
        description: 'Run optional secret scan and dependency audit'
        required: false
        default: false
        type: boolean
      prettier_plugins:
        description: 'Enable optional Prettier plugins (Shell/PHP/XML/Java) when matching files exist'
        required: false
        default: false
        type: boolean
  pull_request:

permissions:
  contents: read

concurrency:
  group: bridge-checks-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  quality-checks:
    name: Configurable Quality Checks
    runs-on: ubuntu-latest
    timeout-minutes: 10
    if: github.event_name == 'workflow_dispatch'
    permissions:
      contents: write

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

${DETECT_STACKS_STEP_YAML}
${buildRuntimeSetupStepsYaml("inputs.prettier_mode == 'check' || inputs.prettier_mode == 'write' || inputs.run_audit == true || inputs.run_audit == 'true'")}
${INSTALL_DEPS_STEP_YAML}
      - name: Prepare Prettier
        if: \${{ github.event_name == 'workflow_dispatch' && (inputs.prettier_mode == 'write' || inputs.prettier_mode == 'check') }}
        env:
          PRETTIER_PLUGINS: \${{ inputs.prettier_plugins }}
        run: |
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
          fi
          : > /tmp/.bridge-prettier-plugin-args
          if [ "$PRETTIER_PLUGINS" = "true" ]; then
            PLUGINS=()
            [ -n "$(git ls-files '*.sh' '*.bash' '*.zsh' | head -n 1)" ] && PLUGINS+=(prettier-plugin-sh)
            [ -n "$(git ls-files '*.php' | head -n 1)" ] && PLUGINS+=(@prettier/plugin-php)
            [ -n "$(git ls-files '*.xml' '*.svg' '*.plist' '*.xaml' | head -n 1)" ] && PLUGINS+=(@prettier/plugin-xml)
            [ -n "$(git ls-files '*.java' | head -n 1)" ] && PLUGINS+=(prettier-plugin-java)
            if [ "\${#PLUGINS[@]}" -gt 0 ]; then
              mkdir -p /tmp/.bridge-prettier-plugins
              npm --prefix /tmp/.bridge-prettier-plugins install --no-save --no-audit --no-fund prettier@3.4.2 "\${PLUGINS[@]}"
              printf '%s\\n' "\${PLUGINS[@]}" > /tmp/.bridge-prettier-plugin-args
            fi
          fi

      - name: Run Prettier (Write)
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'write' }}
        run: |
          CMD=(npx --yes prettier@3.4.2)
          if [ -s /tmp/.bridge-prettier-plugin-args ] && [ -x /tmp/.bridge-prettier-plugins/node_modules/.bin/prettier ]; then
            CMD=(/tmp/.bridge-prettier-plugins/node_modules/.bin/prettier)
          elif [ -x ./node_modules/.bin/prettier ]; then
            CMD=(./node_modules/.bin/prettier)
          fi
          [ ! -f .prettierignore ] && CMD+=(--ignore-path /tmp/.bridge-prettierignore)
          if [ -s /tmp/.bridge-prettier-plugin-args ]; then
            while IFS= read -r plugin_name; do
              [ -n "$plugin_name" ] && CMD+=(--plugin "$plugin_name")
            done < /tmp/.bridge-prettier-plugin-args
          fi
          "\${CMD[@]}" --end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --write . '!.github/workflows/**' 2>&1 | tee /tmp/.bridge-prettier-write.log
          git checkout -- .github/workflows/ 2>/dev/null || true
          git diff --name-only -z -- ':(exclude).github/workflows/**' > /tmp/.bridge-prettier-files
          if [ -s /tmp/.bridge-prettier-write.log ] && ! grep -q "No matching files" /tmp/.bridge-prettier-write.log; then
            echo "prettier:write" >> /tmp/.bridge-checks-ran
          fi
`;
