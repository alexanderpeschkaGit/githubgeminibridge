---
name: patch
description: Generates a HUD-compatible atomic V2 GeminiPatchPayload JSON block after modifying files in AI Studio or chat so the changes can be committed to GitHub via the Shadow-DOM HUD.
---

# `#patch` / `#hud-patch` — Emit HUD-Compatible V2 Patch Block

Use this workflow whenever the user includes `#patch` (or `/patch`, `#hud-patch`) in their prompt, either standalone ("create a patch for our last changes") or appended to a coding request ("fix X and `#patch`").

## Execution Rules

1. **Apply File Changes First (if in AI Studio Build Workspace):**
   - If the user asked for a code change alongside `#patch`, perform the edits on the actual workspace files first (`replace_file_content` / `write_to_file`) and verify TypeScript compilation (`tsc --noEmit` or relevant test script).
   - Capture the exact **pre-edit** lines of every modified file so the `"search"` block in the V2 patch matches the GitHub `main` baseline 100% verbatim.

2. **Preflight Anchor Verification:**
   - **Extractive Anchoring:** You must use `grep` or `read_file` to pull the exact lines from disk for the `"search"` block.
   - **Mandatory Dry-Run:** Before emitting the final JSON block, run `gemini-local --skip-commit -p "apply patch..."` (or equivalent) to verify the patch applies cleanly against the disk state.
   - **Pure Chat Fallback:** If local execution tools are unavailable (e.g., in a pure web UI without a local bridge), explicitly state this limitation and rely solely on `grep`/`read_file` to guarantee exact anchor matching.

3. **Output a Single Atomic V2 `GeminiPatchPayload` JSON Code Block in Chat:**
   - Emit **exactly ONE** ````json` code block in your chat response so the Userscript Shadow-DOM HUD (`harvester.ts`) automatically harvests it into the patch queue (`⚡ Apply All`).
   - Top-level keys MUST be strictly `"commitMessage"` and `"patches"`.
   - Consolidate all edits per file so each file path appears **at most once** in `"patches"`:
     - **Modified file:**
       ```json
       {
         "path": "repo/relative/path.ts",
         "action": "modify",
         "blocks": [
           {
             "search": "2-4 lines of unique verbatim pre-change context...",
             "replace": "updated code..."
           }
         ]
       }
       ```
     - **Created file:**
       ```json
       {
         "path": "repo/relative/newFile.ts",
         "action": "create",
         "fullContent": "complete file content..."
       }
       ```
       - **Deleted file:**
       ```json
       {
         "path": "repo/relative/oldFile.ts",
         "action": "delete"
       }
       ```

4. **Strict Guardrails (`validateNoPlaceholders`):**
   - NEVER use placeholders (`// ... existing code ...`, `/* rest unchanged */`, `...`).
   - Do NOT include `gemini-bridge.user.js` in the JSON patch (it is over 130 KB and is automatically built and version-bumped by `.github/workflows/release-and-deploy.yml` or `#bump`).
