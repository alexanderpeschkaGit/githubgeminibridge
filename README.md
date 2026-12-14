# Gemini to GitHub Bridge over Cloudflare

[![Beta](https://img.shields.io/badge/Status-Beta-orange.svg)](#beta-status)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](#lizenz)

Universelle Edge-Brücke und Shadow-DOM Browser-HUD für atomare 1-Click-Git-Commits, Search/Replace-Patches, Repo-Kontext-Uploads, Branch-Merges und GitHub-Actions-Checks direkt aus **Google Gemini** (`gemini.google.com`) und **Google AI Studio** (`aistudio.google.com`) in beliebige GitHub-Repositories.

## Tech-Stack

- [**TypeScript**](https://www.typescriptlang.org/) – Vanilla TypeScript für Shadow-DOM HUD (`packages/userscript-hud`), Cloudflare Edge Worker (`packages/edge-worker`), Local CLI (`packages/local-cli`) und gemeinsame Verträge (`shared/`)
- **Shadow-DOM CSS & Trusted Types** – Isoliertes Styling (`#gemini-edge-hud-root`) ohne Host-DOM- oder CSP-Konflikte
- [**esbuild**](https://esbuild.github.io/) – Lockstep-Bundling für Userscript, Edge Worker und CLI
- [**Cloudflare Workers**](https://developers.cloudflare.com/workers/) – Zustandslose Edge-Orchestrierung mit Pure Web APIs
- [**GitHub GraphQL API v4 & REST API**](https://docs.github.com/en/graphql) – Atomare Commits, 1-Subrequest Tarball-Streaming, Squash & Merge, Undo/Redo und Actions-Integration
- [**Tampermonkey / Violentmonkey**](https://www.tampermonkey.net/) – Browser-Integration mit CSP-Bypass (`GM_xmlhttpRequest`) und In-HUD Update-Erkennung

## Hauptfeatures

- **Multi-Part Repo-Mix (1-Subrequest Tarball-Stream)** – Lädt Repository-Kontext atomar als `.txt`-Chunks mit plattform-adaptiven Limits (Gemini & AI Studio), `Include Paths` (exklusiv/additiv + `!`-Excludes), `Additional Files`, Ignore-Overrides (`.repomixignore*` & `.bridge.json`) sowie `Only Last Commits` inkl. Commit-Diffs und Related Files
- **Atomare Patch-Queue & Pre-Flight Linter** – Erntet V2-JSON-, `SEARCH/REPLACE`- und Unified-Diff-Blöcke (`@@ ... @@`) direkt aus Gemini/AI Studio (inkl. Canvas), lehnt mehrdeutige `SEARCH`-Treffer ab, prüft alles holistisch im Dry-Run (`🔍 Check All`), committet gesammelt atomar (`⚡ Apply All`) oder fokussiert einzeln mit HEAD-OID-Konfliktschutz, Syntax-Verifier und Hard Guardrails gegen LLM-Platzhalter
- **Batch-Workflow & Apply Undo/Redo** – `🧩 Batch Formula` und `▶ Next Batch` für mehrstufige Patch-Serien sowie `↩` / `↪` Hybrid-Undo/Redo pro Repo & Branch inklusive `🛡️` Safe-Revert-Commit-Modus (ohne Force-Push) und Prettier-History-Sync
- **Target Branch, Multi-Repo `.bridge.json` & Inline Squash-Merge** – Isoliertes Arbeiten auf Feature-/Target-Branches mit 1-Klick-Target-Übernahme (`←`), opt-in `.bridge.json` Merge-/Workflow-Konfiguration, Bump-Auswahl (`Auto | Minor | Major | Patch | No Bump`), kompaktem `🔀`-Button und nicht-blockierender Shadow-DOM Merge-Confirm-Leiste (inkl. optionalem Branch-Delete und Direct-Squash-Fallback)
- **GitHub Actions CI-Checks im HUD** – Einklappbare CI-Leiste für beliebige Repositories (`check`, `test`, `Prettier: Off | Check | Write`, `Auto on Apply`), 1-Klick-Workflow-Template (`📋 +Workflow` für `.github/workflows/bridge-checks.yml`), automatischer HEAD-OID- & Undo-History-Sync nach `prettier --write` und redigierter CI-Repair-Prompt
- **Manual Ground-Truth Repair Prompt** – Erzeugt bei Lint-, Syntax- oder CI-Fehlern auf expliziten Klick (`autoSubmit = false`) einen gezielten `#solve`-Korrektur-Prompt mit Live-Code-Kontext
- **Chat-/Repo-Mismatch-Guard** – Nicht-blockierende Warnkarte und 1-Klick-Wechsel/Pin, wenn der geöffnete Chat oder die App zu einem anderen GitHub-Repository gehört als im HUD gewählt
- **Self-Deploy Monitor & In-HUD Update-Check** – Überwacht nach einem Merge in `main` automatisch GitHub Actions, Live-Worker (`/health`) und veröffentlichtes Userscript; `⟳` im HUD-Header prüft jederzeit auf neue Versionen
- **Lokale CLI & GitHub-Webhook-Bridge** – Optionale lokale Ausführung (`packages/local-cli`) und HMAC-SHA256-abgesicherter Webhook-Endpunkt (`/api/webhook/github`, inkl. PR-Branch-Targeting & `gemini-2.5-flash`-Standardmodell)

## Installation & Start für Entwickler

### Voraussetzungen

- [Node.js](https://nodejs.org/) (v22 LTS empfohlen)
- [npm](https://www.npmjs.com/)
- [Cloudflare Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)
- Ein GitHub Personal Access Token (PAT) mit:
  - `Contents: Read and write` (Pflicht für Mix, Patch, Undo/Redo und Direct-Squash-Fallback)
  - `Pull requests: Read and write` (optional, empfohlen für PR Squash & Merge)
  - `Actions: Read and write` (optional, für die HUD CI-Checks-Leiste und den Self-Deploy Monitor)
  - Hinweis: Änderungen unter `.github/workflows/` sind im Standard-Least-Privilege-PAT bewusst gesperrt – Workflow-Dateien lokal oder direkt über den GitHub-Web-Editor / Pull Request bearbeiten.
- Tampermonkey oder Violentmonkey im Browser

### 1. Repository klonen

```bash
git clone https://github.com/alexanderpeschkaGit/githubgeminibridge.git
cd githubgeminibridge
```

### 2. Cloudflare Worker einrichten

```bash
cd packages/edge-worker
npm install
```

Secrets für den Worker setzen (Legacy-Aliase `GITHUB_TOKEN` und `BRIDGE_SECRET` werden weiterhin unterstützt):

```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put WORKER_SECRET
```

Worker lokal entwickeln oder deployen:

```bash
# Lokale Entwicklung
npx wrangler dev

# Auf Cloudflare deployen (nur Worker, ohne Build/Test/Release)
npx wrangler deploy
```

### 3. Userscript, Worker & CLI bauen (optional)

Das Userscript wird als GitHub-Release-Asset veröffentlicht und lokal nach `packages/userscript-hud/dist/gemini-bridge.user.js` gebaut (Version-SSOT: `shared/version.ts`; `dist/`-Artefakte werden nicht nach `main` eingecheckt). Falls du Änderungen lokal bauen und testen möchtest:

```bash
# Alle Pakete bauen (Userscript HUD, Edge Worker, Local CLI)
npm run build

# Typprüfung, Regressions-Suite und Smoke-Probes
npm run typecheck
npm run test:all
```

### 4. Userscript im Browser installieren & aktuell halten

1. Tampermonkey oder Violentmonkey installieren
2. Öffne das neueste GitHub-Release-Asset [`gemini-bridge.user.js`](https://github.com/alexanderpeschkaGit/githubgeminibridge/releases/latest/download/gemini-bridge.user.js) im Browser – Tampermonkey bietet direkt die Installation an
3. Öffne Gemini oder AI Studio und konfiguriere im HUD: `Worker URL`, `Worker Secret`, `GitHub Repository`, `GitHub Owner` und `Branch` (das GitHub-PAT bleibt ausschließlich im Cloudflare Worker)
4. Nach neuen Releases leuchtet `⟳` im HUD-Header auf (oder klicke manuell `⟳` → `⬆ Install` → Seite neu laden)

## Repository-Konfiguration (`.bridge.json`, optional)

Repositories ohne `.bridge.json` im Repo-Root funktionieren ohne Einschränkung mit neutralen Multi-Repo-Defaults (insbesondere **keine** bridge-spezifischen `forbiddenMergePaths`, sodass z. B. `package.json` oder `server.mjs` in beliebigen Projekten frei gemergt werden können). Über eine optionale `.bridge.json` im Repository-Root können projektspezifische Regeln aktiviert werden:

```json
{
  "defaultBranch": "main",
  "releaseWorkflow": "release-and-deploy.yml",
  "ciWorkflow": "bridge-checks.yml",
  "forbiddenMergePaths": [
    "/package.json",
    "dist/**",
    "**/dist/**"
  ],
  "ignoreGlobs": [
    "fixtures/generated/**"
  ]
}
```

| Feld | Typ | Wirkung |
| :--- | :--- | :--- |
| `defaultBranch` | `string` | Optionaler Standard-Branch für `/api/release-status` und `/api/ci-checks`, wenn der Aufrufer keinen expliziten `branch` übergibt. |
| `releaseWorkflow` | `string` | Optionaler Workflow-Dateiname (`.yml`/`.yaml`) für `/api/release-status` (Default: `release-and-deploy.yml`). |
| `ciWorkflow` | `string` | Optionaler Workflow-Dateiname (`.yml`/`.yaml`) für `/api/ci-checks` (Default: `bridge-checks.yml`). |
| `forbiddenMergePaths` | `string[]` | Opt-in Glob-Muster, die `/api/merge` vor dem Merge als `PREFLIGHT_FAILED` blockiert (max. 50 Muster à 200 Zeichen, ReDoS-freies lineares Glob-Matching ohne Regex-Kompilierung). |
| `ignoreGlobs` | `string[]` | Opt-in Glob-Muster, die `/api/mix` (inkl. `<changed_files_diff>`) direkt während des 1-Subrequest-Tarball-Streams ausschließt (0 Extra-Subrequests). |

**Sicherheits- & Präzedenzregeln:** Explizite Request-Parameter (`branch`, `workflowFile`) haben stets Vorrang vor `.bridge.json`. Dateien `> 16 KB` oder ungültiges JSON in einer vorhandenen `.bridge.json` blockieren `/api/merge` fail-closed (`PREFLIGHT_FAILED`).

## Release / Deploy

### 1. Automatisierter GitHub-Actions-Release (Standard via HUD)

Änderungen werden auf einem `Target Branch` gesammelt und im HUD per `🔀` (mit Bump-Auswahl `Auto | Minor | Major | Patch | No Bump`) in `main` gemergt. Beim Push auf `main` übernimmt [`.github/workflows/release-and-deploy.yml`](./.github/workflows/release-and-deploy.yml) vollautomatisch:

1. Version-Bump in `shared/version.ts` (Single Source of Truth; übersprungen bei `[no-bump]` oder bereits gebumpter Version)
2. Lockstep-Build von Userscript (`packages/userscript-hud/dist/gemini-bridge.user.js`), Edge Worker und Local CLI
3. Ausführung der kompletten Regressions-Suite (`scripts/patches_and_tests/run-regressions.mjs`)
4. Commit ausschließlich des Version-Bumps in `shared/version.ts` mit `[skip ci]` (keine `dist/`-Bundles in `main`)
5. Veröffentlichung von `gemini-bridge.user.js` als GitHub-Release-Asset (`releases/latest/download/gemini-bridge.user.js`)
6. Deployment des Cloudflare Edge Workers (`gemini-git-bridge`, sofern `CLOUDFLARE_API_TOKEN` als Repository-Secret gesetzt ist)

### 2. Kanonischer lokaler Release-Pfad

**Lokale All-in-One-Pipeline:** [`release-all.bat`](./release-all.bat) → [`scripts/deploy-all.mjs`](./scripts/deploy-all.mjs)

```bat
release-all.bat
```

Führt lokal in Reihenfolge aus: Userscript-Bump + Lockstep-Build, Edge-Worker + Local-CLI-Build, lokale Regressionen, Deploy des Cloudflare Edge Workers (`gemini-git-bridge`), Live-Smoke inkl. Versionsparität, gezieltes `git add/commit/push` (nur `shared/version.ts` und Baseline, keine `dist/`-Bundles; bricht bei Detached HEAD ab) sowie Upload von `gemini-bridge.user.js` als GitHub-Release-Asset via `gh release`.

**Deploy-only-Shortcut:** [`deploy-worker.bat`](./deploy-worker.bat) deployt nur den Cloudflare Edge Worker (`gemini-git-bridge`) ohne Build, Tests, Version-Bump oder Git-Operationen. Nur verwenden, wenn Build/Test/Artefakte bereits aktuell sind.

## Beta-Status

> **Dieses Projekt befindet sich aktiv in der v3.x-Beta-Entwicklung.**  
> Repo-Mix, atomares Patching, Pre-Flight-Linting, Squash & Merge sowie CI-Checks werden durch automatisierte Regressions-Suiten abgesichert; Änderungen und Erweiterungen bleiben dennoch vorbehalten. Feedback, Bug Reports und Verbesserungsvorschläge sind sehr willkommen – sende sie an [vijay.sikanda@gmail.com](mailto:vijay.sikanda@gmail.com) oder erstelle einfach ein [Issue](https://github.com/alexanderpeschkaGit/githubgeminibridge/issues).

## Lizenz

Dieses Projekt steht unter der [MIT-Lizenz](https://opensource.org/license/mit).
