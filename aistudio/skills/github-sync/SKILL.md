# AI Studio GitHub Sync & Parity Check (`#sync-check`, `#parity-check`, `#sync-github`, `#gh-sync`, `#sync-main`)

Rein AI-Studio-spezifischer Workflow mit **zwei strikt getrennten Modi** zum Abgleich mit GitHub `main` und für große Updates aus No-Git-AI-Studio-Sandboxes.
Alle Shell-Befehle strikt **sequentiell** ausführen (kein `&&`, kein `;`). Niemals AI Studios **Export to GitHub / Force Push** auf `main` verwenden.

---

## Modus 1 — Read-Only Stand-Abgleich (`#sync-check`, `#parity-check`)

> **Strikter Read-Only-Modus:** Keine Dateiänderungen, keine Fixes und kein Erzeugen von Artefakten ohne explizite User-Freigabe.

### Schritt 1: Workspace-Baseline lesen, HUD-Anweisung ausgeben & warten
1. Lies im Workspace zuerst:
   - `shared/version.ts` (aktuelle AI-Studio-`BRIDGE_VERSION` notieren)
   - `.bridge.json` (`defaultBranch`, `forbiddenMergePaths`)
   - `.repomixignore` (bewusst aus RepoMix ausgeblendete Overlay-Pfade wie `aistudio/**`)
2. Gib dem User die exakten **Bridge-HUD-Einstellungen** für beide Varianten aus:
   - **Variante A — Schnell-Check (z. B. nach PR-Merge, minimaler Kontext):**
     - **Branch:** `main`
     - **Only last N commits:** aktivieren, z. B. `5`
     - **Include files:** `shared/version.ts, package.json, .gitignore, .bridge.json, .repomixignore`
     - **Wichtig:** `Only files` **NICHT** aktivieren, damit Recent Commits und `<file_tree>` im Output enthalten sind.
   - **Variante B — Voll-Abgleich (gesamter Quellcode):**
     - **Branch:** `main`
     - Standard-RepoMix **ohne** Commit-Filter (mit `.repomixignore`; bei Multi-Part-Output alle `repo-mix`-Teile hochladen).
3. **STOPPE** und warte auf den Upload der `repo-mix`-Datei(en) durch den User (AI Studio legt Uploads unter `public/assets/aistudio/` ab).

### Schritt 2: Automatisierter Read-Only-Vergleich per Node-Skript
Sobald die Upload-Datei(en) unter `public/assets/aistudio/` vorliegen, führe folgendes **Read-Only-Node-Skript** aus (normalisiert Zeilenenden auf LF `\n`, unterstützt CDATA und Multi-Part-RepoMix):

```bash
node -e '
const fs = require("fs");
const path = require("path");

const uploadDir = "public/assets/aistudio";
if (!fs.existsSync(uploadDir)) {
  console.error("FEHLER: public/assets/aistudio/ nicht gefunden. Bitte zuerst RepoMix hochladen.");
  process.exit(1);
}
const mixFiles = fs.readdirSync(uploadDir)
  .filter((f) => /\.(txt|xml|md)$/i.test(f))
  .sort()
  .map((f) => path.join(uploadDir, f));
if (mixFiles.length === 0) {
  console.error("FEHLER: Keine RepoMix-Datei in public/assets/aistudio/ gefunden.");
  process.exit(1);
}

const normLf = (s) => s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const unescapeXml = (s) => s
  .replace(/&quot;/g, "\"")
  .replace(/&apos;/g, "\x27")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&");
const extractVersion = (s) => {
  const m = /BRIDGE_VERSION\s*=\s*["\x27]([^"\x27]+)["\x27]/.exec(s || "");
  return m ? m[1] : null;
};
const cmpSemver = (a, b) => {
  if (!a || !b) return 0;
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
};

const treePaths = new Set();
const mixContent = new Map();
let repoHeader = "";
let hasFileTree = false;
let treeTruncated = false;

for (const mf of mixFiles) {
  const raw = fs.readFileSync(mf, "utf8");
  const hdr = /<repository\b[^>]*>/.exec(raw);
  if (hdr && !repoHeader) repoHeader = hdr[0];

  const treeRe = /<file_tree>([\s\S]*?)<\/file_tree>/g;
  let tm;
  while ((tm = treeRe.exec(raw))) {
    hasFileTree = true;
    for (const line of tm[1].split(/\r?\n/)) {
      const p = line.trim().replace(/\\/g, "/");
      if (!p) continue;
      if (p.startsWith("...")) {
        treeTruncated = true;
        continue;
      }
      treePaths.add(p);
    }
  }

  const filesBlocks = raw.match(/<files>[\s\S]*?<\/files>/g) || [];
  for (const blk of filesBlocks) {
    const fileRe = /<file\s+path="([^"]+)">([\s\S]*?)<\/file>/g;
    let fm;
    while ((fm = fileRe.exec(blk))) {
      const rel = unescapeXml(fm[1]).replace(/\\/g, "/");
      let body = fm[2];
      if (body.startsWith("<![CDATA[") && body.endsWith("]]>")) {
        body = body.slice(9, -3).replace(/\]\]\]\]><!\[CDATA\[>/g, "]]>");
      }
      mixContent.set(rel, normLf(body));
      treePaths.add(rel);
    }
  }
}

const isSecretPath = (rel) => {
  const base = path.basename(rel);
  if (base === ".env.example") return false;
  return base === ".env" || base.startsWith(".env.") || base === ".dev.vars" || base.startsWith(".dev.vars.");
};
const isExpectedAiStudio = (rel) => (
  rel === "server.mjs" ||
  rel.endsWith("/server.mjs") ||
  rel === "package.json" ||
  rel === "bun.lock" ||
  rel === "scripts/hud-preview-entry.mjs" ||
  rel.startsWith("scripts/dev-server") ||
  rel.startsWith("public/assets/aistudio/") ||
  rel.startsWith(".aistudio/") ||
  rel.startsWith("dist/") ||
  rel.includes("/dist/") ||
  rel.endsWith(".user.js") ||
  rel.endsWith(".user.js.map") ||
  isSecretPath(rel)
);
const isTempArtifact = (rel) => rel === "output.md" || rel.endsWith(".zip");
const isRepomixIgnored = (rel) => (
  rel.startsWith("aistudio/") ||
  rel.startsWith(".aistudio/") ||
  rel.startsWith("public/assets/aistudio/")
);

const SKIP_DIRS = new Set([
  ".git", "node_modules", ".wrangler", ".worker", ".tmp",
  ".playwright-cli", "coverage", ".nyc_output", ".cache", ".turbo",
  "repomix-output", "playwright-report", "test-results"
]);

const workspaceFiles = new Set();
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(".", full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith("repomix_")) continue;
      walk(full);
    } else {
      workspaceFiles.add(rel);
    }
  }
};
walk(".");

const identical = [];
const expectedDrift = [];
const realDrift = [];
const onlyOnMain = [];
const onlyInAiStudio = [];
const repomixOverlay = [];

for (const [rel, mainBody] of [...mixContent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (isSecretPath(rel)) {
    expectedDrift.push(`${rel} (lokale Secret-Datei, nicht gelesen)`);
    continue;
  }
  if (!workspaceFiles.has(rel)) {
    if (isExpectedAiStudio(rel)) expectedDrift.push(`${rel} (fehlt lokal, erwartet)`);
    else onlyOnMain.push(rel);
    continue;
  }
  const localBody = normLf(fs.readFileSync(rel, "utf8"));
  if (localBody === mainBody) {
    identical.push(rel);
  } else if (isExpectedAiStudio(rel)) {
    expectedDrift.push(`${rel} (Inhalt abweichend, AI-Studio-Scaffolding)`);
  } else if (rel === "shared/version.ts") {
    const vMain = extractVersion(mainBody);
    const vLocal = extractVersion(localBody);
    const cmp = cmpSemver(vMain, vLocal);
    const note = cmp > 0
      ? `main (${vMain}) > AI Studio (${vLocal}) — main ist neuer`
      : cmp < 0
        ? `AI Studio (${vLocal}) > main (${vMain}) — AI Studio ist neuer`
        : `gleiche Version (${vLocal}), Dateiinhalt weicht ab`;
    realDrift.push(`${rel} [${note}]`);
  } else {
    realDrift.push(rel);
  }
}

for (const rel of [...treePaths].sort()) {
  if (mixContent.has(rel)) continue;
  if (!workspaceFiles.has(rel)) {
    if (isExpectedAiStudio(rel)) expectedDrift.push(`${rel} (nur im main-file_tree, erwartet)`);
    else onlyOnMain.push(`${rel} (via <file_tree>)`);
  }
}

for (const rel of [...workspaceFiles].sort()) {
  if (treePaths.has(rel)) continue;
  if (isTempArtifact(rel)) {
    onlyInAiStudio.push(`${rel} [temporäres Artefakt]`);
  } else if (isExpectedAiStudio(rel)) {
    expectedDrift.push(`${rel} (nur in AI Studio, erwartet)`);
  } else if (isRepomixIgnored(rel)) {
    repomixOverlay.push(rel);
  } else if (hasFileTree) {
    onlyInAiStudio.push(rel);
  }
}

console.log(`RepoMix-Quellen: ${mixFiles.join(", ")}`);
if (repoHeader) console.log(`Header: ${repoHeader}`);
console.log(`Verglichene Dateiinhalte: ${mixContent.size} | <file_tree>-Pfade: ${treePaths.size} (${hasFileTree ? (treeTruncated ? "Tree gekürzt" : "vollständiger Tree") : "kein <file_tree> enthalten"})\n`);

console.log(`1. Identisch: ${identical.length}`);
console.log(`2. Erwartete AI-Studio-Abweichungen: ${expectedDrift.length}`);
for (const x of expectedDrift) console.log(`   - ${x}`);
console.log(`3. Echte inhaltliche Abweichungen: ${realDrift.length}`);
for (const x of realDrift) console.log(`   - ${x}`);
console.log(`4. Nur auf GitHub main: ${onlyOnMain.length}`);
for (const x of onlyOnMain) console.log(`   - ${x}`);
console.log(`5. Nur in AI Studio: ${onlyInAiStudio.length}`);
for (const x of onlyInAiStudio) console.log(`   - ${x}`);
if (repomixOverlay.length > 0) {
  console.log(`\nHinweis (.repomixignore-Overlay, nicht im RepoMix enthalten): ${repomixOverlay.length} Dateien unter aistudio/`);
}

const unsyncedNonTemp = onlyInAiStudio.filter((x) => !x.includes("[temporäres Artefakt]"));
const drift = realDrift.length > 0 || onlyOnMain.length > 0 || unsyncedNonTemp.length > 0;
console.log(`\nFAZIT: ${drift ? "DRIFT DETECTED" : "IN SYNC"}`);
'
```

### Schritt 3: Bericht, Empfehlung & Hygiene-Hinweis
1. Präsentiere das Ergebnis exakt in den **5 Kategorien**:
   1. **Identisch** (Anzahl)
   2. **Erwartete AI-Studio-Abweichungen** (`.bridge.json` `forbiddenMergePaths`: `server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, Root-`package.json`, `public/assets/aistudio/`, `.aistudio/`, `bun.lock`, `dist/`, `*.user.js`, `*.zip`)
   3. **Echte inhaltliche Abweichungen** (inkl. `shared/version.ts` mit konkretem Hinweis, ob `main` oder AI Studio neuer ist)
   4. **Nur auf GitHub `main`** (fehlt im AI-Studio-Workspace)
   5. **Nur in AI Studio** (ungesyncte neue Dateien oder temporäre Artefakte wie `output.md` / `*.zip`)
2. Gib ein klares Fazit aus: **`IN SYNC`** oder **`DRIFT DETECTED`**.
3. Empfiehl den passenden nächsten Schritt:
   - Kleine Abweichung (`<= ~10` Dateien): `#patch` / `#update` via Bridge HUD.
   - Große Abweichung / viele neue Dateien: `#sync-github` (Modus 2 — Clean-ZIP + lokaler Feature-Branch + PR).
   - `main` ist neuer (z. B. `shared/version.ts` oder Hotfix auf `main`): User fragen, ob AI Studio gezielt nachgezogen werden soll.
4. **Hygiene-Erinnerung:** Erinnere den User daran, **`public/assets/aistudio/`** nach dem Check wieder zu löschen, damit keine RepoMix-Uploads im Workspace verbleiben.

---

## Modus 2 — Großes Update von AI Studio nach GitHub (`#sync-github`, `#gh-sync`, `#sync-main`)

> **Option A (einziger erlaubter Pfad für große Updates):** Clean-ZIP → lokaler Feature-Branch → Pull Request → **Squash & Merge** auf `main`. Niemals AI Studio Force Push verwenden.

### Schritt 1: Vorab-Prüfung (Version, Löschungen & `.gitignore`)
Falls ein `main`-Snapshot vorliegt (aus Modus 1 oder aktuellem RepoMix):
1. **Versionsschutz für `shared/version.ts`:**
   - Prüfe `BRIDGE_VERSION` in `shared/version.ts` gegen `main`.
   - Schließe `shared/version.ts` aus dem Clean-ZIP aus, wenn `main` neuer ist **oder** wenn GitHub Actions (`release-and-deploy.yml`) automatisch bumpen soll (Standard in `zip-clean/SKILL.md`).
2. **Gelöschte Dateien identifizieren:**
   - Ein ZIP-Entpacken überschreibt/ergänzt nur Dateien, löscht aber keine auf `main` verbliebenen Dateien.
   - Liste alle Dateien aus Kategorie 4 (bewusst in AI Studio entfernt) als explizite `git rm <pfad>`-Befehle für den lokalen Schritt auf.
3. **`.gitignore`-Änderungen an getrackten Dateien identifizieren:**
   - Falls `dist/`, `gemini-bridge.user.js` oder andere neu ignorierte Pfade noch auf `main` getrackt sind, gib den einmaligen `git rm --cached --ignore-unmatch ...`-Befehl aus.

### Schritt 2: Sequentielle Qualitäts-Gates vor Export
Führe alle 4 Gates **strikt sequentiell** (ohne `&&` oder `;`) aus — alle müssen grün sein, bevor ein Clean-ZIP erzeugt wird:
1. `npm run lint`
2. `npm run build`
3. `npm run test:smoke`
4. `npm test`

### Schritt 3: Clean-ZIP erzeugen & Pflicht-Audit
1. **Archive-Erzeugung delegieren (keine Skript-Duplizierung):**
   - Erzeuge `githubgeminibridge_sync_clean.zip` exakt nach **`aistudio/skills/zip-clean/SKILL.md`** (`python3` mit `zipfile` + allen Ausschlüssen aus `.bridge.json` & `zip-clean/SKILL.md`; beachte den Versionsschutz für `shared/version.ts` aus Schritt 1).
2. **Zwingendes Audit-Skript ausführen (muss Exit-Code `0` liefern):**

```bash
python3 -c '
import fnmatch, os, sys, zipfile

ZIP_PATH = "githubgeminibridge_sync_clean.zip"
if not os.path.exists(ZIP_PATH):
    print(f"FEHLER: {ZIP_PATH} fehlt")
    sys.exit(1)

REQUIRED_EXACT = {".bridge.json", ".repomixignore"}
REQUIRED_PREFIXES = (".github/workflows/", "packages/", "shared/", "scripts/")
FORBIDDEN_EXACT = {
    "package.json", "server.mjs", "scripts/hud-preview-entry.mjs",
    "bun.lock", "output.md", "shared/version.ts",
}
FORBIDDEN_PREFIXES = (
    ".git/", ".aistudio/", "node_modules/", "dist/", "public/assets/aistudio/",
    "scripts/dev-server", ".wrangler/", ".worker/", ".tmp/", ".playwright-cli/",
    "repomix-output/", "repomix_",
)
FORBIDDEN_GLOBS = (
    ".env", ".env.*", ".dev.vars", ".dev.vars.*",
    "*.user.js", "*.user.js.map", "*.zip", "*.pem", "*.key", "*.log",
    "*/node_modules/*", "*/dist/*", "*/server.mjs",
)

with zipfile.ZipFile(ZIP_PATH, "r") as zf:
    bad = zf.testzip()
    if bad is not None:
        print(f"FEHLER: Defekter ZIP-Eintrag: {bad}")
        sys.exit(1)
    names = zf.namelist()

forbidden_hits = []
for n in names:
    base = os.path.basename(n)
    if base == ".env.example":
        continue
    if (
        n in FORBIDDEN_EXACT
        or any(n.startswith(p) for p in FORBIDDEN_PREFIXES)
        or any(fnmatch.fnmatch(n, g) or fnmatch.fnmatch(base, g) for g in FORBIDDEN_GLOBS)
    ):
        forbidden_hits.append(n)

missing_exact = sorted(r for r in REQUIRED_EXACT if r not in names)
missing_prefixes = [p for p in REQUIRED_PREFIXES if not any(n.startswith(p) for n in names)]

print(f"Audit: {len(names)} Dateien, testzip()=OK, verbotene Treffer={len(forbidden_hits)}")
if forbidden_hits:
    print("VERBOTENE TREFFER:", forbidden_hits[:20])
if missing_exact or missing_prefixes:
    print("FEHLENDE PFLICHTDATEIEN/-ORDNER:", missing_exact + missing_prefixes)
if forbidden_hits or missing_exact or missing_prefixes:
    sys.exit(1)
print("AUDIT PASSED")
'
```

*(Falls `shared/version.ts` nach expliziter User-Entscheidung bewusst mitgesynct werden soll, nur dann aus `FORBIDDEN_EXACT` entfernen und dies im Bericht transparent vermerken.)*

### Schritt 4: Copy-Paste-Anleitung für lokalen Git-Sync ausgeben
Gib dem User nach bestandenem Audit die vollständige Anleitung zum Herunterladen von `githubgeminibridge_sync_clean.zip` und lokalen Synchronisieren aus (**Windows PowerShell als Standard** + **Bash-Alternative**):

#### Windows PowerShell (Standard)
```powershell
git fetch origin
git checkout -B feat/aistudio-sync origin/main
Expand-Archive -Path "$HOME\Downloads\githubgeminibridge_sync_clean.zip" -DestinationPath "." -Force
```

#### Bash / macOS / Linux (Alternative)
```bash
git fetch origin
git checkout -B feat/aistudio-sync origin/main
unzip -o "$HOME/Downloads/githubgeminibridge_sync_clean.zip" -d "."
```

#### Optional (nur falls in Schritt 1 identifiziert)
- Gelöschte Dateien entfernen: `git rm <pfad-1> <pfad-2>`
- Neu in `.gitignore` aufgenommene, aber noch auf `main` getrackte Artefakte einmalig aus dem Index entfernen:
  `git rm --cached --ignore-unmatch gemini-bridge.user.js packages/userscript-hud/dist/gemini-bridge.user.js packages/edge-worker/dist/worker.mjs packages/local-cli/dist/cli.mjs`

#### Lokale Prüfung, Commit & PR auf `main`
```bash
git status
git diff --stat
npm run typecheck
npm run build
npm run test:all
git add -A
git commit -m "chore: sync AI Studio updates [patch]"
git push -u origin feat/aistudio-sync
```
*(Commit-Tag nach Bedarf wählen: `[patch]` für Bugfixes/kleine Updates, `[minor]` für neue Features, `[no-bump]` für reine Doku-/Chore-Syncs.)*

Anschließend auf GitHub:
1. Pull Request `feat/aistudio-sync` → `main` öffnen.
2. Auf grüne Checks (`bridge-checks.yml`) warten und per **Squash & Merge** auf `main` mergen (`release-and-deploy.yml` baut & deployt danach offiziell).
   - **Hinweis bei Cleanup-PRs (`git rm --cached`):** Wenn durch `git rm --cached` zuvor getrackte verbotene Dateien entfernt wurden, blockiert der Bridge-HUD-Squash-&-Merge-Preflight auch Löschungen auf `forbiddenMergePaths`. Merge diesen Cleanup-PR in dem Fall direkt über `gh pr merge <nr> --squash --delete-branch` oder die GitHub Web UI.
3. **Post-Merge-Verifikation (vor Klick auf HUD Update):**
   ```bash
   gh run list --workflow release-and-deploy.yml --branch main --limit 3
   gh release list --limit 3
   ```
   Falls GitHub Actions den Release-Run nach dem Merge nicht automatisch ausgelöst hat, manuell starten und abwarten, bevor im HUD auf **Update** geklickt wird:
   ```bash
   gh workflow run release-and-deploy.yml --ref main -f bump=patch
   gh run watch
   ```
   *(Für Feature-Releases `-f bump=minor` statt `patch` verwenden.)*

#### Hygiene- & Sicherheits-Hinweis (immer am Ende ausgeben)
- Nach dem Download in AI Studio **`githubgeminibridge_sync_clean.zip`** und ggf. **`public/assets/aistudio/`** löschen.
- **GitHub Branch Protection auf `main`** aktivieren/beibehalten (Force Push blockieren, PRs erforderlich machen), um versehentliche AI-Studio-Überschreibungen auszuschließen.
