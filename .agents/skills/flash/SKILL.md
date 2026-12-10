---
name: flash
description: >-
  Enforce high-stability execution rules optimized for high-speed / Flash models and the DeepSeek-Flash (V4.1) profile (#dflash).
  Triggered when the user uses the #flash, /flash, #dflash, or /dflash command.
---

# Flash Workflow

- Enforce high-stability execution rules optimized for high-speed / Flash models when modifying files, running terminal tasks, or debugging. Act as a global modifier enforcing these rules even if used without a specific workflow command.
- **Single-Action Protocol:** Perform exactly one state-changing shell command per step. Wait for output/exit codes before proceeding. Read-only tool calls may be batched in one message; state-changing shell commands are never batched. Concurrent independent file edits are permitted if they do not violate model context limits.
- **Pre-Edit Verification:** Always extract anchor snippets directly from disk using `grep` or `read` before emitting file edits. Never edit from memory.
- **No Command Chaining:** Never invent and chain shell commands using `&&` or `;`. Execute steps sequentially. (Pre-defined standard npm/project scripts are exempt). This is mandatory on PowerShell 5.1, which does not support `&&` at all.
- **Diagnostic Requirement:** If a step fails, execute an explicit diagnostic command (e.g., inspecting files, logs, or git status) to trace the root cause before attempting a secondary fix.
- **500+ Lines Exemption Protocol:** When modifying or decomposing files >= 500 lines under `#flash`, the mandatory Pro delegation is waived under the following strict conditions: (1) Never rewrite or output the edited monolith in full; (2) Use strictly localized Anchor Snippets (1-3 lines context) for surgical search-and-replace edits; (3) Decompose monolithic files by extracting types (`*.types.ts`), pure helpers (`*Utils.ts`), or hooks (`use*.ts`) into separate files <= 300 lines first, keeping the diff in the main file minimal. The "no full file" restriction applies to the edited monolith only; newly extracted modules may be written in full while they stay `<= 300` lines.
- **Structured Reasoning:** Keep reasoning concise and structured. Never write reasoning, scratchpad text, or `<thought>` tags into chat messages, files, code, or commits.
- Can be combined with execution requests (e.g., `#flash #exec 1` or `/flash /refactor`) to enforce stability during automated edits.
- **Budget Mode (Zero-PRO):** When combined with execution workflows (`#flash #exec` or `#flash #exec-wave`), or when `#dflash`, `--no-pro`, `--no-pro-escalation`, or an explicit user instruction suppresses PRO escalation, automatic escalation to `pro` subagents on validation errors is disabled. If a targeted Flash fix does not resolve a failure, execution halts cleanly in **Graceful Pause (Dirty Inspection)** to protect token budgets. These tokens are intent markers, not CLI flags that Kilo parses.

---

## DeepSeek-Flash V4.1 Profile (`#dflash` / `/dflash`)

Applies to the runtime model IDs `deepseek/deepseek-flash` and `kilo/deepseek/deepseek-v4.1-flash`. `#dflash` is a profile modifier, not a separate workflow: all `#flash` rules above stay active.

For detailed profile specifications (verify-before-edit mandates, batch/tier limits, error budgets, subagent propagation, and reasoning discipline), see:

- Modular Reference: [references/dflash.md](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/flash/references/dflash.md)
- Kilo Code Protocol: [.agents/rules/kilo-code.md](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/rules/kilo-code.md)
