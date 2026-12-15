# AI Studio Praxis-Guide, Besonderheiten & Tool-Referenz (`aistudio/HOWTO.md`)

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
   - **Immer sauber ausliefern:** Kleine bis mittlere Änderungen über den **Bridge HUD** (`#ship`, `#patch` / `#update`), große Änderungen per **Clean-ZIP + PR** (`#sync-github`).

3. **Welche HUD-Version im Browser läuft:**
   - Nutze für Patches immer deinen **installierten Tampermonkey HUD**.
   - Kopiere `gemini-bridge.user.js` niemals manuell aus AI Studio nach Tampermonkey — nach dem PR-Merge auf `main` baut GitHub Actions alle 3 offiziellen Bundles neu, veröffentlicht `gemini-bridge.user.js` als Release-Asset (`releases/latest/download/gemini-bridge.user.js`), deployt `gemini-git-bridge`, und im HUD aktualisierst du sauber über **`⟳` / `⬆ Update`**.

---

## 2. Standard-Flow: AI Studio → GitHub Update

1. Änderungen in AI Studio sequentiell umsetzen und verifizieren (niemals `&&` oder `;` verketten):
   - `npm run lint` (`typecheck` über alle 3 Pakete)
   - `npm run test:smoke` (14 Probes inkl. Probe 10 `< 500` Zeilen)
   - `npm test` (37 Regressions-Suiten)
2. Im Tampermonkey HUD **Branch = `main`** und **Target Branch = `<feature-oder-release-branch>`** setzen und in einem frischen No-Git-Chat **`📦 Load Repo Mix`** von `main` laden.
3. Geführt mit **`#ship`** starten (Ebenen-Check, Start-Orientierungsblock & HUD-Checkliste vor Batch 1) — oder direkt **`#patch`** (reiner Code-Patch) bzw. **`#update`** (Release-Flow) auslösen.
4. Für jeden erzeugten V2-JSON-Batch: **`🔍 Check All`** → **`⚡ Apply All`** → **`▶ Next Batch`** (oder `"Next batch"`), bis alle Batches durch sind.
5. Im HUD den gewünschten Bump wählen (`Auto` | `Minor` | `Major` | `Patch` | `No Bump`) und **`🔀`** klicken (inline Shadow-DOM Merge Confirm) — oder den **`🔗 PR:`**-Link auf GitHub öffnen und **Squash and merge** auf `main` ausführen.
6. Im HUD den **Self-Deploy Monitor** beobachten (oder GitHub **Actions → Release Userscript & Deploy Edge Worker**) → prüfen, ob `https://gemini-git-bridge.sikanda.workers.dev/health` zu `shared/version.ts` passt → im HUD **`⟳` / `⬆ Update`** klicken und Seite neu laden.

---

## 3. `#ship` vs. direkte Skills (Entscheidungshilfe & Routing)

`aistudio/ADAPTER.md` lädt pro Chat-Turn genau **einen** passenden Skill. **`#ship`** fungiert dabei als geführter **Einstiegs- und Triage-Assistent** (3 Phasen), der bei Bedarf sauber an die spezialisierten Tools übergibt — statt sie zu duplizieren:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    Start: Aufgabe in AI Studio                          │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────┐
        ▼                       ▼                       ▼
┌───────────────┐       ┌───────────────┐       ┌───────────────┐
│ Analyse/Plan  │       │ Code & Audit  │       │ Auslieferung  │
│ #ask          │       │ #exec / #flash│       │ Unsicher?     │
│ #grillme      │       │ #solve        │       │   └─► #ship   │
│ #plan         │       │ #refactor     │       └───────┬───────┘
│ #fetch-skill  │       │ #deep-refactor│               │
└───────────────┘       │ #review       │     ┌─────────┼─────────┐
                        │ #handoff      │     ▼         ▼         ▼
                        │ #repomix      │  <=10 Dat.  Drift?   >10 Dat.
                        └───────────────┘  + Baseline   │      od. Refactor
                                              │         ▼         │
                                              ▼    #sync-check    ▼
                                           #patch              #sync-github
                                           #update             (#zip-clean)
                                              │
                                              ▼
                                        HUD 🔀 (#merge)
```

### Wie `#ship` intern arbeitet (3 Phasen)
- **Phase 0 (Read-Only Triage):** Prüft `.git`-Status, `shared/version.ts`, `.bridge.json` sowie `public/assets/aistudio/` und klassifiziert die Änderungen in **Overlay-only (`aistudio/**`)** vs. **GitHub / Edge-Worker / Userscript-HUD** (`shared/`, `packages/*`, `scripts/`, `.github/`).
- **Phase 1 (Pflicht-Start-Orientierungsblock):** Gibt vor jedem Patch oder ZIP verbindlich 4 Punkte aus: (1) Betroffene Ebenen, (2) Dateimengen-Einschätzung & Workflow-Empfehlung, (3) HUD-Checkliste vor Batch 1, (4) Post-Merge-Hinweis.
- **Phase 2 (Case-A/B/C-Routing):**
  - **Case A (`#sync-check` / `#sync-github` nötig):** Stoppt direkt nach dem Orientierungsblock und nennt den passenden Trigger für den nächsten Turn.
  - **Case B (HUD-Batches ohne `main`-RepoMix-Baseline):** Stoppt nach Orientierungsblock + HUD-Checkliste und wartet auf **`📦 Load Repo Mix`** (Ausnahme: reine `"create"`-Dateien oder kleine `"modify"`-Dateien mit komplettem `"fullContent"`).
  - **Case C (HUD-Batches direkt bereit):** Führt `lint` → `test:smoke` → `test` sequentiell aus und emittiert genau **1 V2-JSON-Block pro Antwort**.

### Schnellwahl-Matrix: Wann `#ship` vs. wann direkt die älteren Skills?

| Situation | Beste Wahl | Warum |
| :--- | :--- | :--- |
| **Unklarer Umfang oder gemischte Ebenen** (`aistudio/**` vs. Produktivcode) oder frischer Einstieg vor Auslieferung | **`#ship`** | Prüft erst Ebenen, Dateimenge & Baseline und verhindert versehentliche `shared/version.ts`- oder Scaffolding-Leaks. |
| **Kleine/mittlere Änderung (`<= ~10` Dateien)**, HUD ist bereits eingestellt und `main`-RepoMix ist schon im Chat | **`#patch`** oder **`#update`** | Spart den Orientierungsblock von `#ship` und emittiert nach den Tests direkt den V2-Patch-Block (bzw. Path-A/B-Release). |
| **Stand-Abgleich mit GitHub `main`** (nach PR-Merge oder bei Drift-Verdacht) | **`#sync-check`** | Startet sofort den Read-Only-5-Kategorien-Vergleich statt eines Extra-Turns über `#ship` (Case A). |
| **Große Änderung (`> ~10–12` Dateien, viele neue/gelöschte Dateien, großer Umbau)** | **`#sync-github`** | Spart den Zwischenstopp über `#ship` und führt direkt durch die 4 Gates, das auditierte Clean-ZIP, `git rm`-Hinweise und die PR-Anleitung. |
| **Nur schnell ein sauberes ZIP-Archiv erzeugen** (ohne kompletten PR-Leitfaden) | **`#zip-clean`** | Packt sofort `githubgeminibridge_sync_clean.zip` ohne Preview-Scaffolding, Secrets, `dist/` und `shared/version.ts`. |

---

## 4. Alle Tools im Detail (Praxis-Steckbriefe)

Alle Befehle sind entlang des realen Arbeitsablaufs in vier Phasen sortiert. In AI Studio gilt dabei immer **Mode C (Single-Agent, sequentiell)** aus `aistudio/ADAPTER.md` — unabhängig davon, ob ein Befehl aus `aistudio/skills/` oder als Fallback aus `.agents/skills/` geladen wird.

### Phase A — Analyse, Klärung & Planung

#### `#ask` *(Alias: `/ask` · Quelle: `.agents/skills/ask/SKILL.md`)*
- **Zweck:** Reine Analyse, Code-Erklärung und Recherche ohne jede Dateiänderung.
- **Wann nutzen:** Wenn du Architektur-Zusammenhänge, bestehendes Verhalten oder Alternativen verstehen willst, bevor Code angefasst wird.
- **Ablauf (in AI Studio):** Inspiziert betroffene Repo-Dateien schreibgeschützt, trennt verifizierte Fakten sauber von Interpretationen und liefert eine verständliche Erklärung (maximal kurze illustrative Snippets von 1–10 Zeilen, keine kompletten Datei-Dumps).
- **Beispiel-Prompt:** `#ask Wie arbeiten patchOidStore.ts und gitOrchestrator.ts bei einem Target-Branch-Patch zusammen?`

#### `#grillme` *(Aliase: `/grillme`, `#grill-me`, `/grill-me` · Quelle: `.agents/skills/grillme/SKILL.md`)*
- **Zweck:** Kritisches Hinterfragen eines Konzepts, Plans oder Features vor der Umsetzung.
- **Wann nutzen:** Bei unklaren Anforderungen, heiklen Edge Cases (z. B. Race Conditions, Auth, Breaking Changes) oder wenn du Annahmen aktiv auf Lücken testen lassen willst.
- **Ablauf (in AI Studio):** Prüft bekannte Fakten erst selbst im Workspace und interviewt dich dann gezielt durch den Entscheidungsbaum (mit konkreten Empfehlungen zu jeder Frage). Es wird erst geplant oder gecodet, wenn du ein gemeinsames Zielbild bestätigt hast.
- **Beispiel-Prompt:** `#grillme Ich möchte eine neue Config-Option in .bridge.json einführen — löchere mein Konzept nach Edge Cases.`

#### `#plan` *(Alias: `/plan` · Quelle: `aistudio/skills/plan/SKILL.md`)*
- **Zweck:** Strukturiertes Multi-Chat-Slicing mit Risiko-Score, konkreten Ankern und Gemini-4-Modell-Empfehlungen.
- **Wann nutzen:** Vor mittleren bis größeren Änderungen (`> 3–4` Dateien oder subsystem-übergreifende Umbauten), damit Scope, Invarianten und Verifikation vorab feststehen.
- **Ablauf (in AI Studio):** Erstellt standardmäßig **1 Chat** (bis ~10–12 Produktivdateien; maximal 2–3 Implementierungs-Chats bei größeren Wellen), registriert den Plan über `node scripts/plan-registry.mjs` mit `baseSha="no-git"` in `.tmp/plans/<planId>.md`, bewertet den Scope nach der Gemini-4-Matrix (`Hydrogen` / `Neon` / `Carbon` + Thinking-Tiefe) und gibt fertige Copy-Paste-Launcher-Blöcke aus.
- **Beispiel-Prompt:** `#plan Erstelle einen Umsetzungsplan für das neue Rate-Limit-Backoff-Handling im Edge Worker.`

#### `#fetch-skill` *(Alias: `/fetch-skill` · Quelle: `.agents/skills/fetch-skill/SKILL.md`)*
- **Zweck:** Externe Skill-Templates oder Best-Practice-Guides suchen, bereinigen und an den Stack des Repos anpassen.
- **Wann nutzen:** Wenn du für ein neues Thema (z. B. ein spezielles Framework oder Tool) einen wiederverwendbaren Workflow in `.agents/skills/` aufnehmen möchtest.
- **Ablauf (in AI Studio):** Recherchiert Templates (ohne interaktive CLI-Prompts), entfernt fremde Agent-Tags, prüft streng auf Sicherheitsrisiken (keine Download-Pipes, kein Secret-Zugriff, keine Aufweichung von `agents.md`), passt Imports/Checks an das Repo an, schreibt `.agents/skills/<name>/SKILL.md` und registriert den Trigger in `.agents/WORKFLOWS.md`.
- **Beispiel-Prompt:** `#fetch-skill Suche und importiere einen passenden Skill für Cloudflare Wrangler Testing.`

---

### Phase B — Umsetzung, Debugging & Refactoring

#### `#exec` *(Mode-C-Umleitung für `#exec-wave`, `#wave-exec`, `#delegate`, `#deligate` · Quelle: `aistudio/skills/exec/SKILL.md`)*
- **Zweck:** Sequentielle, kontrollierte Umsetzung eines erstellten Plans Schritt für Schritt im aktuellen Chat.
- **Wann nutzen:** Um einen mit `#plan` angelegten Batch sauber abzuarbeiten, ohne Kontext-Bloat oder unkontrollierte Nebenänderungen zu riskieren.
- **Ablauf (in AI Studio):** Arbeitet unter Mode C strikt **inline** ohne Subagents in kompakten Passes (`~4–6` Dateien pro Pass), liest nur die aktive Batch-Scope-Datei + passende `.agents/rules/*.md`, editiert chirurgisch per 1–3-Zeilen-Anker (mit `< 500` Zeilen Hard Cap, Warnung ab 300), prüft danach mit den kleinsten passenden Gates aus `ADAPTER.md` sowie einem Tool-Tracked Scope Audit (da `.git` fehlt) und pausiert ab echten Bloat-Schwellen (`>= 3` Waves / `> 10` Dateien) für `#handoff` / `#review`. *Hinweis:* Auch `#exec-wave` und `#delegate` laufen in AI Studio nicht parallel mit Subagents, sondern werden inline auf denselben sequentiellen `#exec`-Pfad umgeleitet.
- **Beispiel-Prompt:** `#exec .tmp/plans/<planId>.md — setze Batch 1 um.`

#### `#flash` / `#dflash` *(Aliase: `/flash`, `/dflash` · Quelle: `.agents/skills/flash/SKILL.md`)*
- **Zweck:** Globaler Stabilitäts- und Budget-Modifikator für schnelle, fehlersichere Einzel- oder Batch-Edits.
- **Wann nutzen:** Allein für kompakte Änderungen ohne Planungs-Overhead oder kombiniert vor `#exec` / `#refactor` (z. B. `#flash #exec`), um strikte Einzel-Schritt-Disziplin zu erzwingen.
- **Ablauf (in AI Studio):** Erzwingt das **Single-Action Protocol** (genau ein zustandsändernder Shell-Befehl pro Schritt, niemals `&&` oder `;`), verlangt vorheriges Lesen der Zieldateien auf der Platte, erlaubt Edits an `>= 500`-Zeilen-Dateien nur über gezielte Extraktionen/Anker und stoppt bei Fehlern nach einem gezielten Diagnose-Check sauber (unter `#dflash` komplett ohne Pro-Eskalation im Budget-Modus).
- **Beispiel-Prompt:** `#flash Ergänze eine Null-Prüfung in patchPaths.ts und führe anschließend typecheck aus.`

#### `#solve` *(Alias: `/solve` · Quelle: `aistudio/skills/exec/SKILL.md` + `.agents/skills/solve/SKILL.md`)*
- **Zweck:** Zielgerichtete Fehleranalyse („Reproduction-first“) mit anschließendem minimalem Fix und Verifikation.
- **Wann nutzen:** Bei konkreten Bugs, fehlgeschlagenen Tests, Linter-/Preflight-Fehlern oder Repair-Prompts aus dem Bridge HUD (`#solve Linter & Preflight Repair Prompt` / `#solve CI Workflow Failure Repair Prompt`).
- **Ablauf (in AI Studio):** Grenzt zuerst die Ursache über gezieltes Lesen und eine reproduzierbare Prüfung ein (ohne vorschnelle Umbauten), dokumentiert den Befund bei Bedarf in `.tmp/solve_report.md`, setzt den Fix unter Mode C inline mit Anchor-Edits um und verifiziert sequentiell über Typecheck/Smoke/Regressions.
- **Beispiel-Prompt:** `#solve Untersuche, warum test-target-branch-concurrency.mjs fehlschlägt, und behebe die Ursache.`

#### `#refactor` *(Alias: `/refactor` · Quelle: `aistudio/skills/exec/SKILL.md` + `.agents/skills/refactor/SKILL.md`)*
- **Zweck:** Verhaltungsneutrale Strukturverbesserung (Typen schärfen, Duplikate entfernen, kleine Helfer auslagern) innerhalb bestehender Dateien unter ~300 Zeilen.
- **Wann nutzen:** Wenn Code schwer lesbar oder redundant ist, die Datei aber noch unter ~300 Zeilen liegt und keine komplette Modul-Zerlegung nötig ist.
- **Ablauf (in AI Studio):** Arbeitet unter Mode C sequentiell und streng **Bottom-Up** entlang der Abhängigkeiten (`shared/` → `packages/edge-worker` → `packages/userscript-hud` → `packages/local-cli`), prüft alle Aufrufer und verifiziert nach dem Umbau mit Typecheck + Smoke/Tests; bei Architekturänderungen wird auch die Doku in `.agents/rules/*.md` abgeglichen.
- **Beispiel-Prompt:** `#refactor Entferne die doppelte Pfad-Normalisierung in githubRest.ts und ziehe sie auf shared/repoPaths.ts.`

#### `#deep-refactor` *(Aliase: `/deep-refactor`, `#refrag`, `/refrag`, `#oneshot`, `/oneshot` · Quelle: `aistudio/skills/exec/SKILL.md` + `.agents/skills/deep-refactor/SKILL.md`)*
- **Zweck:** Sichere Dekomposition großer Monolithen (`>= 300–500` Zeilen) in fokussierte Submodule, reine Utils, Typen und DOM-Builder bei 100 % Verhaltens- und Exportparität.
- **Wann nutzen:** Sobald eine Datei in der Warn- oder Verbotszone liegt (`>= 300` bzw. `>= 500` Zeilen, überwacht durch Probe 10) und sauber in Submodule aufgespalten werden muss.
- **Ablauf (in AI Studio):** Zerlegt schrittweise in Batches (max. 3 Implementierungsdateien pro Batch, oder komplett in einem Durchgang per `#oneshot` bei vorliegendem Blueprint): Phase 1 Pure Utils/Types → Phase 2 Submodule/Services → Phase 3 dünner Orchestrator (`< 300` Zeilen) → Phase 4 Sync von `.agents/rules/*.md` → Phase 5 vollständige Gate-Prüfung inkl. Probe 10. Selektoren, öffentliche Exports und Shadow-DOM-Verträge bleiben dabei exakt erhalten.
- **Beispiel-Prompt:** `#deep-refactor Zerlege hudDiffView.ts in reine Formatierungs-Helfer und schlanke DOM-Builder unter 300 Zeilen.`

---

### Phase C — Audit, Übergabe & Bundles

#### `#review` *(Alias: `/review` · Quelle: `aistudio/skills/review-handoff/SKILL.md`)*
- **Zweck:** Schreibgeschützter Tiefen-Audit bestehender Code-Änderungen mit konkreten `file:line`-Belegen.
- **Wann nutzen:** Nach größeren Umsetzungen (`Score >= 8`) oder vor dem Ausliefern an GitHub, um Security-, Architektur- und Zeilenlimit-Verstöße früh aufzudecken.
- **Ablauf (in AI Studio):** Verändert **keine** Dateien, sondern prüft das Projekt gezielt auf die Kern-Invarianten: Edge-Worker-Security (konstante Secret-Prüfung, striktes CORS, fail-closed `403`, 128-MB-Tarball-Streaming), HUD-Isolation (`#gemini-edge-hud-root`, Trusted Types, Secrets nur in `GM_*`, null `GITHUB_PAT`), Patcher/Linter-OIDs, `shared/version.ts`-SSOT, `bridge-checks.yml`-Parität sowie `< 500` Zeilen Ceiling.
- **Beispiel-Prompt:** `#review Prüfe alle Änderungen in packages/edge-worker/src/modules/ auf Security- und Zeilenlimit-Invarianten.`

#### `#handoff` *(Alias: `/handoff` · Quelle: `aistudio/skills/review-handoff/SKILL.md`)*
- **Zweck:** Kompakte, verlustfreie Session-Übergabe für den nahtlosen Start eines frischen Chats.
- **Wann nutzen:** Wenn ein Chat lang wird (`>= 3` Waves, `> 10` geänderte Dateien, viele Debug-Schleifen) oder du sauber an einen Review-/Folge-Chat übergeben willst.
- **Ablauf (in AI Studio):** Schreibt einen bewusst knappen Checkpoint (`< 50` Zeilen) nach `.tmp/aistudio_handoff.md` mit genau fünf Blöcken: Ziel & Plan-Pfad, fertige Dateien inkl. Zeilenzahl, geänderte Interfaces/Entscheidungen, letztes grünes Test-Gate sowie der nächste Schritt inkl. Copy-Paste-Startprompt.
- **Beispiel-Prompt:** `#handoff Erstelle den kompakten Übergabe-Checkpoint für den nächsten Chat.`

#### `#repomix` *(Aliase: `#bundle`, `#repomix-split` · Quelle: `aistudio/skills/repomix/SKILL.md`)*
- **Zweck:** Linux-native CLI-Erzeugung gesplitteter Repo-Bundles (`<= 130.000` Zeichen/Teil) für manuelle Prompt-Übergaben oder reine Doku-Snapshots.
- **Wann nutzen:** Wenn du ein vollständiges Repo- oder reines Doku-/Regel-Bundle direkt aus AI Studio als Textdateien erzeugen willst (getrennt vom Live-Mix über den Bridge HUD).
- **Ablauf (in AI Studio):** Leert `repomix-output`, erzeugt gesplittete Chunks (`--split-output 120kb`) oder ein reines Agents-/Doku-Bundle (`agents.xml`) ohne `--compress`/`--remove-comments` (um Patch-Anker intakt zu halten), prüft per Node-Einzeiler strikt das `130.000`-Zeichen-Limit und bestätigt den Ausschluss von `aistudio/**`, `.aistudio/**` und `public/assets/aistudio/**`.
- **Beispiel-Prompt:** `#repomix Erzeuge ein reines Docs- und Agents-Bundle und prüfe das 130k-Limit.`

---

### Phase D — Auslieferung & GitHub-Synchronisation

#### `#ship` *(Alias: `/publish` · Quelle: `aistudio/skills/ship/SKILL.md`)*
- **Zweck:** Geführter 3-Phasen-Auslieferungs-Assistent mit automatischer Ebenen-Triage, Pflicht-Orientierungsblock und sicherem Routing.
- **Wann nutzen:** Als Standard-Einstieg vor der Auslieferung, wenn du dir unsicher bist, ob HUD-Batches reichen oder `#sync-check` / `#sync-github` nötig ist, oder wenn du die HUD-Checkliste als Leitplanke haben möchtest.
- **Ablauf (in AI Studio):** Prüft zuerst read-only `.git`-Status, `shared/version.ts`, `.bridge.json` und `public/assets/aistudio/` (Phase 0), gibt **zuerst** den 4-teiligen Start-Orientierungsblock aus (Phase 1) und routet in Phase 2 sauber: Case A stoppt bei Drift/Großänderungen für `#sync-check` bzw. `#sync-github`, Case B wartet auf `📦 Load Repo Mix`, Case C startet direkt die Gates (`lint` → `test:smoke` → `test`) und liefert 1 V2-JSON-Block pro Turn.
- **Beispiel-Prompt:** `#ship Ich bin mit den Änderungen am HUD fertig — wie liefern wir jetzt sauber aus?`

#### `#patch` *(Aliase: `/patch`, `#hud-patch`, `/hud-patch` · Quelle: `aistudio/skills/patch-export/SKILL.md` + `.agents/skills/patch/SKILL.md`)*
- **Zweck:** Direkter Export von HUD-kompatiblen V2-`GeminiPatchPayload`-JSON-Blöcken für verifizierte Code-Änderungen (ohne `shared/version.ts`).
- **Wann nutzen:** Wenn du bereits weißt, dass es eine kleine bis mittlere Änderung (`<= ~10` Dateien) ist, dein HUD auf `Target Branch` steht und der `main`-RepoMix bereits geladen ist (oder als Fortsetzung nach `▶ Next Batch`).
- **Ablauf (in AI Studio):** Führt zuerst `npm run lint`, `npm run test:smoke` und `npm test` sequentiell aus, prüft die Baseline (erinnert bei fehlendem `main`-Mix an `📦 Load Repo Mix`), schließt `shared/version.ts`, `dist/`, `gemini-bridge.user.js` und Preview-Scaffolding aus und emittiert **genau einen** V2-JSON-Block pro Antwort mit verbatim 2–4-Zeilen-`"search"`-Ankern und null Platzhaltern (bei `> ~10` Dateien sauber auf 2–3 Batches aufgeteilt).
- **Beispiel-Prompt:** `#patch Emittiere den V2-Patch-Block für unsere letzten Änderungen an hudMixAction.ts.`

#### `#update` *(Aliase: `/update`, `#bump`, `/bump`, `#release`, `/release` · Quelle: `aistudio/skills/patch-export/SKILL.md` + `.agents/skills/bump/SKILL.md`)*
- **Zweck:** Release-orientierter GitHub-Update-Export mit expliziter Wahl zwischen CI-Auto-Bump (Path A) und gepinnter Version (Path B) samt Post-Merge-Checkliste.
- **Wann nutzen:** Wenn du Änderungen aus AI Studio direkt als neues Bridge-Release (Patch, Minor, Major oder explizite Wunschversion) veröffentlichen willst.
- **Ablauf (in AI Studio):** Prüft zunächst sequentiell alle Gates (`lint` → `test:smoke` → `test`). Im Standard **Path A** bleibt `shared/version.ts` außen vor und du wählst beim Merge im HUD `Auto` / `Minor` / `Major` / `Patch` / `No Bump`; im expliziten **Path B** wird zuvor `node scripts/bump-version.mjs <patch|minor|major|x.y.z>` ausgeführt und `shared/version.ts` mitgepatcht (CI vermeidet dann einen Doppel-Bump). Am Ende folgt immer die 4-Punkte-Checkliste (Actions, `/health`, HUD `⟳` → `⬆ Update`, `Target Branch` leeren).
- **Beispiel-Prompt:** `#update Erzeuge den Release-Patch für das neue Feature (Path A, ohne shared/version.ts).`

#### `#sync-check` *(Alias: `#parity-check` · Quelle: `aistudio/skills/github-sync/SKILL.md` Modus 1)*
- **Zweck:** Streng schreibgeschützter 5-Kategorien-Vergleich zwischen GitHub `main` und dem AI-Studio-Workspace.
- **Wann nutzen:** Nach einem PR-Merge, vor größeren Umbauten oder immer dann, wenn der Verdacht besteht, dass AI Studio und GitHub `main` auseinandergelaufen sind.
- **Ablauf (in AI Studio):** Liest zuerst `shared/version.ts`, `.bridge.json` und `.repomixignore` und nennt dir die genauen HUD-Einstellungen (Schnell-Check über `Only last N commits` + Kern-Dateien oder Voll-Abgleich). Nach deinem RepoMix-Upload (`public/assets/aistudio/`) führt ein Read-Only-Node-Skript den LF-normalisierten Abgleich aus und meldet exakt 5 Kategorien (*Identisch*, *Erwartete AI-Studio-Abweichungen*, *Echte Abweichungen*, *Nur auf main*, *Nur in AI Studio*) mit Fazit `IN SYNC` oder `DRIFT DETECTED` sowie Cleanup-Erinnerung für `public/assets/aistudio/`.
- **Beispiel-Prompt:** `#sync-check Prüfe, ob unser AI-Studio-Workspace noch mit GitHub main synchron ist.`

#### `#sync-github` *(Aliase: `#gh-sync`, `#sync-main` · Quelle: `aistudio/skills/github-sync/SKILL.md` Modus 2)*
- **Zweck:** Komplettes End-to-End-Verfahren für große AI-Studio-Updates nach GitHub über Clean-ZIP, lokalen Feature-Branch und Squash-&-Merge-PR.
- **Wann nutzen:** Bei großen Refactors, `> ~10–12` geänderten Dateien oder vielen neuen/gelöschten Dateien, für die HUD-V2-Batches unpraktisch wären.
- **Ablauf (in AI Studio):** Prüft vorab Version (`shared/version.ts`-Schutz), gelöschte Dateien (`git rm`-Liste) und `.gitignore`-Index-Altlasten (`git rm --cached`), führt alle **4 Qualitäts-Gates** sequentiell aus (`lint` → `build` → `test:smoke` → `test`), delegiert die Archiv-Erstellung an `zip-clean`, prüft das ZIP mit dem zwingenden Python-Audit-Skript (Exit-Code `0`) und gibt dir fertige PowerShell- und Bash-Befehle zum Entpacken auf `feat/aistudio-sync`, Testen, Pushen und Mergen per PR.
- **Beispiel-Prompt:** `#sync-github Wir haben 16 Dateien refaktoriert — führe alle Gates aus und bereite den sauberen GitHub-Sync vor.`

#### `#zip-clean` *(Aliase: `#zip`, `#export-zip` · Quelle: `aistudio/skills/zip-clean/SKILL.md`)*
- **Zweck:** Erzeugt ein sauberes Sync-Archiv (`githubgeminibridge_sync_clean.zip`) ohne Preview-Scaffolding, Secrets, Build-Ordner und Version-SSOT-Konflikte.
- **Wann nutzen:** Wenn du gezielt nur das bereinigte ZIP-Archiv exportieren oder dessen Inhalt prüfen möchtest (ohne den vollständigen Modus-2-Leitfaden aus `#sync-github`).
- **Ablauf (in AI Studio):** Nutzt auf Linux `python3` (`zipfile`) statt des Windows-`.ps1`-Skripts, schließt automatisch `.git/`, `node_modules/`, `dist/`, `*.user.js`, `server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, Root-`package.json`, `shared/version.ts`, `public/assets/aistudio/`, `.aistudio/` und Secrets (`.env` / `.dev.vars`, behält `.env.example`) aus und verifiziert den Inhalt gegen die verbotenen Pfade.
- **Beispiel-Prompt:** `#zip-clean Erstelle und prüfe githubgeminibridge_sync_clean.zip zum Herunterladen.`

#### `#merge` *(Alias: `/merge-release` · Quelle: `aistudio/ADAPTER.md` & `.agents/skills/merge-release/SKILL.md`)*
- **Zweck:** Sauberes Zusammenführen eines Target-/Feature-Branches in `main` per Squash & Merge inkl. Release-Prüfung.
- **Wann nutzen:** Sobald alle HUD-Patch-Batches auf einem Target Branch gelandet sind und ein offizieller Release-Build auf `main` ausgelöst werden soll.
- **Ablauf (in AI Studio vs. Lokal):** In der No-Git-AI-Studio-Sandbox existiert kein `git`/`gh` — dort klickst du direkt im Tampermonkey HUD auf den gewünschten Bump (`Auto|Minor|Major|Patch|No Bump`) und **`🔀`** (inline Shadow-DOM Confirm + automatischer `/api/merge`-Preflight gegen `forbiddenMergePaths`). Außerhalb von AI Studio (lokal mit Git + `gh`) führt `#merge` dagegen deterministisch `node scripts/merge-release.mjs <branch>` inkl. `--dry-run`, PR Squash & Merge, GitHub-Actions-Watch und `/health`-Verifikation aus.
- **Beispiel-Prompt (lokal):** `#merge feat/hud-diff-polish --bump patch` *(in AI Studio: im HUD Bump wählen & `🔀` klicken)*

---

## 5. Im AI-Studio-Container nicht anwendbare Multi-Agent-/Local-Patterns

- `invoke_subagent`, `run_workflow`, `send_message`, `/swarm`, `/boost`, `plans/EXECUTION_LOG.md`, PowerShell-/Batch-Skripte (`.ps1`/`.bat`) sowie direkte Live-Deploys (`npx wrangler deploy`, `git push`) sind in AI Studio durch `aistudio/ADAPTER.md` (Mode C + No-Git Guard + Hard Stops) bewusst blockiert.

---

## 6. Backup: Universal AI Studio Custom Instructions (einmalig einfügen)

Diesen kompakten Block unter **AI Studio → Custom Instructions** hinterlegen (identisch zu [`aistudio/README.md`](./README.md) — gilt für alle Repositories mit `aistudio/ADAPTER.md` ohne Token-Bloat):

```markdown
If the workspace contains `aistudio/ADAPTER.md`, read it first as the AI Studio override and workflow router over `agents.md` / `AGENTS.md` / `.agents/WORKFLOWS.md`, and load only the single matching skill from its table on demand. If absent, follow the repo's root instructions normally.
```
