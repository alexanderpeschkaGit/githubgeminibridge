# AI Studio Praxis-Guide, Besonderheiten & Skill-Referenz (`aistudio/HOWTO.md`)

> **Human Reference (`githubgeminibridge-monorepo`):** Diese Datei ist für dich als Entwickler gedacht und wird über `aistudio/**` in `.repomixignore` / `.repomixignore.cf` automatisch aus Repo-Mix-Bundles ausgeschlossen.
> **Maschinen-Adapter:** Die kompakten Systemregeln und der Workflow-Router für den Assistenten liegen in [`aistudio/ADAPTER.md`](./ADAPTER.md); das Setup- und Portierungs-Overview liegt in [`aistudio/README.md`](./README.md).

---

## 1. AI Studio Besonderheiten (Warum sich AI Studio anders verhält)

1. **Kein `.git`-Verzeichnis im Container:**
   - Die AI-Studio-Sandbox besitzt keine `.git`-Historie (`git status`, `git diff` oder `gh` funktionieren hier nicht).
   - Nach Edits in AI Studio sieht ein neuer Chat nur noch die bereits geänderten Dateien auf der Platte.
   - **Regel:** Bevor du in einem neuen Chat `#patch`- / `#update`-Blöcke erzeugen lässt, klicke im Tampermonkey HUD zuerst **`📦 Load Repo Mix`** von `main`, damit die KI die exakten Pre-Edit-Zeilen von GitHub `main` als verbatim `"search"`-Anker kennt.

2. **Warum du NICHT den AI-Studio-Button „Export to GitHub“ nutzen solltest:**
   - AI Studio legt Preview-Scaffolding an (`server.mjs`, `scripts/dev-server-ui.mjs`, `scripts/hud-preview-entry.mjs`, `scripts/dev-server.test.mjs`, `public/assets/aistudio/` sowie `"dev"`/`"start": "node server.mjs"` im Root-`package.json`), das **niemals** auf `main` landen darf (`.bridge.json` `forbiddenMergePaths` schützt aktiv davor).
   - AI-Studio-Snapshots ignorieren oder überschreiben `.gitignore`-Pfade (`packages/*/dist/*`, `plans/STATE.md`, `plans/TEST_LOG.md`), was zu veralteten `dist/`-Bundles oder fehlenden Artefakten führt.
   - **Immer sauber ausliefern:** Kleine bis mittlere Änderungen über den **Bridge HUD** (`#patch` / `#update`), große Änderungen per **Clean-ZIP + PR** (`#sync-github`).

3. **Welche HUD-Version im Browser läuft:**
   - Nutze für Patches immer deinen **installierten Tampermonkey HUD**.
   - Kopiere `gemini-bridge.user.js` niemals manuell aus AI Studio nach Tampermonkey — nach dem PR-Merge auf `main` baut GitHub Actions alle 3 offiziellen Bundles neu, veröffentlicht `gemini-bridge.user.js` als Release-Asset (`releases/latest/download/gemini-bridge.user.js`), deployt `gemini-git-bridge`, und im HUD aktualisierst du sauber über **`⟳` / `⬆ Update`**.

---

## 2. Standard-Flow: AI Studio → GitHub Update

1. Änderungen in AI Studio sequentiell umsetzen und verifizieren:
   - `npm run lint` (`typecheck` über alle 3 Pakete)
   - `npm run test:smoke` (14 Probes inkl. Probe 10 `< 500` Zeilen)
   - `npm test` (35 Regressions-Suiten)
2. Im Tampermonkey HUD **Branch = `main`** und **Target Branch = `<feature-oder-release-branch>`** setzen und in einem frischen No-Git-Chat **`📦 Load Repo Mix`** von `main` laden.
3. **`#patch`** (reiner Code-Patch) oder **`#update`** / **`#bump`** / **`#release`** (Release-Flow) auslösen.
4. Für jeden erzeugten V2-JSON-Batch: **`🔍 Check All`** → **`⚡ Apply All`** → **`▶ Next Batch`** (oder `"Next batch"`), bis alle Batches durch sind.
5. Im HUD den gewünschten Bump wählen (`Auto` | `Minor` | `Major` | `Patch` | `No Bump`) und **`🔀`** klicken (inline Shadow-DOM Merge Confirm) — oder den **`🔗 PR:`**-Link auf GitHub öffnen und **Squash and merge** auf `main` ausführen.
6. Im HUD den **Self-Deploy Monitor** beobachten (oder GitHub **Actions → Release Userscript & Deploy Edge Worker**) → prüfen, ob `https://gemini-git-bridge.sikanda.workers.dev/health` zu `shared/version.ts` passt → im HUD **`⟳` / `⬆ Update`** klicken und Seite neu laden.

---

## 3. Welcher Workflow wann? (`#patch` vs. `#sync-check` vs. `#sync-github`)

| Situation | Trigger | Ablauf |
| :--- | :--- | :--- |
| **Kleine bis mittlere Änderungen** (Bugfixes, einzelne Features, `<= ~10` Dateien) | **`#patch`** / **`#update`** | Änderungen direkt über den **Bridge HUD** als V2-Patch-Batches auf einen Target Branch anwenden und mergen — kein lokales Git nötig. |
| **Stand-Abgleich mit GitHub `main`** (nach PR-Merge, vor größeren Arbeiten oder bei Drift-Verdacht) | **`#sync-check`** / **`#parity-check`** | Strikter **Read-Only-Check**: RepoMix von `main` im HUD laden (Schnell-Check mit `Only last N commits` + Kern-Dateien oder Voll-Abgleich), hochladen und 5-Kategorien-Diff prüfen; danach `public/assets/aistudio/` löschen. |
| **Große Änderungen / Refactors / viele neue Dateien** (zu groß für HUD-Batches oder nach großen Umbauten) | **`#sync-github`** / **`#gh-sync`** / **`#sync-main`** | Sequentielle Gates (`lint` → `build` → `test:smoke` → `test`) → auditiertes Clean-ZIP (`zip-clean/SKILL.md`) → lokal auf `feat/aistudio-sync` entpacken → PR → **Squash & Merge** auf `main`. |

---

## 4. AI-Studio-relevante Skills (Overlay + `.agents/`-Fallbacks)

Das Overlay nutzt **Single-Hop Progressive Disclosure**: `aistudio/ADAPTER.md` überschreibt die Windows-/Multi-Agent-Teile von `agents.md` und routet gezielt auf genau **einen** passenden Skill.

### A. Dedizierte AI-Studio-Skills (`aistudio/skills/*/SKILL.md`)

| Skill-Datei | Trigger-Tags | Wann nutzen & Was er in AI Studio regelt |
| :--- | :--- | :--- |
| [`skills/plan/SKILL.md`](./skills/plan/SKILL.md) | `#plan` | **Mode-C Multi-Chat-Planung:** Standardmäßig 1 Chat (`<= 10–12` Prod-Dateien), max. 2–3 Implementierungs-Chats, `node scripts/plan-registry.mjs` mit `baseSha="no-git"`, Gemini-4-Modellmatrix (`Hydrogen` / `Neon` / `Carbon` inkl. Thinking-Tiefe) und Copy-Paste-Launcher-Blöcke. |
| [`skills/exec/SKILL.md`](./skills/exec/SKILL.md) | `#exec`, `#exec-wave`, `#delegate`, `#solve`, `#refactor`, `#deep-refactor` | **Sequentielle Inline-Ausführung:** Erzwingt Mode C ohne Subagents (`~4–6` Dateien pro Pass), Bottom-Up-Reihenfolge bei Refactors (`shared/` → `edge-worker` → `userscript-hud` → `local-cli`), `< 500` Zeilen Hard Cap (`300–499` Warnung), kein manuelles Editieren von `gemini-bridge.user.js` und No-Git Scope-Audit. |
| [`skills/review-handoff/SKILL.md`](./skills/review-handoff/SKILL.md) | `#review`, `#handoff` | **Read-Only Audit & Chat-Übergabe:** `#review` prüft schreibgeschützt mit `file:line`-Belegen (Edge-Worker-Security/CORS/128 MB RAM, Shadow-DOM/Trusted-Types/GM-Secrets, Patcher/Linter-OIDs, `shared/version.ts`-SSOT, `< 500L` Probe 10). `#handoff` schreibt eine kompakte `< 50`-Zeilen-Übergabe nach `.tmp/aistudio_handoff.md`. |
| [`skills/patch-export/SKILL.md`](./skills/patch-export/SKILL.md) | `#patch`, `#hud-patch`, `#update`, `#bump`, `#release` | **HUD-V2-Patch & Release-Export:** Dünnes Delta über `.agents/skills/patch/SKILL.md` & `.agents/skills/bump/SKILL.md`. On-Demand-Only, No-Git Baseline Guard (`📦 Load Repo Mix`-Hinweis), Path A (HUD/CI Auto-Bump ohne `shared/version.ts`) vs. Path B (`scripts/bump-version.mjs`), sowie Pflicht-Verifikation (`lint` → `test:smoke` → `test`) vor Ausgabe. |
| [`skills/github-sync/SKILL.md`](./skills/github-sync/SKILL.md) | `#sync-check`, `#parity-check`, `#sync-github`, `#gh-sync`, `#sync-main` | **2-Modi GitHub-Sync:** Modus 1 vergleicht per Read-Only Node-Skript einen hochgeladenen `main`-RepoMix in 5 Kategorien mit dem Workspace. Modus 2 orchestriert große Updates per 4 Qualitäts-Gates → Clean-ZIP + Python-Audit → PowerShell/Bash-Anleitung für Feature-Branch + PR. |
| [`skills/zip-clean/SKILL.md`](./skills/zip-clean/SKILL.md) | `#zip-clean`, `#zip`, `#export-zip` | **Sauberes Sync-Archiv (Linux):** Ersetzt das Windows-`.ps1`-Skript durch `python3` (`zipfile`) und schließt zuverlässig `server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, Root-`package.json`, `shared/version.ts`, `public/assets/aistudio/`, `.aistudio/`, Secrets und `dist/` aus. |
| [`skills/repomix/SKILL.md`](./skills/repomix/SKILL.md) | `#repomix`, `#bundle`, `#repomix-split` | **Linux-Repomix-CLI:** Erzeugt Split-Bundles (`--split-output 120kb`) oder reine Docs-Bundles und prüft per Node-Einzeiler strikt das `<= 130.000` Zeichen-Limit sowie den Ausschluss von `aistudio/**` und `public/assets/aistudio/**`. |

### B. Sinnvolle `.agents/`-Fallback-Skills in AI Studio (über `ADAPTER.md` abgedeckt)

Nicht jeder Workflow braucht ein AI-Studio-Override. Folgende Skills aus `.agents/WORKFLOWS.md` funktionieren mit den Baseline-Deltas aus `aistudio/ADAPTER.md` direkt auch in AI Studio:

- **`#ask`** (`.agents/skills/ask/SKILL.md`) — Reine Analyse, Architekturfragen und Erklärungen ohne Code-Änderungen.
- **`#grillme`** (`.agents/skills/grillme/SKILL.md`) — Kritisches Hinterfragen eines Konzepts oder Plans vor der Umsetzung (Edge Cases, Annahmen, Risiken).
- **`#flash` / `#dflash`** (`.agents/skills/flash/SKILL.md`) — Kompakte, token-sparsame Einzeländerungen ohne großen Planungs-Overhead.
- **`#fetch-skill`** (`.agents/skills/fetch-skill/SKILL.md`) — Externe/aktuelle Library- oder API-Dokumentation gezielt einlesen, bevor Code angepasst wird.
- **`#merge`** (Fallback-Hinweis in `ADAPTER.md`) — Lokal über `.agents/skills/merge-release/SKILL.md`; in der No-Git-AI-Studio-Sandbox stattdessen immer über den **`🔀`-Button im Bridge HUD** mergen.

### C. Im AI-Studio-Container nicht anwendbare Multi-Agent-/Local-Patterns
- `invoke_subagent`, `run_workflow`, `send_message`, `/swarm`, `/boost`, `plans/EXECUTION_LOG.md`, PowerShell-Skripte (`.ps1`/`.bat`) sowie direkte Live-Deploys (`wrangler deploy`, `git push`) sind in AI Studio durch `aistudio/ADAPTER.md` (Mode C + No-Git Guard + Hard Stops) bewusst blockiert.

---

## 5. Backup: Universal AI Studio Custom Instructions (einmalig einfügen)

Diesen kompakten Block unter **AI Studio → Custom Instructions** hinterlegen (identisch zu [`aistudio/README.md`](./README.md) — gilt für alle Repositories mit `aistudio/ADAPTER.md` ohne Token-Bloat):

```markdown
If the workspace contains `aistudio/ADAPTER.md`, read it first as the AI Studio override and workflow router over `agents.md` / `AGENTS.md` / `.agents/WORKFLOWS.md`, and load only the single matching skill from its table on demand. If absent, follow the repo's root instructions normally.
```
