# AI Studio Guided Ship & Publish (`#ship`, `#publish`)

Single-load guided delivery wizard for No-Git AI Studio sandboxes. Enforces pre-emit triage and a mandatory Start Orientation Block before emitting any HUD V2 patch JSON or recommending a Clean-ZIP export. Strictly respect `aistudio/ADAPTER.md` (**Load ONLY 1 Matching Skill**) — never load `github-sync` or `zip-clean` alongside this file, and never register `aistudio/` in `.agents/`.

---

## Phase 0 — Read-Only Triage (Before Any Patch JSON or ZIP)

1. **No-Git & Baseline Check:**
   - Run `test -d .git` (skip `git`/`gh` if absent).
   - Inspect `shared/version.ts` (`BRIDGE_VERSION`) and `.bridge.json` (`defaultBranch`, `forbiddenMergePaths`).
   - Check `public/assets/aistudio/` for an uploaded `main` RepoMix snapshot (and verify whether a `main` baseline is already in context).
2. **Layer Classification:** Classify all planned/modified workspace files:
   - **Overlay-only (`aistudio/**`):** Excluded from GitHub RepoMix via `.repomixignore` / `.repomixignore.cf` and never registered in `.agents/`. Does **not** affect Worker, Userscript HUD, or CLI (`No Bump` / `[no-bump]`; no CI bundle rebuild or Tampermonkey update required).
   - **GitHub / Edge-Worker / Userscript-HUD (`shared/`, `packages/edge-worker`, `packages/userscript-hud`, `packages/local-cli`, `scripts/`, `.github/`):** Requires sequential verification gates, merge bump selection, CI release build, Edge Worker deploy, and Tampermonkey HUD update.

---

## Phase 1 — Mandatory Start Orientation Block (Output FIRST)

**HARD RULE:** Output this 4-part Start Orientation Block **first**, BEFORE emitting any `GeminiPatchPayload` JSON block or ZIP instructions:

1. **Betroffene Ebenen:** Explicitly state whether only `aistudio/` overlay files or GitHub/Edge-Worker/Userscript-HUD code is affected (and whether a CI release build, Worker deploy, and Tampermonkey update are needed).
2. **Dateimengen-Einschätzung & Workflow-Empfehlung:** Estimate modified/created/deleted file count and recommend the matching path:
   - **Unklarer Stand / Drift-Verdacht** → zuerst **`#sync-check`** (Read-Only Parity Check).
   - **Klein bis mittel (`<= ~10` Dateien)** → **HUD-V2-Batches** (`#ship` / `#update` HUD flow).
   - **Groß (`> ~10–12` Dateien, viele neue/gelöschte Dateien oder großer Refactor)** → **Clean-ZIP + PR** (**`#sync-github`**).
3. **Konkrete HUD-Checkliste vor Batch 1** *(for HUD batches)*:
   - **`Branch = main`** im Tampermonkey HUD setzen.
   - **`Target Branch`** setzen (z. B. `feat/<topic>`).
   - **`📦 Load Repo Mix`** von `main` laden, damit exakte verbatim 2–4L `"search"`-Anker vorliegen.
4. **Post-Merge-Hinweis:**
   - Merge-Bump wählen (**`Auto`** | **`Minor`** | **`Major`** | **`Patch`** | **`No Bump`**) & **`🔀`** klicken (oder PR **Squash & Merge** auf `main`).
   - HUD **Self-Deploy Monitor** / `.github/workflows/release-and-deploy.yml` und Worker `/health` prüfen, danach im HUD **`⟳` / `⬆ Update`** klicken, Seite neu laden und `Target Branch` zurücksetzen.

---

## Phase 2 — Guardrails & Seamless Handoff

### Mandatory Exclusions (Never Ship or Merge)
- **Overlay Isolation:** Never register or edit files inside `.agents/` for AI Studio overlay docs (`aistudio/**` stays isolated via `.repomixignore` / `.repomixignore.cf`).
- **`.bridge.json` `forbiddenMergePaths`:** `server.mjs`, `**/server.mjs`, `/package.json`, `dist/**`, `**/dist/**`, `/gemini-bridge.user.js`, `/public/assets/aistudio/**`, `/scripts/dev-server*`, `/scripts/hud-preview-entry.mjs`.
- **Additional Hard Exclusions:** `*.user.js`, `*.user.js.map`, `plans/STATE.md`, `plans/TEST_LOG.md`, `plans/EXECUTION_LOG.md`, `.env`, `.env.*` (keep `.env.example`), `.dev.vars`, `.dev.vars.*`, `output.md`, `*.zip`, and `shared/version.ts` under Path A (CI auto-bump / HUD Merge selector).
- **Never** recommend AI Studio's "Export to GitHub" / Force Push or hand-edit `gemini-bridge.user.js`.

### Branching Handoff (Respect Single-Skill Rule)
- **Case A — `#sync-check` or `#sync-github` (Clean-ZIP) recommended:** **STOP** immediately after outputting the Start Orientation Block (never duplicate `github-sync` or `zip-clean` scripts here) and tell the user the exact trigger (`#sync-check` or `#sync-github`) to invoke in the next turn.
- **Case B — HUD-V2-Batches without `main` RepoMix baseline:** If no `main` RepoMix snapshot is in context or `public/assets/aistudio/`, **STOP** after the Orientation Block + HUD checklist and wait for `📦 Load Repo Mix` (exception: purely new `"create"` files or explicit small-file `"modify"` with complete `"fullContent"` and zero placeholders).
- **Case C — HUD-V2-Batches ready to emit:**
  1. Run sequential verification unless purely `aistudio/**` overlay docs changed: `npm run lint` → `npm run test:smoke` → `npm test` (no `&&` or `;`).
  2. Execute inline following `.agents/skills/patch/SKILL.md` + `.agents/skills/bump/SKILL.md` (Path A default excluding `shared/version.ts`; Path B `node scripts/bump-version.mjs <kind|x.y.z>` only when explicitly pinning a version).
  3. Emit **strictly 1 V2 `GeminiPatchPayload` JSON block per reply** (`"commitMessage"` + `"patches"`, verbatim 2–4L baseline `"search"` anchors, zero placeholders) and stop until `"Next batch"` / **`▶ Next Batch`**.
