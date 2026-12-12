# Gemini to GitHub Bridge over Cloudflare

[![Beta](https://img.shields.io/badge/Status-Beta-orange.svg)](#beta-status)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](#lizenz)

Universelle Edge-Brücke und Browser-Integration für atomare 1-Click-Git-Commits und Search/Replace-Patches direkt aus **Google Gemini** (`gemini.google.com`) und **Google AI Studio** (`aistudio.google.com`) in beliebige GitHub-Repositories.

## Tech-Stack

- [**TypeScript**](https://www.typescriptlang.org/) – Vanilla TypeScript für HUD, Edge Worker und Local CLI
- **Shadow-DOM CSS** – Kapseltes Styling ohne Host-DOM-Konflikte
- [**esbuild**](https://esbuild.github.io/) – Schnelles Bundling für Userscript, Edge Worker und CLI
- [**Cloudflare Workers**](https://developers.cloudflare.com/workers/) – Serverless Edge-Orchestrierung
- [**GitHub GraphQL API v4**](https://docs.github.com/en/graphql) – Atomare Commits
- [**Tampermonkey/Violentmonkey**](https://www.tampermonkey.net/) – Browser-Integration

## Hauptfeatures (v3.5.x)

- **Multi-Part Repo-Mix** – Lädt das Repository in 1 Subrequest als atomare `.txt`-Chunks (plattform-adaptiv für Gemini & AI Studio inkl. Multi-Turn Continuation) mit **Only Last Commits** (1–50 Commits), optionalen **Diffs**, **Related Files** (co-locierte Tests/Manifeste & Test-Matcher), **Additional Files** (`includeFiles`), Ordner-Scopes und `.repomixignore`-Overrides
- **Atomare Batch-Queue** – Erntet V2-JSON- und V1-Search/Replace-Patches (inkl. Gemini Canvas) direkt aus dem Chat mit **🔍 Check All** (Dry-Run-Validierung), **⚡ Apply All** (ein atomarer GraphQL-Commit mit HEAD-OID-Race-Condition-Schutz), **↩/↪ Undo/Redo** (`/api/history`), **🧩 Batch Formula** und **▶ Next Batch** Fortsetzungs-Prompt
- **Target Branch & Inline Squash-Merge** – Optionaler Ziel-Branch mit automatischer Erstellung, 1-Klick-Übernahme (**←** als aktiver Branch), Semver-**Bump-Selector** (`Auto | Minor | Major | Patch | No Bump`), **🔀**-Button und nicht-blockierender **Inline-Confirm-Leiste** im Shadow DOM (inkl. optionaler Branch-Löschung und Direct-Squash-Fallback)
- **GitHub Actions CI-Checks-Leiste** – Einklappbare CI-Steuerung direkt im HUD (`/api/ci-checks`) für `Check`, `Test`, `Build`, `Audit` und `Prettier` (`off`/`check`/`write` inkl. automatischem HEAD-OID-Sync), **📋 +Workflow**-Template für `.github/workflows/bridge-checks.yml` und redigierten Fehler-Logs
- **Chat-/Repo-Mismatch-Guard** – Warnt nicht-blockierend, wenn das im HUD gewählte Repository nicht zum aktuellen Chat-Kontext passt
- **Self-Deploy Monitor & In-HUD-Update-Check (⟳)** – Überwacht nach einem Merge den GitHub-Actions-Release-Run, die laufende Worker-Version und das publizierte Userscript (`/api/release-status`) inklusive **⟳**-Update-Prüfung direkt im HUD
- **Hard Guardrails & Manual Ground-Truth Repair Prompt** – Blockiert LLM-Platzhalter-Kommentare sowie Syntaxfehler im Worker-Preflight und erzeugt bei Preflight- oder CI-Fehlern gezielte `#solve`-Korrektur-Prompts mit Live-Code-Kontext zum manuellen Prüfen und Absenden (`autoSubmit = false`)
- **Shadow-DOM HUD** – Isolierte, verschiebbare UI-Integration ohne Host-DOM-Konflikte und ohne GitHub-PAT im Browser
- **Local CLI & GitHub-Webhook** – Lokaler CLI-Runner (`packages/local-cli`) mit identischem In-Memory-Preflight sowie asynchroner GitHub-Webhook (`/api/webhook/github`, HMAC-SHA256) für `@gemini`-Trigger in Issues und Pull Requests

## Installation & Start für Entwickler

### Voraussetzungen

- [Node.js](https://nodejs.org/) (aktuelle LTS-Version)
- [npm](https://www.npmjs.com/) oder kompatibler Paketmanager
- [Cloudflare Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)
- Ein Fine-Grained GitHub Personal Access Token (PAT) mit:
  - `Contents: Read and write` (Pflicht für Mix, Patches, Branches und Direct-Squash-Fallback)
  - `Pull requests: Read and write` (optional, für PR-basierte Squash-Merges)
  - `Actions: Read and write` (optional, für CI-Checks-Dispatch/Status und Release-Monitor; `Actions: Read` reicht für reines Status-Polling)
  - `Workflows: Read and write` (optional, für Änderungen unter `.github/workflows/`, z. B. über `📋 +Workflow`)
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

Secrets für den Worker setzen (primäre Namen):

```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put WORKER_SECRET
```

> **Hinweis zur Abwärtskompatibilität:** `GITHUB_TOKEN` und `BRIDGE_SECRET` werden vom Worker weiterhin als Legacy-Aliase unterstützt.

Worker lokal entwickeln oder deployen:

```bash
# Lokale Entwicklung
npx wrangler dev

# Auf Cloudflare deployen (nur Worker, ohne Build/Test/Release)
npx wrangler deploy
```

### 3. Userscript bauen (optional)

Das fertige Userscript liegt als `gemini-bridge.user.js` im Repository-Root. Falls du Änderungen am HUD vornehmen möchtest:

```bash
cd packages/userscript-hud
npm install
npm run build
```

### 4. Userscript im Browser installieren

1. Tampermonkey/Violentmonkey installieren
2. Öffne [`gemini-bridge.user.js`](./gemini-bridge.user.js) im Browser – Tampermonkey bietet direkt die Installation an
3. Nach der Installation öffne Gemini oder AI Studio und konfiguriere im HUD: Worker-URL, Worker-Secret, Owner/Repository und Branch

## Release / Deploy (kanonisch)

**Automatisierter GitHub-Actions-Release-Flow (empfohlen):** [`.github/workflows/release-and-deploy.yml`](./.github/workflows/release-and-deploy.yml) übernimmt bei Push/Merge auf `main` automatisch den Semver-Bump (gesteuert über Commit-Tags `[minor]`/`[major]`/`[patch]`/`[no-bump]`), Lockstep-Build (`shared/version.ts`, `gemini-bridge.user.js`, Edge Worker & Local CLI), die lokale Regressions-Suite sowie das Deployment des Cloudflare Edge Workers (`gemini-git-bridge`).

**Kanonischer lokaler Release-Pfad:** [`release-all.bat`](./release-all.bat) → [`scripts/deploy-all.mjs`](./scripts/deploy-all.mjs)

```bat
release-all.bat
```

Die lokale Pipeline führt in Reihenfolge aus: Userscript-Bump+Build (Lockstep-Versionen), Edge-Worker+Local-CLI-Build, lokale Regressionen, Deploy des Cloudflare Edge Workers (`gemini-git-bridge`), Live-Smoke inkl. Versionsparität, gezieltes `git add/commit/push` auf den aktuellen Branch. Bei Detached HEAD bricht die Pipeline vor dem Release ab.

**Deploy-only-Shortcut:** [`deploy-worker.bat`](./deploy-worker.bat) deployt nur den Cloudflare Edge Worker (`gemini-git-bridge`) ohne Build, Tests, Version-Bump oder Git-Operationen. Nur verwenden, wenn Build/Test/Artefakte bereits aktuell sind.

## Beta-Status

> **Dieses Projekt befindet sich im aktiven Beta-Stadium (v3.5.x).**  
> Multi-Part Repo-Mix, atomare GraphQL-Patches, Target-Branch-/Squash-Merge-Workflows und GitHub-Actions-CI-Checks sind im produktiven Alltagseinsatz; UI-/DOM-Anpassungen für Gemini und AI Studio sowie Breaking Changes bleiben vorbehalten. Feedback, Bug Reports und Verbesserungsvorschläge sind sehr willkommen – sende sie an [vijay.sikanda@gmail.com](mailto:vijay.sikanda@gmail.com) oder erstelle einfach ein [Issue](https://github.com/alexanderpeschkaGit/githubgeminibridge/issues).

## Lizenz

Dieses Projekt steht unter der [MIT-Lizenz](https://opensource.org/license/mit).
