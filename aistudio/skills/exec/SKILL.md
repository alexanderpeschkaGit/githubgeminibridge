# AI Studio Execution (`#exec`, `#exec-wave`, `#delegate`, `#solve`, `#refactor`, `#deep-refactor`)

Run inline sequentially under Mode C (`#flash` discipline):

1. **Scoped Reads:** Active batch files + matching `.agents/rules/*.md` only (+ `agents.md` lines `52–70` for Mix/Patcher/Linter/HUD/Webhook/version/ceiling contracts).
2. **Internal Passes:** Batch edits sequentially (`~4–6` files/pass) inside one chat—avoid extra chats for small batches. For `#refactor` / `#deep-refactor`, work bottom-up (`shared/` → `packages/edge-worker` → `packages/userscript-hud` → `packages/local-cli`) and sync `.agents/rules/*.md`.
3. **Surgical Edits:** Use verbatim 1–3 line Anchor Snippets (no whole-file rewrites); enforce `< 500` lines hard cap (`300–499` warn; split at `>= 500`). Never hand-edit `gemini-bridge.user.js` (rebuild via `npm run build:hud`).
4. **Verify:** Run smallest matching sequential gates from `ADAPTER.md` (+ No-Git Tool-Tracked Scope Audit when `.git` is absent; update `plans/TEST_LOG.md` only if present). Validate HUD changes via `npm test` / `scripts/hud-preview-entry.mjs` and note live Tampermonkey/Gemini DOM limits honestly.
5. **Handoff Trigger:** Pause and load `aistudio/skills/review-handoff/SKILL.md` only on real bloat (`>= 3` waves, `> 10` cross-layer files, heavy debug loops) or before a `Score >= 8` `#review`.
