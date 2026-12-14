/**
 * Part 1 of the bundled `.github/workflows/bridge-checks.yml` template:
 * workflow triggers, least-privilege top-level `contents: read`, and
 * `quality-checks` (`workflow_dispatch`) stack detection, caching, install,
 * and Prettier write steps.
 */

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

      - name: Detect Repository Stacks
        id: stacks
        run: |
          : > /tmp/.bridge-checks-ran
          HAS_NODE=false
          HAS_NPM_LOCK=false
          HAS_PYTHON=false
          HAS_PIP_CACHE=false
          HAS_GO=false
          HAS_GO_SUM=false
          HAS_RUST=false
          HAS_CARGO_TOML=false
          [ -f package.json ] && HAS_NODE=true
          [ -f package-lock.json ] && HAS_NPM_LOCK=true
          if [ -f pyproject.toml ] || [ -f requirements.txt ] || [ -f setup.py ] || [ -f setup.cfg ] || [ -n "$(git ls-files '*.py' | head -n 1)" ]; then
            HAS_PYTHON=true
          fi
          if [ -f requirements.txt ] || [ -f pyproject.toml ]; then
            HAS_PIP_CACHE=true
          fi
          [ -f go.mod ] && HAS_GO=true
          if [ -f go.sum ] || [ -f go.mod ]; then
            HAS_GO_SUM=true
          fi
          [ -f Cargo.toml ] && HAS_RUST=true
          [ -f Cargo.toml ] && HAS_CARGO_TOML=true
          echo "has_node=\${HAS_NODE}" >> "$GITHUB_OUTPUT"
          echo "has_npm_lock=\${HAS_NPM_LOCK}" >> "$GITHUB_OUTPUT"
          echo "has_python=\${HAS_PYTHON}" >> "$GITHUB_OUTPUT"
          echo "has_pip_cache=\${HAS_PIP_CACHE}" >> "$GITHUB_OUTPUT"
          echo "has_go=\${HAS_GO}" >> "$GITHUB_OUTPUT"
          echo "has_go_sum=\${HAS_GO_SUM}" >> "$GITHUB_OUTPUT"
          echo "has_rust=\${HAS_RUST}" >> "$GITHUB_OUTPUT"
          echo "has_cargo_toml=\${HAS_CARGO_TOML}" >> "$GITHUB_OUTPUT"
          echo "Detected stacks: node=\${HAS_NODE} (lock=\${HAS_NPM_LOCK}) python=\${HAS_PYTHON} (pip=\${HAS_PIP_CACHE}) go=\${HAS_GO} (sum=\${HAS_GO_SUM}) rust=\${HAS_RUST}"

      - name: Setup Node.js (cached npm)
        if: \${{ steps.stacks.outputs.has_npm_lock == 'true' }}
        uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: 'npm'

      - name: Setup Node.js
        if: \${{ steps.stacks.outputs.has_npm_lock != 'true' && (steps.stacks.outputs.has_node == 'true' || inputs.prettier_mode == 'check' || inputs.prettier_mode == 'write' || inputs.run_audit == true || inputs.run_audit == 'true') }}
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Cache npm packages (no lockfile)
        if: \${{ steps.stacks.outputs.has_node == 'true' && steps.stacks.outputs.has_npm_lock != 'true' }}
        uses: actions/cache@v4
        with:
          path: ~/.npm
          key: \${{ runner.os }}-npm-\${{ hashFiles('**/package.json') }}
          restore-keys: |
            \${{ runner.os }}-npm-

      - name: Setup Python (cached pip)
        if: \${{ steps.stacks.outputs.has_python == 'true' && steps.stacks.outputs.has_pip_cache == 'true' }}
        uses: actions/setup-python@v5
        with:
          python-version: '3.12'
          cache: 'pip'

      - name: Setup Python
        if: \${{ steps.stacks.outputs.has_python == 'true' && steps.stacks.outputs.has_pip_cache != 'true' }}
        uses: actions/setup-python@v5
        with:
          python-version: '3.12'

      - name: Setup Go
        if: \${{ steps.stacks.outputs.has_go == 'true' }}
        uses: actions/setup-go@v5
        with:
          go-version: 'stable'
          cache: true

      - name: Cache Rust Cargo
        if: \${{ steps.stacks.outputs.has_cargo_toml == 'true' }}
        uses: actions/cache@v4
        with:
          path: |
            ~/.cargo/bin/
            ~/.cargo/registry/index/
            ~/.cargo/registry/cache/
            ~/.cargo/git/db/
            target/
          key: \${{ runner.os }}-cargo-\${{ hashFiles('**/Cargo.lock', '**/Cargo.toml') }}
          restore-keys: |
            \${{ runner.os }}-cargo-

      - name: Setup Rust
        if: \${{ steps.stacks.outputs.has_rust == 'true' }}
        run: rustup component add clippy || true

      - name: Install Dependencies
        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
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
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            [ -f requirements.txt ] && python -m pip install -q -r requirements.txt || true
            if [ -f pyproject.toml ] || [ -f setup.py ]; then
              python -m pip install -q -e . || true
            fi
            python -m pip install -q ruff pytest
          fi
          if [ "$HAS_GO" = "true" ]; then
            go mod download
          fi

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
