---
name: patch
description: Generates HUD-compatible atomic V2 GeminiPatchPayload JSON block(s) for githubgeminibridge so verified edits can be committed to GitHub via the Shadow-DOM HUD without leaking generated bundles or host scaffolding.
---

# `#patch` / `#hud-patch` — Emit HUD-Compatible V2 Patch Block(s)

Use this workflow whenever the user invokes `#patch` (or `/patch`, `#hud-patch`), either standalone ("emit patch for our last changes") or appended to a coding task ("fix X and `#patch`").

## Execution Rules

1. **Verify Edits First (if code changes were requested):**

   - Apply edits to workspace files first and run `npm run typecheck` and the relevant regression suite(s).
   - Never emit a patch for unverified or broken code.

2. **Verbatim Baseline Anchors (`search`):**

   - Every `"modify"` block's `"search"` string MUST include **2–4 lines of unique verbatim surrounding context** copied from the **target GitHub branch baseline** (via `git diff`, a Repo Mix snapshot, or disk read before editing).
   - On multi-batch continuations (`"Next batch"` or the HUD's `Next batch — targeting <repo>@<branch> (base headOid: <oid>)`), ALWAYS read and verify verbatim `"search"` anchors against the **live active target branch** (including files already modified in earlier batches), never falling back to an older `main` Repo Mix snapshot.
   - Never guess pre-edit `"search"` lines from already-modified files. If no baseline diff or Repo Mix snapshot is available for a small file, you may use `"action": "modify"` with complete `"fullContent"` (never with placeholders).

3. **Emit Exactly ONE V2 `GeminiPatchPayload` JSON Block Per Reply:**

   - Top-level keys MUST be strictly `"commitMessage"` and `"patches"` (never include worker request fields like `branch`, `repo`, or `expectedHeadOid`).
   - Consolidate edits per file so each repo-relative `path` appears **at most once** per block:
     - **Modified file:** `{ "path": "repo/relative/path.ts", "action": "modify", "blocks": [{ "search": "...", "replace": "..." }] }`
     - **Created file:** `{ "path": "repo/relative/new.ts", "action": "create", "fullContent": "..." }`
     - **Deleted file:** `{ "path": "repo/relative/old.ts", "action": "delete" }`

4. **Multi-Batch Splitting (Large Changes > ~10 Files):**

   - Split large waves into **2–3 clean batches** (e.g. Batch 1: core code; Batch 2: regression tests; Batch 3: docs + `worker-baseline.json`). Routine patches do **not** touch `shared/version.ts` (CI auto-bumps on merge, or choose `Minor`/`Major`/`No Bump` in the HUD Merge selector).
   - Output **one batch per reply** and stop until the user confirms `"Next batch"` (or clicks **`▶ Next Batch`** in the HUD after `COMMITTED`, which injects the live `<repo>@<targetBranch>` and updated `base headOid`).
   - Recommend setting a HUD **`Target Branch`** (e.g. `feat/<topic>` or `wave-2-3.2.0`) and doing **Squash & Merge** into `main` afterwards so CI runs once.

5. **Mandatory Exclusions & Guardrails (`githubgeminibridge`):**
   - **Zero placeholders (`validateNoPlaceholders`):** NEVER emit `// ... existing code ...`, `/* rest unchanged */`, or `# ... remaining code`.
   - **Never include generated bundles:** Exclude `gemini-bridge.user.js` and `packages/*/dist/*` (`.github/workflows/release-and-deploy.yml` rebuilds and commits them automatically).
   - **Never include gitignored logs or host-preview scaffolding:** Exclude `plans/STATE.md`, `plans/TEST_LOG.md`, `plans/EXECUTION_LOG.md`, `server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, `public/assets/aistudio/`, and AI-preview-only edits to root `package.json`.
