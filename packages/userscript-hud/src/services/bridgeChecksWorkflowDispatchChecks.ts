/**
 * Part 2 of the bundled `.github/workflows/bridge-checks.yml` template:
 * `quality-checks` (`workflow_dispatch`) check, test, build, audit, Prettier
 * check/commit, and coverage summary steps.
 */

export const BRIDGE_CHECKS_DISPATCH_CHECKS_YAML = `
      - name: Run Check / Typecheck
        if: \${{ inputs.run_check != false && inputs.run_check != 'false' }}
        env:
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

      - name: Run Tests
        if: \${{ inputs.run_test != false && inputs.run_test != 'false' }}
        env:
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

      - name: Run Build
        if: \${{ inputs.run_build == true || inputs.run_build == 'true' }}
        env:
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
              if (typeof scripts.build !== "string" || !scripts.build.trim()) process.exit(0);
              execFileSync("npm", ["run", "build"], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:build\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            python -m compileall -q -x '(\\.git|node_modules|\\.venv|venv|dist|build)' .
            echo "python:compileall" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_GO" = "true" ]; then
            go build ./...
            echo "go:build" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo build
            echo "rust:build" >> /tmp/.bridge-checks-ran
          fi

      - name: Run Audit & Secret Scan
        if: \${{ inputs.run_audit == true || inputs.run_audit == 'true' }}
        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
        run: |
          node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);
            const skipPath = /(?:^|\\/)(?:node_modules|dist|build|\\.git)\\/|package-lock\\.json$|\\.min\\./i;
            const ignoreLine = /REDACTED|example|dummy|fake|placeholder|1234567890/i;
            const rules = [
              ["Private Key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
              ["GitHub Token", /\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}\\b/],
              ["GitHub Fine-Grained PAT", /\\bgithub_pat_[A-Za-z0-9_]{30,}\\b/],
              ["AWS Access Key", /\\bAKIA[0-9A-Z]{16}\\b/],
              ["Google API Key", /\\bAIza[0-9A-Za-z_-]{35}\\b/],
              ["Stripe Live Key", /\\bsk_live_[0-9A-Za-z]{24,}\\b/],
            ];
            const hits = [];
            for (const file of files) {
              if (skipPath.test(file)) continue;
              let buf;
              try { buf = fs.readFileSync(file); } catch { continue; }
              if (buf.length > 512 * 1024 || buf.includes(0)) continue;
              const lines = buf.toString("utf8").split(/\\r?\\n/);
              for (let i = 0; i < lines.length; i += 1) {
                const line = lines[i];
                if (ignoreLine.test(line)) continue;
                for (const [label, re] of rules) {
                  if (re.test(line)) hits.push(file + ":" + (i + 1) + ": " + label);
                }
              }
            }
            if (hits.length > 0) {
              console.error("Potential secrets detected:\\n" + hits.join("\\n"));
              process.exit(1);
            }
            fs.appendFileSync("/tmp/.bridge-checks-ran", "audit:secret-scan\\n");
          '
          if [ "$HAS_NODE" = "true" ] && [ -f package-lock.json ]; then
            npm audit --audit-level=high --omit=dev
            echo "node:audit" >> /tmp/.bridge-checks-ran
          fi

      - name: Run Prettier (Check)
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'check' }}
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
          "\${CMD[@]}" --end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --check . '!.github/workflows/**' 2>&1 | tee /tmp/.bridge-prettier-check.log
          if [ -s /tmp/.bridge-prettier-check.log ] && ! grep -q "No matching files" /tmp/.bridge-prettier-check.log; then
            echo "prettier:check" >> /tmp/.bridge-checks-ran
          fi

      - name: Commit & Push Prettier Changes
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'write' }}
        env:
          TARGET_BRANCH: \${{ github.ref_name }}
        run: |
          git checkout -- .github/workflows/ 2>/dev/null || true
          if [ -s /tmp/.bridge-prettier-files ]; then
            xargs -0 -r git add -- < /tmp/.bridge-prettier-files
            if ! git diff --cached --quiet; then
              git config user.name "github-actions[bot]"
              git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
              git commit -m "style: auto-format with prettier [skip ci] [no-bump]"
              git pull --rebase --autostash origin "$TARGET_BRANCH"
              git push origin "HEAD:$TARGET_BRANCH"
            fi
          fi

      - name: Summarize Check Coverage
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
