# Plan 17: Local Skills & Workflows Monorepo Harmonization (Restored Scripts Baseline)

## Execution Metadata

- **Recommended Execution Model:** `FLASH` (Tier 2, Score 4/10)
- **Task Complexity Score:** `4/10` (Contract and markdown synchronization, zero breaking runtime logic)
- **Execution Protocol:** Single-Action Protocol from `.agents/skills/flash/SKILL.md` (sequential shell commands, no `&&` or `;` chaining)
- **Baseline Status:** `scripts/` ist vollständig wiederhergestellt. `node scripts/patches_and_tests/worker-smoke.mjs` läuft mit **14/14 PASS**. `scripts/plan-registry.mjs` ist aktiv.
- **Target Chat:** Kann direkt in einem neuen Chat ausgeführt werden via:
  ```markdown
  #exec plans/17_LOCAL_SKILLS_AND_WORKFLOWS_HARMONIZATION_PLAN.md
  ```

---

## 1. Context & Objective

### 1.1 Ausgangslage & Bestätigung

Das `scripts/`-Verzeichnis wurde wiederhergestellt und verifiziert:

- `scripts/patches_and_tests/worker-smoke.mjs` besteht alle 14 Probes fehlerfrei (`PASS`).
- `scripts/plan-registry.mjs` ist betriebsbereit für Plan-Generierung, Locking und Statusverwaltung.

Die verbliebenen Schwächen aus dem Review-Bericht betreffen nun ausschließlich **inhaltliche Drift, veraltete Framework-Relikte, ungenaue CLI-Flags und fehlende Sicherheitsprüfungen**:

1. **SSOT-Drift bei der 3-Tier-Modellmatrix:** 5 Skills (`plan`, `exec`, `exec-wave`, `delegate`, `solve`) verweisen für die 3-Tier-Routing-Tabelle auf `multi-ide-setup.md`, obwohl die Tabelle in `.agents/rules/orchestrator-protocol.md` verankert ist.
2. **React / JSX Altlasten:** `deep-refactor` und `refactor` fordern `useEffect`, `useMemo`, `JSX sub-trees`, `store/` und `hooks/`, obwohl dieses Monorepo aus reinem Vanilla-TypeScript, Web Workers und DOM-Injektion besteht.
3. **CLI-Flag-Inkonsistenzen in `repomix`:** Aufruf von `npx repomix --non-interactive` (Flag existiert im Repomix-CLI nicht) und fehlende Warnung vor `--compress --remove-comments` (zerstört Zeilenanker für Patches).
4. **Versionsauflösung in `zip-clean`:** `zip-clean.ps1` liest nur die (im Monorepo nicht vorhandene) Root-`package.json`, wodurch Archivnamen keinen Versionspräfix erhalten.
5. **Kontext-Bloat in `flash/SKILL.md`:** Das DeepSeek/Kilo-Profil nimmt über die Hälfte der Datei ein und soll nach `flash/references/dflash.md` modular ausgelagert werden.
6. **Fehlender Injection-Schutz in `fetch-skill`:** Importierte Drittanbieter-Skills werden ungefiltert übernommen, ohne Schutz gegen Shell-Download-Pipes (`curl | sh`, `iwr | iex`), Token-Leaks oder Überschreiben von `AGENTS.md`.
7. **Fehlende Referenzprüfung in `review`:** Der Review-Skill prüft veraltete Touch/Mobile-Checklisten statt der Referenzintegrität von Skript- und Modulpfaden.
8. **Veraltete Beispielpfade in `exec-wave`:** Verweist auf nicht existente `00_MASTER_ROADMAP.md` und `plans/Batch_*.md` statt `plans/NN_*.md`.
9. **`ask/SKILL.md` Nuance:** Widerspruch bzgl. Fenced Codeblocks vs. kurze Snippets harmonisieren.

### 1.2 Ziel

Gezielte Bereinigung aller 14 Skills und `AGENTS.md` bei Beibehaltung der wiederhergestellten Verifikations-Gates (`worker-smoke.mjs` + Paket-`typecheck`).

---

## 2. Verbindliche Verifikations-Gates (Bestätigte Monorepo-Matrix)

| Funktion                           | Ausführender Befehl                                  | Zweck                                                                           |
| :--------------------------------- | :--------------------------------------------------- | :------------------------------------------------------------------------------ |
| **Monorepo Smoke Suite**           | `node scripts/patches_and_tests/worker-smoke.mjs`    | 14 Probes (Monorepo-Integrität, Tarball, Patcher, Linter, HUD, Limits, Webhook) |
| **Typ-Prüfung Edge-Worker**        | `npm run --prefix packages/edge-worker typecheck`    | Cloudflare Worker TS-Typen (`workers-types`)                                    |
| **Typ-Prüfung Userscript-HUD**     | `npm run --prefix packages/userscript-hud typecheck` | Tampermonkey HUD DOM-Typen                                                      |
| **Typ-Prüfung Local-CLI**          | `npm run --prefix packages/local-cli typecheck`      | Node.js CLI Runner Typen                                                        |
| **Userscript-Build & Bundle-Sync** | `npm run --prefix packages/userscript-hud build`     | Erzeugt `gemini-bridge.user.js` und gleicht `@version` ab                       |
| **Plan-Lifecycle**                 | `node scripts/plan-registry.mjs <command>`           | Plan-ID-Generierung, Locking und Status in `.tmp/plans/`                        |

---

## 3. Ausführungs-Wellen

```mermaid
flowchart TD
    W1["Welle 1: SSOT & Routing-Harmonisierung (plan, exec, exec-wave, delegate, solve)"] --> W2["Welle 2: Domänen-Bereinigung No-React (deep-refactor, refactor, review)"]
    W2 --> W3["Welle 3: Tool-Härtung & Modularisierung (repomix, zip-clean, flash, fetch-skill, ask)"]
    W3 --> W4["Welle 4: Root-Regeln & AGENTS.md Synchronisation"]
    W4 --> V["Verifikation & Git Checkpoint"]
```

---

### Welle 1: SSOT & Routing-Harmonisierung

- **Schritt 1.1: Lockstep-Verweise in den Workflow-Skills**

  - **Dateien:** [`.agents/skills/plan/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/plan/SKILL.md), [`.agents/skills/exec/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/exec/SKILL.md), [`.agents/skills/exec-wave/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/exec-wave/SKILL.md), [`.agents/skills/delegate/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/delegate/SKILL.md), [`.agents/skills/solve/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/solve/SKILL.md).
  - **Änderung:** Den Lockstep-Hinweis präzisieren: Die autoritative 3-Tier-Routing-Tabelle liegt in [`.agents/rules/orchestrator-protocol.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/rules/orchestrator-protocol.md#L40); [`.agents/rules/multi-ide-setup.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/rules/multi-ide-setup.md) definiert die Multi-IDE-Modi A–E.

- **Schritt 1.2: Veraltete Roadmap-Pfade in [`exec-wave/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/exec-wave/SKILL.md)**
  - Ersetze Referenzen auf `00_MASTER_ROADMAP.md` und `plans/Batch_*.md` durch die real existierenden Pfade `plans/NN_*.md` und `plans/STATE.md`.

---

### Welle 2: Domänen-Bereinigung (No-React Monorepo)

- **Schritt 2.1: [`deep-refactor/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/deep-refactor/SKILL.md)**

  - Zeile 38: Entferne `Keep useEffect, useMemo, and useCallback dependency arrays semantically identical.` Ersetze durch Erhalt von Event-Listenern, Web Worker Messages, async Promise-Kaskaden und State-Mutationen.
  - Zeile 48: Entferne `Extract isolated JSX sub-trees into leaf components...`. Ersetze durch modulare DOM-Builder, HTML-Template-Funktionen, Services und Hilfsfunktionen (`utils/`).

- **Schritt 2.2: [`refactor/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/refactor/SKILL.md)**

  - Zeile 18–19: Ersetze `store/`, `hooks/` und React-Schichten durch die tatsächliche Monorepo-Struktur:
    1. Schnittstellen & Verträge (`shared/types.ts`, `shared/hybridTypes.ts`)
    2. Edge-Worker Module (`packages/edge-worker/src/modules/`, `src/utils/`)
    3. Userscript HUD Services & DOM-Injektoren (`packages/userscript-hud/src/services/`, `src/dom/`, `src/ui/`)
    4. Local CLI Runner (`packages/local-cli/src/`)
  - Zeile 25: `#grillme`-Interview bei Architekturanpassungen straffen (konkreten Doku-Diff zur Bestätigung vorschlagen statt langatmiges Interview).

- **Schritt 2.3: [`review/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/review/SKILL.md)**
  - Zeile 14: Mobile/Touch/Responsive-Checkliste (Touch/Mouse/Dynamic Viewport) ersetzen durch userscript- und worker-spezifische Prüfpunkte: Shadow-DOM Kapselung (`#gemini-edge-hud-root`), Trusted-Types-Konformität, CSP-Bypass via `GM_xmlhttpRequest`, Z-Index-Stabilität und MutationObserver-Hygiene.
  - Neuer Prüfschritt: **Referenz- & Pfad-Integritätsprüfung** (Verifizieren, dass alle in Skills, Doku und Plänen referenzierten Skripte und Pfade physisch auf der Festplatte existieren).

---

### Welle 3: Tool-Härtung & Modularisierung

- **Schritt 3.1: [`repomix/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/repomix/SKILL.md)**

  - Zeile 33: Ungültiges Flag `--non-interactive` entfernen (durch Standardbefehl `npx --yes repomix` ersetzen).
  - Option C (Zeile 75): Warnung ergänzen, dass `--compress --remove-comments` Leerzeilen und Kommentare entfernt, wodurch der Output als Basis für zielgenaue V1/V2-Patches unbrauchbar wird (verfälscht Zeilenanker).

- **Schritt 3.2: [`zip-clean/scripts/zip-clean.ps1`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/zip-clean/scripts/zip-clean.ps1) & [`SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/zip-clean/SKILL.md)**

  - In `zip-clean.ps1` (Zeilen 90–103): Monorepo-Fallback ergänzen: Falls im Root keine `package.json` existiert, Version aus `packages/userscript-hud/package.json` oder `git describe --tags --always 2>$null` ermitteln.

- **Schritt 3.3: [`flash/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/flash/SKILL.md) & Modularisierung**

  - Erstelle `.agents/skills/flash/references/dflash.md` und lagere die Kilo/DeepSeek-Details (Zeilen 21–46) dorthin aus.
  - In `flash/SKILL.md` nur einen schlanken Verweis auf `references/dflash.md` und `.agents/rules/kilo-code.md` belassen.

- **Schritt 3.4: [`fetch-skill/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/fetch-skill/SKILL.md)**

  - Phase 4 um Sicherheitsfilter erweitern: Verwerfen von gefährlichen Shell-Download-Pipes (`curl | sh`, `iwr | iex`, `wget | bash`), Blockieren von Token-Abgriffen und Verhindern von `AGENTS.md`-Overrides.

- **Schritt 3.5: [`ask/SKILL.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/.agents/skills/ask/SKILL.md)**
  - Zeile 16 harmonisieren: Fenced Codeblocks für kurze, illustrative Snippets (1–10 Zeilen) ausdrücklich erlauben, Datei-Dumps untersagen.

---

### Welle 4: Root-Regeln & AGENTS.md Synchronisation

- **Schritt 4.1: Root [`AGENTS.md`](file:///y:/projekte2026/website/gitTrans/githubgeminibridge/AGENTS.md)**
  - Bestätigung der autoritativen Rolle von `worker-smoke.mjs` (Probe 10) in Abschnitt 3.2 und der Quiet Zone in Abschnitt 3.4.
  - Sicherstellen, dass alle internen Verweise mit der bereinigten Skill-Struktur synchron sind.

---

## 4. Verifikation & Git Checkpoint

```powershell
# 1. Monorepo Smoke Suite (muss 14/14 PASS liefern)
node scripts/patches_and_tests/worker-smoke.mjs

# 2. Typechecks aller 3 Pakete
npm run --prefix packages/edge-worker typecheck
npm run --prefix packages/userscript-hud typecheck
npm run --prefix packages/local-cli typecheck

# 3. Userscript Build & Bundle-Prüfung
npm run --prefix packages/userscript-hud build

# 4. Plan-Registry Funktionstest
node scripts/plan-registry.mjs list

# 5. Dateigrößen-Audit aller berührten Skills (< 500 Zeilen, Erwartet: 0 Treffer)
Get-ChildItem .agents/skills -Recurse -Filter *.md | Where-Object { (Get-Content $_.FullName).Count -ge 500 }

# 6. Git Checkpoint Commit
git add .agents/skills/ AGENTS.md plans/17_LOCAL_SKILLS_AND_WORKFLOWS_HARMONIZATION_PLAN.md plans/STATE.md
git commit -m "chore(skills): harmonize local skills, routing contracts, and repomix/zip tooling"
```
