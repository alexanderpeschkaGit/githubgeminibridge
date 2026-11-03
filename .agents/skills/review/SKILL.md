---
name: review
description: >-
  Audit the code in context without modifying it.
  Triggered when the user uses the #review tag or /review command.
---

# Review Workflow

- Audit the code in context without modifying it.
- Treat all applicable local project instructions (like `AGENTS.md`) as the authoritative review contract. Check the reviewed code against its protected behaviors, architecture boundaries, performance requirements, and implementation safeguards rather than limiting the review to generic code quality.
- Prioritize findings by severity: security, correctness, data loss, deployment, performance, maintainability, then style.
- For every finding, identify the affected file and location, explain the impact, and give a concise remediation direction.
- Check Userscript HUD and Edge-Worker runtime compatibility: Shadow-DOM encapsulation (`#gemini-edge-hud-root`), Trusted-Types compliance, CSP-bypass via `GM_xmlhttpRequest`, Z-index stability (`2147483647`), MutationObserver hygiene / debouncing, and Cloudflare Worker memory/execution limits.
- **Reference & Path Integrity Audit:** Verify that all file paths, scripts, modules, and config references mentioned in skills, documentation, and execution plans physically exist in the repository.
- **Checklist-Driven Audit Mode (`#review #flash`):**
  When a review is triggered with an `Acceptance & Invariant Checklist` (from a plan or prompt), systematically audit each target file against every specified invariant (Point-by-Point Evaluation). Structure the audit report into:
  1. **Invariant Evaluation Table / Findings:** For each criterion, state `[PASS | FAIL | WARNING]` with file:line citations and root-cause analysis.
  2. **Targeted Polish / Remediation (when explicitly requested):** If the user requests fixing issues found during review (e.g. "Post-Audit Polish"), apply targeted fixes directly under the Single-Action Protocol from `flash/SKILL.md`, followed by sequential verification (`npm run typecheck` in every touched package, then `node scripts/patches_and_tests/worker-smoke.mjs`).
- State clearly when no material issues are found and mention any validation limits.
- Small illustrative excerpts are allowed when necessary, but do not rewrite complete files.
