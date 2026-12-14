/**
 * Shared multi-language step builders composed by both `quality-checks`
 * (`workflow_dispatch`) and `pr-checks` (`pull_request`) in the bundled
 * `.github/workflows/bridge-checks.yml` template so both jobs stay in parity.
 */

export const DETECT_STACKS_STEP_YAML = `      - name: Detect Repository Stacks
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
`;

export function buildRuntimeSetupStepsYaml(extraNodeIf?: string): string {
  const nodeFallbackIf = extraNodeIf
    ? `steps.stacks.outputs.has_npm_lock != 'true' && (steps.stacks.outputs.has_node == 'true' || ${extraNodeIf})`
    : `steps.stacks.outputs.has_node == 'true' && steps.stacks.outputs.has_npm_lock != 'true'`;

  return `      - name: Setup Node.js (cached npm)
        if: \${{ steps.stacks.outputs.has_npm_lock == 'true' }}
        uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: 'npm'

      - name: Setup Node.js
        if: \${{ ${nodeFallbackIf} }}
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
`;
}

export const INSTALL_DEPS_STEP_YAML = `      - name: Install Dependencies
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
`;

export function buildRunCheckStepYaml(ifCondition?: string): string {
  const ifLine = ifCondition ? `        if: \${{ ${ifCondition} }}\n` : '';
  return `      - name: Run Check / Typecheck
${ifLine}        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
          HAS_RUST: \${{ steps.stacks.outputs.has_rust }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            node -e '
              const fs = require("fs");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              const scripts = (pkg && pkg.scripts) || {};
              const chosen = ["check", "typecheck", "lint"].find((n) => typeof scripts[n] === "string" && scripts[n].trim());
              if (!chosen) process.exit(0);
              execFileSync("npm", ["run", chosen], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:" + chosen + "\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            ruff check .
            echo "python:ruff" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_GO" = "true" ]; then
            UNFORMATTED=$(gofmt -l .)
            if [ -n "$UNFORMATTED" ]; then
              echo "Unformatted Go files:"
              echo "$UNFORMATTED"
              exit 1
            fi
            go vet ./...
            echo "go:fmt+vet" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo check --all-targets
            cargo clippy --all-targets
            echo "rust:check+clippy" >> /tmp/.bridge-checks-ran
          fi
`;
}

export function buildRunTestsStepYaml(ifCondition?: string): string {
  const ifLine = ifCondition ? `        if: \${{ ${ifCondition} }}\n` : '';
  return `      - name: Run Tests
${ifLine}        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
          HAS_RUST: \${{ steps.stacks.outputs.has_rust }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            node -e '
              const fs = require("fs");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              const scripts = (pkg && pkg.scripts) || {};
              if (typeof scripts.test !== "string" || !scripts.test.trim()) process.exit(0);
              execFileSync("npm", ["test"], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:test\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            set +e
            pytest
            PYTEST_RC=$?
            set -e
            if [ "$PYTEST_RC" -eq 0 ]; then
              echo "python:pytest" >> /tmp/.bridge-checks-ran
            elif [ "$PYTEST_RC" -ne 5 ]; then
              exit "$PYTEST_RC"
            fi
          fi
          if [ "$HAS_GO" = "true" ]; then
            go test ./...
            echo "go:test" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo test
            echo "rust:test" >> /tmp/.bridge-checks-ran
          fi
`;
}

export const COVERAGE_SUMMARY_STEPS_YAML = `      - name: Summarize Check Coverage
        id: coverage
        run: |
          COUNT=0
          if [ -f /tmp/.bridge-checks-ran ]; then
            COUNT=$(wc -l < /tmp/.bridge-checks-ran | tr -d ' ')
          fi
          echo "executed=\${COUNT}" >> "$GITHUB_OUTPUT"
          echo "Checks executed: \${COUNT}"
          if [ -s /tmp/.bridge-checks-ran ]; then
            cat /tmp/.bridge-checks-ran
          fi

      - name: No Checks Executed Warning
        if: \${{ steps.coverage.outputs.executed == '0' }}
        run: |
          echo "::warning title=No Checks Executed::0 selected checks executed in this repository."
`;
