# AI Studio Planning (`#plan`)

## 1. Runtime & Artifacts
- **Default (`target:aistudio`):** Mode C multi-chat plan (`## Batch 1 (Chat 1 of N)` …), Linux shell, No-Git Guard, Gemini 4 table below. Never emit `#exec-wave`/Scatter-Gather by default.
- **Opt-In (`target:antigravity` / `target:local`):** Delegate structure to `.agents/skills/plan/SKILL.md`.
- **Registration:** Generate ID and register via `node scripts/plan-registry.mjs` (`baseSha="no-git"` if no `.git`), write `.tmp/plans/<planId>.md`.
- **Per-Batch Fields:** Exact file inventory, verbatim 1–3L anchors, `< 500` line audit (`300–499` warn), falsifiable invariants, sequential gates from `ADAPTER.md`.

## 2. Coarse Chat Slicing
- **1 chat (Default):** `<= 10–12` prod files (excl. tests/rules). Never split for tests, small helpers, or rule docs.
- **2–3 impl chats (Cap):** Split only at `> 12–15` prod files or distinct subsystems (`edge-worker` vs `userscript-hud` vs `local-cli`); keep tests/rules with code; never >3 impl chats.
- **Read-Only `#review`:** Include for `Score >= 8`; mark **(Optional)** for `Score <= 7`.

## 3. Gemini 4 Model & Thinking Matrix
| Scope / Score | Model · Thinking | Escalation / Fallback |
| :--- | :--- | :--- |
| Planning `Score <= 6` | `Hydrogen` · `high` | — |
| Planning `Score >= 7` | `Neon` · `high` (or `Carbon` · `high`) | Crisp anchors enable faster exec |
| `Score 1–3` (copy, config, CSS, small tests, `#patch`) | `Hydrogen` · `low` (`medium` if 3–4 files) | — |
| `Score 4–6` (scoped features, `<= 12` prod files) | `Hydrogen` · `high` | `Neon` · `medium` for complex TS wiring |
| `Score 7–8` (splits, HUD state, Worker/GraphQL/tarball) | `Neon` · `high` | `Neon` · `xhigh` or `Carbon` · `high` after 1–2 fails |
| `Score 9–10` / Final `#review` | `Carbon` · `high` *(max `high`)* | Fallback: `Neon` · `xhigh` / `Hydrogen` · `xhigh` |

## 4. Launcher Block Format
Print compact Execution Metadata, then per chat **outside** the fenced block:
- `### Chat X of N — <Short Title>`
- `**Recommended Model & Depth:** Gemini 4 <Hydrogen | Neon | Carbon> · Thinking: \`<low | medium | high | xhigh>\` — <1-line reason>`

Follow with a fenced `text` block (4–8 lines, no nested backticks): command (`#exec` / `#review`), plan path, `ONLY Batch X (Chat X of N)`, exact file scope, sequential gates, stop before next batch (do not emit `#patch` unless requested).
