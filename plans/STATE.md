# STATE.md – Projektstatus-Tracker (`cloudflare_orchestrator_Bridge`)

> **Verwendungszweck:** Single Source of Truth für den aktuellen Projektfortschritt.

> **Crash- & Quota-Recovery:** Bei Neustart eines Chats oder Subagenten zuerst diese Datei und die letzten 25 Zeilen von `plans/EXECUTION_LOG.md` sowie `plans/TEST_LOG.md` lesen!

## Aktuelle Phase
- **Aktive Stufe:** Version 0.80.23 gehärtet. Plan `1793701843711` (#exec) vollständig abgeschlossen (`PASS`). Geparkte `revision-pending` Patches bleiben nach Reload und `Apply All` persistent erhalten; DOM-Rendering-Reihenfolge korrigiert; Harvester mit `characterData` & RAF-Debouncing; toter `BranchNotFoundError`-Fallback in Patcher/CommitLegacy entfernt; TAR Byte-Accounting exakt; Windows-Batch-Skripte bereinigt; Regelwerk-Doku-Drift behoben.
- **Modell-Politik:** 3-Tier-Modellmatrix: Vorab-Gesamtplanung auf **Argon High / Medium (`pro`/`inherit`)**; Ausführung mit Flash-First: Tier 1 (`flash_lite` [1–3]), Tier 2 (`flash` [4–6]), Tier 3 (`pro` [7–10]).
- **Letztes Update:** 2026-11-03T12:12:00+01:00 — Plan `1793701843711` abgeschlossen, Version 0.80.23 validiert.

## Stufen-Fortschritt
- [x] **Stufe 0: Architektur, Schnittstellen (`shared/types.ts`) & Orchestrator-Design**
  - 3-Schichten-Modell, Hauptorchestrator + 3 Untertools und `shared/types.ts` verabschiedet.
  - Bestandsaufnahme abgeschlossen: `cf-gemini-git-bridge/` (`encoding.ts`, `github.ts`, `patch.ts`) und `gemini-bridge.user.js` werden integriert statt neu erfunden.
  - Crash-sicheres Logging (`plans/EXECUTION_LOG.md`, `plans/TEST_LOG.md`) und Token-Minimierung (`/delegate`, `/solve`, `/flash`) eingerichtet.
- [x] **Stufe 0.5a (Test-Subagent / `#flash`): Vorab-Test des bestehenden V1-Systems**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: TypeScript-Check (`tsc --noEmit`), Live-Worker Health-Check (`/health`) & lesender GraphQL-Verbindungstest (`/graphql`) ohne destruktive Änderungen. Dokumentation in `plans/TEST_LOG.md`.
- [x] **Stufe 0.5b (Merger-Subagent / `#flash`): Backup `_v1_backup/` & Monorepo-Portierung**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Sicherung von `cf-gemini-git-bridge/` und `gemini-bridge.user.js` nach `_v1_backup/`. Aufbau von `shared/types.ts`, `packages/edge-worker/` und `packages/userscript-hud/`. Portierung von `encoding.ts`, `github.ts` und `patch.ts` (inkl. `validateNoPlaceholders` Guardrail) auf die neuen Typen.
- [x] **Stufe 0.6 (Harness-Upgrade & `P1`-Konsolidierung): Root-`agents.md`, `.agents/rules/`, Skills & Smoke-Test-Suite**
  - Status: *ABGESCHLOSSEN (`PASS` / `PLAN_DONE`)*.
  - Ziel: `agents.md` im Root als führende Single Source of Truth inkl. verbindlicher **`P1` (1st Priority) für alle 6 Komponenten**, Modell-Politik, Planungs-/Ausführungs-Logging (`PLAN_START`/`PLAN_DONE`), `.agents/rules/*`, Skills und Smoke-Suite `scripts/patches_and_tests/worker-smoke.mjs` (`5/5 PASS`).
- [x] **Stufe 1 (Sub-Chat / `#delegate #flash`): Cloudflare Worker – Hauptorchestrator & Untertool A (`mixer.ts`)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `POST /api/mix` (1-Subrequest Tarball-Stream, Gzip-Decompress, 512-Byte-TAR-Parser mit PAX/USTAR, RAM-Filter `shouldSkipTarEntry`, XML-Output inkl. `<file_tree>` & 40-char `headOid` mit `getBranchHeadOid`-Fallback + `persistToGitHub`-Sync).
- [x] **Stufe 2 (Sub-Chat / `#delegate #solve #flash`): Cloudflare Worker – Untertool B (`patcher.ts` & `github.ts` Batch-Read)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `POST /api/patch` aufbauend auf `patcher.ts` (`applySearchReplace` + `validateNoPlaceholders` + `PreflightLinterHook`) und `github.ts` (`fetchMultipleFilesViaGraphQL`, Aggregation in `LinterError[]` ohne Fail-Fast, Idempotenz `NO_CHANGES_NEEDED`, atomarer Commit mit `expectedHeadOid` + 100 % Abwärtskompatibilität für `/push` & `/commit` + Smoke-Probes 6–7).
- [x] **Stufe 3 (Sub-Chat / `#delegate #solve #flash`): Tampermonkey Userscript – Shadow-DOM HUD (`packages/userscript-hud/`)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Trusted-Types-konformes Shadow-DOM-HUD (`#gemini-edge-hud-root`, `z-index: 2147483647`) auf `gemini.google.com` und `aistudio.google.com`, `GM_xmlhttpRequest` Client (`workerClient.ts`), `sanitizeNoGithubPat`-Storage (`storage.ts`), synthetischer File-Paste (`injector.ts`), V2-JSON + V1-Diff `MutationObserver` (`harvester.ts`), Bundler `build-userscript.mjs` nach `packages/userscript-hud/dist/gemini-bridge.user.js` und Sync zu Root `gemini-bridge.user.js`.
- [x] **Stufe 4 (Sub-Chat / `#delegate #solve #flash`): Cloudflare Worker – Untertool C (`linter.ts`) & Self-Healing Loop**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: AST-/Syntax-Prüfung (`stage: "OXC_SYNTAX"`) + Custom Rules (`forbidPatterns`, `requireExports`, `validateNoPlaceholders` als `stage: "CUSTOM_RULE"`) ohne Fail-Fast in `packages/edge-worker/src/modules/linter.ts`, Self-Healing Auto-Retry-Loop (`retryCount < 3`) in `packages/userscript-hud/src/services/selfHealing.ts` sowie E2E-Smoke-Probes 8–9 (`9/9 PASS`).
- [x] **Welle 4 (Sub-Chat / `#delegate #flash`): Funktionaler E2E-Runtime-Test, Dateigrößen-Audit & Lokaler Git-Checkpoint**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Erweiterung der Smoke-Suite um Probe 10 (`10/10 PASS`), Dateigrößen-Audit aller 15 TypeScript-Dateien, Userscript-Bundle Byte-Identitätsprüfung, Root `.gitignore` und lokaler Git-Checkpoint-Commit.
- [x] **Welle 5 (Sub-Chat / `#delegate #flash`): Pflicht-Dekomposition unter 500 Zeilen & Probe 10 Modularity-Enforcement**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Zerlegung von `linter.ts` (90 Z.) + `syntaxScanner.ts` (335 Z.), `patcher.ts` (366 Z.) + `patchInMemory.ts` (290 Z.) und `shadowHud.ts` (382 Z.) + `hudStylesAndDom.ts` (406 Z.) bei 100 % Export- und Verhaltensparität. Verschärfung von Probe 10 auf `overLimitZone.length === 0` (`10/10 PASS`). Alle 18 aktiven TypeScript-Quelldateien liegen ausnahmslos unter dem 500-Zeilen-Grenzwert!
- [x] **Kontext-Handoff, Komponenten-Zusammenspiel & Live-Deployment-Plan (`plans/00_*`, `01_*`, `02_*`)**
  - Status: *ABGESCHLOSSEN (`PLAN_DONE`)*.
  - Ziel: `agents.md` mit Progressive Disclosure + End-to-End Datenflüssen aktualisiert; `plans/00_STARTCHAT_ORCHESTRATOR.md`, `plans/01_PROJECT_REVIEW_AND_HANDOFF.md` und `plans/02_LIVE_DEPLOYMENT_AND_E2E_PLAN.md` erstellt.
- [x] **Stufe 5 (Subagent / `#delegate #flash`): Hybrides Routing (Local CLI `packages/local-cli/` vs. Edge-Worker GitHub-Webhook `packages/edge-worker/`)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `shared/hybridTypes.ts` Verträge (`ExecutionMode`, `HybridTaskInput`, `HybridTaskResult`, `HybridWorkerEnv`), `packages/local-cli/` (Pfad A: Node.js CLI mit `@google/genai` / REST Fallback, in-Memory-Preflight Validierung via `applyPatchesInMemory` + `runPreflightLinter` & Git-Commit), `packages/edge-worker/src/modules/webhookHandler.ts` & Route `POST /api/webhook/github` (Pfad B: Web Crypto HMAC-SHA256 Signatur-Prüfung, sofortiges `202 Accepted` & `ctx.waitUntil` async Workflow), Probe 11 in `worker-smoke.mjs` (`11/11 PASS`), 0 Node.js-Imports im Worker, 22/22 TypeScript-Dateien `< 500` Zeilen.
- [x] **Stufe 6 (#exec): RepoMix Atomic Chunking, Multi-Part Ingestion & Scoped Path Filtering**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `MixPart`-Vertrag in `shared/types.ts`, atomare Zerlegung in `packages/edge-worker/src/modules/mixChunker.ts`, TAR-Helper in `packages/edge-worker/src/utils/tarUtils.ts`, Multi-File-Paste im Userscript-HUD via `injectRepoMixParts`, `includePaths`-UI im HUD Drawer, Probe 12 verifiziert (`12/12 PASS`), 24/24 TypeScript-Dateien strikt `< 500` Zeilen.
- [x] **Stufe 6.1 (Flash-Subagent / `#flash`): RepoMix 85k Character Limit & Atomic File Partitioning**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `DEFAULT_MAX_CHUNK_CHARS = 85_000`, `HARD_GEMINI_CHAR_LIMIT = 100_000`, exakte Zeichen-Budgetierung in `mixChunker.ts`, atomare Trennung ohne Filesplits, hierarchischer Filetree, Skip-Marker, HUD `maxChunkCharsInput`, Probe 12 verifiziert (`12/12 PASS`).
- [x] **Stufe 6.2 (Flash-Subagent / `#flash #solve`): Gemini Web .txt Migration, 10-Parts Guardrail & .repomixignore.cf Support**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Umstellung auf `.txt` und MIME `text/plain` (`mixChunker.ts`, `injector.ts`), `MAX_GEMINI_PARTS = 10` Guardrail, Python-Umgebungs-Ignorierlisten und dynamische Auswertung von `.repomixignore.cf` / `.repomixignore` in `mixer.ts` via `tarUtils.ts`. Rebuild von `gemini-bridge.user.js` und Smoke-Suite 12/12.
- [x] **Stufe 6.3 (Flash-Subagent / `#flash #solve`): Userscript HUD "Apply All" & "Clear Queue" (Sequential Fail-Fast)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Queue-Header mit "⚡ Apply All" und "🗑️ Clear" in `hudStylesAndDom.ts`, FIFO-Umkehrung `[...state.harvestedPatches].reverse()`, sequenzielle Ausführung mit Fail-Fast und Head-OID-Fortschreibung in `shadowHud.ts`, Auto-Pruning erfolgreicher Patches, Rebuild `gemini-bridge.user.js` und Einhaltung `< 500` Zeilen.
- [x] **Stufe 6.4 (Option A / Direkt-Harmonisierung): Verfassungs-, Regelwerks- & Skill-Harmonisierung**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Bereinigung verwaister Flat-Files in `.agents/skills/`; Schließung toter Links durch Erstellung von `.agents/rules/multi-ide-setup.md`; Synchronisation von `orchestrator-protocol.md` (3-Tier-Matrix), `edge-worker-architecture.md` (Stage 6.2 `.txt`-MIME & 10-Parts) und `userscript-shadow-hud.md` (Stage 6.3 FIFO Fail-Fast Queue); Harmonisierung von `AGENTS.md` (3 Pakete, Multi-Part Ingestion, Queue, `< 500` Zeilen). Verifikation mit 12/12 Smoke Probes, CLI- & Worker-Tests.
- [x] **Stufe 6.5 (Flash-Subagent / `#flash #exec`): Volatile Files Detection & Recent Commits in RepoMix**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `includeRecentCommits` & `recentCommitsCount` in `shared/types.ts` (`MixRequest` & `MixResponse.stats`); neues Modul `packages/edge-worker/src/modules/recentCommits.ts` (paralleler GitHub REST Fetch für bis zu 5 Commits, Volatile-Files Aggregation nach Touch-Count/Aktualität, XML-Generierung); Integration in `mixChunker.ts` (dynamischer Part 1 Overhead & Budget-Absicherung) und `mixer.ts`; Userscript HUD Checkbox `🕒 Volatile Dateien & Letzte Commits` & Rebuild `gemini-bridge.user.js`; Erweiterung Smoke-Suite um Probe 13 (`13/13 PASS`), Probe 10 verifiziert (0/25 Dateien >= 500 Zeilen).
- [x] **Stufe 7 (Flash-Subagent / `#flash #exec`): Target Branch Support & Atomic Branch Creation**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `targetBranch` & `createBranchIfNeeded` in `WorkerPatchRequest`, `targetBranch`, `createdBranch` und `pullRequestUrl` in `WorkerPatchResponse`; GraphQL `createRef` & REST Fallback in `packages/edge-worker/src/utils/github.ts` (`createBranchRef`); Concurrency Check auf Basisbranch und atomare Abspaltung an `expectedHeadOid` in `patcher.ts`; Userscript HUD UI Input `Target Branch (optional)` & Status-PR-Links; Userscript Rebuild; Regelwerks-Sync; Einhaltung Dateigrößen-Gesetz (25/25 Quelldateien < 500 Zeilen) und Smoke-Suite 13/13 PASS.
- [x] **Stufe 7.1 (PRO Step 2): Safe Existing Target Branches & FIFO Target OID Lifecycle**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Source-Frische erhalten; bestehende Zielbranches per exakt gelesener Target-Commit-OID patchen und atomar gegen diese Revision committen; nur eindeutigen Branch-Not-Found als fehlend behandeln; konkurrierende Ref-Erstellung auflösen; Source- und Target-OIDs im HUD getrennt fortschreiben; funktionale Worker-/HUD-Regressionen, 14/14 Smoke-Probes und Bundle-Identität verifizieren.
- [x] **Stufe 7.2 (Review-Fix-Welle Steps 1–5): Konsolidiertes Regressions-Gate, Dokumentations-Drift & Protokoll-Sync**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Die vier Review-Fixes (V2-Payload-Schema, sichere bestehende Target-Branches mit getrennten Source-/Target-OIDs, Recent-Commits strikt opt-in mit einmaliger Migration, gedeckelte Metadaten + absoluter 100k-Part-Deckel) plus CLI- und Webhook-Suiten in einem einzigen Runner (`scripts/patches_and_tests/run-regressions.mjs`) mit wahrheitsgemäßem Aggregat-Exit bündeln; Live-Smoke bleibt explizit (`--include-smoke`) außerhalb des Default-Gates. Dokumentations-Drift in `agents.md`, `edge-worker-architecture.md` und `REPOMIX_INSTRUCTIONS.md` (legacy V2-Schema) geschlossen. Verifikation: Runner 6/6 lokal, 7/7 mit Live-Smoke, Negative-Pfad Exit 1, Type-Checks PASS, 28/28 TS-Dateien < 500 Zeilen, Bundle-Identität, `git diff --check` PASS.
- [x] **Stufe 7.3 (Harvester-Dedupe): Content-Signature-Patch-IDs & Single-Emission-Garantie**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: Doppelte Queue-Einträge bei `⚡ Apply All` beseitigen. Neues Modul `packages/userscript-hud/src/services/patchIdentity.ts` (`canonicalize`, `computePatchSignature`, `createStablePatchId`); `harvester.ts` nutzt inhaltsabgeleitete IDs, scoppt Button-/Header-Lookup auf den eigenen Codeblock, emittiert erst nach angehängtem `.ggb-inline-btn`; `shadowHud.addHarvestedPatch` verwirft Dubletten über `id` oder Signatur. Queue-Logik nach `packages/userscript-hud/src/services/patchQueue.ts` dekomponiert (`shadowHud.ts` 505 → 495 Zeilen, Dateigrößen-Gesetz eingehalten). Neue Regression `scripts/patches_and_tests/test-harvest-dedupe.mjs` (inkl. gemeinsamem `harvester-modules.mjs`-Loader, Queue-Dedupe/FIFO/Fail-Fast) im Aggregat-Gate (7/7), Type-Checks und Bundle-Identität grün, Regelwerk (`userscript-shadow-hud.md`, `agents.md`) synchronisiert.
- [x] **Stufe 7.4 (Bugfix): Repo-/Branch-Scope für persistierte Snapshot-OIDs (`GIT_CONFLICT`-False-Positives)**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Anlass: Reale Iteration meldete `GIT_CONFLICT: Expected HEAD "639fb9e…" but branch "main" is at "7151026…"`, obwohl der User nichts committet hatte. Ursache: `head_oid` lag repo-agnostisch im Storage. `639fb9e` ist `main` von `sikanda_projectinart_11`, `7151026` ist `main` von `sikanda_projectinart_11-on-main` — nach einem Repo-Wechsel im HUD wurde die Fremd-OID als `expectedHeadOid` gesendet. Die Frische-Prüfung selbst war korrekt und bleibt unverändert scharf.
  - Ziel: `buildOidScope`/`resolvePatchOidState` in `patchOidState.ts`, neues Modul `services/patchOidStore.ts` (`loadPatchOidState`, `setSourceHeadOid`, `applyPatchResponseOids`, `clearPatchOidState`, `clearTargetOidState`), HUD-Hydration nur bei passendem Scope, OID-Reset bei Repo-/Branch-Wechsel, Scope-Hinweis in der `GIT_CONFLICT`-Statuszeile, Entfall des stillen `/push`-Fallbacks (ohne Snapshot-OID wird nie committet), Userscript `2.0.3`; `shadowHud.ts` 497 → 474 Zeilen (Dateigrößen-Gesetz). Neue Regression `scripts/patches_and_tests/test-hud-oid-scope.mjs` im Aggregat-Gate (8/8).
- [x] **Stufe 7.5 (Bugfix + Modularisierung): Live-HEAD-Recovery statt „Load Repo Mix“-Dead-End**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Anlass: Nach dem Tampermonkey-Defekt (`injected: env: missing script "<uuid>"` — korrupter Script-Quelltext, Script lief nie) und der Neuinstallation war der GM-Storage leer. Ein Klick auf `🚀 Push via Bridge` endete reproduzierbar mit `❌ Patch error: No repo mix snapshot for alexanderpeschkaGit/sikanda_projectinart_11-on-main@preview …` — der Patch konnte nur nach einem kompletten Repo-Mix angewendet werden.
  - Ziel: `workerClient.ts` erhält `parseRepoSlug`, `buildBranchHeadRequestBody`, `extractBranchHeadOid` und `requestBranchHead` (1 GraphQL-Call über den bestehenden authentifizierten V1-`/graphql`-Proxy, kein Worker-Deploy nötig). `handleApplyPatch` löst bei fehlender Snapshot-OID live den Source-HEAD auf, persistiert ihn gescopt via `setSourceHeadOid` und committet mit diesem `expectedHeadOid`; die Statuszeile nennt den ermittelten OID. Scheitert die Auflösung, bleibt der „Load Repo Mix“-Hinweis **inklusive** des konkreten Grundes. Die Invariante „kein Commit ohne validierten OID“ bleibt erhalten (weiterhin kein `/push`-Fallback).
  - Modularisierung: Die Config-Form-Handler (Repo, Branch, Target Branch, Include Paths, Max Chunk Chars, Secret, Auto-Pilot, Recent Commits) zogen nach `packages/userscript-hud/src/ui/hudConfigBindings.ts` (`bindHudConfigInputs`), weil `shadowHud.ts` sonst 520 Zeilen überschritten hätte (`shadowHud.ts` → 443 Zeilen, `hudConfigBindings.ts` → 103 Zeilen, Dateigrößen-Gesetz eingehalten).
  - Verifikation: `tsc --noEmit` (HUD) `PASS`; `test-hud-oid-scope.mjs` um `parseRepoSlug`/`buildBranchHeadRequestBody`/`extractBranchHeadOid` und einen `requestBranchHead`-Fetch-Stub (Erfolg + Branch-Not-Found) erweitert: `PASS`; Browser-E2E mit GM-Stubs (frischer Storage, Repo `…-on-main`, `preview`, Target `bridge`): `/graphql` liefert den HEAD, `/api/patch` erhält ihn als `expectedHeadOid`, Status `✅ Committed to bridge`, Source-OID bleibt unverändert, Target-OID + `target_head_branch=bridge` persistiert; Negativpfad (`ref: null`) zeigt Fehler inkl. Grund und behält den Patch in der Queue. `run-regressions.mjs --include-smoke`: `PASS` (10/10). Userscript `2.0.6`, Bundle neu gebaut.
- [x] **Plan 09 (`pro`/`inherit`): Account-Switch-Buttons & Owner-Erkennung mit Fremd-Owner-Patch-Guard**
  - Status: *ABGESCHLOSSEN (`PLAN_DONE`, `PASS`)*.
  - Ziel: Ein-Klick-Wechsel zwischen Account 1 (`alexanderpeschkaGit`) und Account 2 (`vijaysikanda`) im HUD plus Owner-Erkennung aus dem Repo-Feld; fremde Owner werden gewarnt, öffentliche Fremd-Repos bleiben mix-bar, Patches auf Fremd-Owner werden im HUD vor dem Senden blockiert (kein Netzwerk-Call).
  - Umsetzung: `owner` in `HudConfig`; `storage.ts` mit `active_profile` + `account1_*`/`account2_*`-Profil-Keys, einmaliger Migration `account_profiles_migration_v1` (Account-1-Seeds aus Legacy-Flat-Keys, Account-1-Owner aus migriertem `owner_repo` = `alexanderpeschkaGit`, Account-2-Owner = `vijaysikanda`), profil-first `loadHudConfig` **ohne** Account-2-Fallback auf Account-1-Werte; NEU `services/accountProfiles.ts` (`switchAccountProfile(WithRepo)` [typed_wins], `classifyRepoOwner`, `ownerOfRepo`) und `ui/hudAccountSwitch.ts` (`bindAccountSwitch`, `refreshAccountHint`); `hudDomTree.ts`/`hudStylesAndDom.ts` (Owner-Feld, `👤 Account 1/2`-Buttons, `.hud-account-hint`); `shadowHud.ts` (Binding + Fremd-Owner-Patch-Guard); `hudConfigBindings.ts` (Owner-Feld-Binding). NEU Regression `test-account-profiles.mjs` (7/7) im Aggregat-Gate.
  - Verifikation: HUD `tsc --noEmit` PASS; `run-regressions.mjs` 13/13; `worker-smoke.mjs` 14/14 (Probe 10: 38 TS-Dateien, 0 ≥ 500 Zeilen, Bundle byte-identisch); Userscript `2.0.13` (Account-Buttons + Owner-Feld im Bundle); kein `github_pat_`-Literal in HUD-Quellen (nur PAT_REGEX-Guardrail); kein `ui/`-Import in `accountProfiles.ts`; Edge-Worker/Wrangler/Secrets unverändert. Lokaler Checkpoint-Commit, **nicht gepusht**.
- [x] **Stufe 7.6 (Flash / #exec all): Holistic All-Snippet Preflight Audit, Dry-Run Check All, and Importable Markdown/JSON Self-Healing Loop (`plan-20261031022800-ydom`)**
  - Status: *ABGESCHLOSSEN (`PASS`, `PLAN_DONE`)*.
  - Ziel: `WorkerPatchRequest.dryRun?: boolean` & `WorkerPatchResponse['status']: "VALIDATED"`; `packages/edge-worker/src/modules/patcher.ts` validiert Pfade, Frische, GraphQL-Blobs und Preflight-Linter ohne Branch-Ref-Erstellung oder GitHub-Commit; `packages/userscript-hud/src/services/patchQueue.ts` führt `partitionQueueForHolisticCheck` ein (aggregiert alle Snippets ohne window.prompt non-fail-fast und trennt fehlende Pfade in `localErrors`); `harvester.ts` unterstützt Markdown-fenced V2 JSON und Multi-File Legacy Diffs; `selfHealing.ts` bettet `targetFiles`, Ankerkontext-Schutz und direkt importierbare Markdown/JSON-Vorgaben ein; Userscript HUD erhält `🔍 Check All` & `runHolisticQueuePatch` mit automatischer Queue-Ersetzung von `superseded` Snippets bei neuem Fix-Harvest.
  - Verifikation: Lockstep Version 0.80.2, Typechecks PASS (0 Fehler), 16/16 Regressionen (17/17 mit Live-Smoke), 14/14 Smoke Probes (Probe 10: 0 Dateien >= 500 Zeilen), `git diff --check` PASS (0 whitespace / 0 conflict markers).
- [x] **Plan 1793632005087 (#exec wave): Repo-History Dedup & Reload-Banner**
  - Status: *ABGESCHLOSSEN (`PASS`)*.
  - Ziel: `loadRepoHistory()` dedupliziert konsistent nach `repoKey`, `normalizeEntry` extrahiert pure Repo-Slugs, `updateChecker.ts` führt `last_executed_version`-Tracking, `updateBanner.ts` zeigt persistenten "Hit reload to use the updated interface"-Banner mit Reload-Button, `shadowHud.ts` & `hudStylesAndDom.ts` integriert; Release 0.80.23 gebündelt.

- [ ] **Plan 10 / Stufe 7.7 (`plan-20261031115357-loqu`): Destination Branch Staleness Check & Harvester Hardening**
  - Status: *ABGELÖST durch `plan-20261031131400-rv01`* nach Review; den alten Entwurf nicht ausführen.
- [ ] **Revised Plan (`plan-20261031131400-rv01`): Snapshot-Safe Target Staleness & Harvester Streaming Hardening**
  - Status: *GEPLANT (`PLAN_DONE`, `QUEUED` in `.tmp/plan-registry.json`)*.
  - Ziel: Bestehende Zielbranches anhand der aufgelösten Commit-OIDs vergleichen; `TARGET_BRANCH_STALE` vor Blob-Read/Mutation melden; V2-Envelope-Streaming von gültigen JSON-Dateipatches unterscheiden; CharacterData-Änderungen erneut scannen; HUD und Webhook-Status verständlich darstellen.

## Offene Entscheidungen / Blocker
- **Retest-Status (2026-10-21):** E2E-Retest nach dem OID-Scope-Fix ist auf dem **Worker-/GitHub-Pfad abgeschlossen**. Branch `bridge` wurde vom Worker aus `alexanderpeschkaGit/sikanda_projectinart_11-on-main@preview` (`65dbd85…`) erzeugt; Commit `e98e02c003b245a6d713dea7a46f8787d783bb40` enthaelt genau eine Datei (`src/store/portfolioFetchActions.ts`, +7/-0). `preview` (`65dbd85…`), `main` (`7151026…`) und `sikanda_projectinart_11` (`639fb9e…`) sind unveraendert. Mit korrekt gescopeter Snapshot-OID tritt **kein** `GIT_CONFLICT` mehr auf; ein Payload mit veraltetem Anker wird deterministisch als `PREFLIGHT_FAILED`/`SEARCH_REPLACE` abgelehnt.
- **Offen (HUD-UI):** Tampermonkey-Nachweis, `🔄 Snapshot OID reset` nach Repo-/Branch-Wechsel, Badge `65dbd85…` nach „Load Repo Mix“, Inline-`⚡`-Queue + `⚡ Apply All` und die HUD-seitigen Invarianten 1/5/6 sind noch nicht im echten Browser nachgewiesen (Automations-Browser ohne Extension und ohne Google-Session).
