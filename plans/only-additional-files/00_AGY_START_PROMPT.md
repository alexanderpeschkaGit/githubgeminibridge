# Start Prompts — Only Additional Files (`plans/only-additional-files/`)

Use one **fresh Antigravity chat per stage** with the recommended setting below. Each prompt is self-contained for cold-start hydration, strict single-batch execution, sequential Windows PowerShell 5.1+ verification gates, compact `HANDOFF_STATE.md` persistence, and mandatory hard pause.

## Schedule Overview

| Stage           | Recommended Antigravity Setting              | Chat Boundary | Target Files                                                                                                                                                               |
| :-------------- | :------------------------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 01**    | `Orchestrator (Neon)` · **Thinking: High**   | Fresh Chat 1  | `shared/types.ts`, `mixRequestOptions.ts` _(new)_, `mixer.ts`, `mixerTarScan.ts`, `test-only-include-files.mjs` _(new)_                                                    |
| **Batch 02**    | `Orchestrator (Neon)` · **Thinking: Medium** | Fresh Chat 2  | `userscript-hud/src/types.ts`, `storage.ts`, `workerClient.ts`, `batchFormula.ts`, `test-only-include-files.mjs`                                                           |
| **Batch 03**    | `Orchestrator (Neon)` · **Thinking: Medium** | Fresh Chat 3  | `hudStylesAndDom.ts`, `hudDomSections.ts`, `hudDomTree.ts`, `hudConfigBindings.ts`, `hudMixAction.ts`, `test-only-include-files.mjs`, `run-regressions.mjs`, built bundles |
| **Final Audit** | `Gemini 4 Carbon` · **Thinking: High**       | Fresh Chat 4  | Read-only diff audit against baseline `46855cbf`                                                                                                                           |

---

## Fresh Chat 1 — Execute Batch 01 (`Orchestrator (Neon)` · Thinking: High)

```text
#exec-batch Execute ONLY Batch 01 of plans/only-additional-files/.

Cold-Start Context Hydration (read in order before any edit):
1. agents.md and .agents/rules/edge-worker-architecture.md
2. plans/only-additional-files/01_ROADMAP.md
3. plans/only-additional-files/HANDOFF_STATE.md
4. Run sequentially (PowerShell 5.1+, no && or ;):
   - git status --short
   - git log -n 3 --stat
5. plans/only-additional-files/Batch_01_SharedContractAndEdgeWorker.md and verify exact target line numbers.

Execution Rules:
- Implement ONLY Batch 01 (Tasks 1.1–1.5). Do NOT start Batch 02.
- Shrink packages/edge-worker/src/modules/mixer.ts cleanly below 440 lines (hard limit < 500) by extracting mixRequestOptions.ts (request options + tarball error diagnostics).
- Keep zero Node.js imports in packages/edge-worker/src/*. Do NOT bump package versions or run git push.
- Run all 4 Batch 01 verification gates sequentially (one by one) until all exit 0. If any gate fails twice consecutively, stop and recommend escalating to Carbon.
- On exit: check off ONLY Batch 01 in plans/only-additional-files/01_ROADMAP.md, rewrite plans/only-additional-files/HANDOFF_STATE.md (< 50 lines) with final line counts + exported helper signatures + watchpoints, and STOP.
```

---

## Fresh Chat 2 — Execute Batch 02 (`Orchestrator (Neon)` · Thinking: Medium)

```text
#exec-batch Execute ONLY Batch 02 of plans/only-additional-files/.

Cold-Start Context Hydration (read in order before any edit):
1. agents.md and .agents/rules/userscript-shadow-hud.md
2. plans/only-additional-files/01_ROADMAP.md
3. plans/only-additional-files/HANDOFF_STATE.md
4. Run sequentially (PowerShell 5.1+, no && or ;):
   - git status --short
   - git log -n 3 --stat
5. plans/only-additional-files/Batch_02_HudStateStorageAndWireClient.md and verify exact target line numbers.

Execution Rules:
- Implement ONLY Batch 02 (Tasks 2.1–2.5). Do NOT start Batch 03.
- Preserve PAT storage guardrail rejection order in storage.ts and keep all modified .ts files strictly < 500 lines. Do NOT bump package versions or run git push.
- Run all 3 Batch 02 verification gates sequentially (one by one) until all exit 0.
- On exit: check off ONLY Batch 02 in plans/only-additional-files/01_ROADMAP.md, rewrite plans/only-additional-files/HANDOFF_STATE.md (< 50 lines) with final line counts + exported helper signatures + watchpoints, and STOP.
```

---

## Fresh Chat 3 — Execute Batch 03 (`Orchestrator (Neon)` · Thinking: Medium)

```text
#exec-batch Execute ONLY Batch 03 of plans/only-additional-files/.

Cold-Start Context Hydration (read in order before any edit):
1. agents.md and .agents/rules/userscript-shadow-hud.md
2. plans/only-additional-files/01_ROADMAP.md
3. plans/only-additional-files/HANDOFF_STATE.md
4. Run sequentially (PowerShell 5.1+, no && or ;):
   - git status --short
   - git log -n 3 --stat
5. plans/only-additional-files/Batch_03_HudUiControlsAndRegressions.md and verify exact target line numbers.

Execution Rules:
- Implement ONLY Batch 03 (Tasks 3.1–3.5).
- Zero raw innerHTML (use createHudElement / textContent only); keep every active .ts file strictly < 500 lines.
- Preserve exact strings tested by test-mix-extra-files.mjs and guard optional dom.onlyIncludeFilesCheck so test-only-last-commits-diff.mjs's partial stubDom stays green.
- Rebuild userscript, worker, and CLI bundles WITHOUT bumping version (keep 1.0.4); never run git push or wrangler deploy.
- Run all 7 Batch 03 verification gates sequentially (one by one) until all exit 0 (30/30 regression suites PASS).
- On exit: check off ONLY Batch 03 in plans/only-additional-files/01_ROADMAP.md, rewrite plans/only-additional-files/HANDOFF_STATE.md (< 50 lines) with final line counts + next step (Final Audit in Carbon High), and STOP.
```

---

## Fresh Chat 4 — Final Read-Only Audit (`Gemini 4 Carbon` · Thinking: High)

Paste the prompt from `plans/only-additional-files/02_FINAL_REVIEW_PROMPT.md` into a fresh **Gemini 4 Carbon (High)** chat.
