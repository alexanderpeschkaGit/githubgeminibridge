# AI Studio Clean ZIP (`#zip-clean`, `#zip`, `#export-zip`)

Create a clean repository sync archive from AI Studio that excludes all secrets, build artifacts, preview scaffolding (`.bridge.json` `forbiddenMergePaths`), and AI Studio-only runtime files. Never use AI Studio's GitHub Force Push to overwrite `main`.

## Mandatory Exclusions
Always exclude:
- **Git / Dependencies / Build outputs:** `.git/`, `node_modules/`, `packages/*/node_modules/`, `dist/`, `packages/*/dist/`, `build/`, `out/`, `*.tsbuildinfo`, `bun.lock`
- **Secrets & Runtime State:** `.env`, `.env.*` (keep `.env.example`), `.dev.vars`, `.dev.vars.*`, `.wrangler/`, `.worker/`, `.tmp/`, `.playwright-cli/`, `*.pem`, `*.key`, `*.log`
- **AI Studio Preview Scaffolding & Artifacts:** `server.mjs`, `scripts/dev-server-ui.mjs`, `scripts/dev-server.test.mjs`, `scripts/hud-preview-entry.mjs`, root `package.json`, `public/assets/aistudio/`, `.aistudio/`, `output.md`
- **Version SSOT Protection (for GitHub Sync):** Exclude `shared/version.ts` whenever `main` is ahead (e.g. `3.5.6` vs `3.5.5`) so `release-and-deploy.yml` auto-bumps cleanly instead of downgrading or skipping the bump.
- **Bundles & Archives:** `repomix-output/`, `repomix_*/`, `*bundle*.txt`, `repo-mix*.txt`, `*.user.js`, `*.user.js.map`, `*.zip`

## Create Archive (Linux — Python `zipfile` fallback if `zip` is absent)
Ignore `.agents/skills/zip-clean/scripts/zip-clean.ps1`. Prefer `zip` if installed; otherwise use `python3` (`zipfile`), which is preinstalled in AI Studio sandboxes:

```bash
python3 -c '
import os, fnmatch, zipfile

OUT = "githubgeminibridge_sync_clean.zip"
EXCLUDE_DIRS = {
    ".git", ".aistudio", "node_modules", "dist", "build", "out",
    ".wrangler", ".worker", ".tmp", ".playwright-cli", "repomix-output",
    "coverage", ".nyc_output", "playwright-report", "test-results",
    ".cache", ".turbo", ".kilo", ".gemini", "temp",
}
EXCLUDE_REL_PREFIXES = (
    "public/assets/aistudio/",
    "repomix_",
)
EXCLUDE_EXACT = {
    "package.json",
    "shared/version.ts",
    "server.mjs",
    "scripts/dev-server-ui.mjs",
    "scripts/dev-server.test.mjs",
    "scripts/hud-preview-entry.mjs",
    "bun.lock",
    "output.md",
    "plans/EXECUTION_LOG.md",
    "plans/TEST_LOG.md",
    "plans/STATE.md",
}
EXCLUDE_GLOBS = (
    ".env", ".env.*", ".dev.vars", ".dev.vars.*",
    "*bundle*.txt", "repo-mix*.txt", "repmixBridge.txt", "session-changes.diff",
    "*.user.js", "*.user.js.map", "*.zip", "*.pem", "*.key", "*.log",
    "*.tsbuildinfo", "*.tmp", "*.bak", "*.old",
)

def excluded(rel, name):
    if rel in EXCLUDE_EXACT:
        return True
    if any(rel.startswith(p) for p in EXCLUDE_REL_PREFIXES):
        return True
    if name == ".env.example":
        return False
    return any(fnmatch.fnmatch(name, g) or fnmatch.fnmatch(rel, g) for g in EXCLUDE_GLOBS)

count = 0
with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk("."):
        rel_root = os.path.relpath(root, ".").replace("\\", "/")
        if rel_root == ".":
            rel_root = ""
        dirs[:] = sorted(
            d for d in dirs
            if d not in EXCLUDE_DIRS
            and not d.startswith("repomix_")
            and not ((f"{rel_root}/{d}/" if rel_root else f"{d}/").startswith("public/assets/aistudio/"))
        )
        for f in sorted(files):
            rel = f"{rel_root}/{f}" if rel_root else f
            if excluded(rel, f):
                continue
            zf.write(rel, rel)
            count += 1
print(f"Wrote {OUT} ({count} files, {os.path.getsize(OUT)} bytes)")
'
```

## Verify Archive Contents
Run `unzip -l githubgeminibridge_sync_clean.zip` (or Python inspection) and confirm:
1. Archive is non-empty and includes `.bridge.json`, `.repomixignore`, `.github/workflows/`, `packages/`, `shared/`, `scripts/`.
2. Zero forbidden entries: `server.mjs`, `scripts/dev-server*`, `scripts/hud-preview-entry.mjs`, root `package.json`, `shared/version.ts`, `public/assets/aistudio/`, `.aistudio/`, `.env`, `.dev.vars`, `.git/`, `node_modules/`, `dist/`, `*.user.js`, `bun.lock`, `output.md`, `*.zip`.

## Local Git Sync Workflow (Option A — Safe Branch + PR)
> **Full Sync & Parity Workflow:** For the complete end-to-end GitHub sync procedure (read-only `main` parity check via `#sync-check` / `#parity-check`, pre-export sequential quality gates, mandatory ZIP audit script, PowerShell/Bash copy-paste instructions, version protection, and post-sync hygiene), use **`aistudio/skills/github-sync/SKILL.md`** (`#sync-github`, `#gh-sync`, `#sync-main`).

1. Update local `main` and create a feature branch (`git fetch origin`, `git checkout -B feat/aistudio-sync origin/main`).
2. Unpack `githubgeminibridge_sync_clean.zip` into the repo root (`Expand-Archive` in PowerShell or `unzip -o githubgeminibridge_sync_clean.zip` in Bash).
3. If `dist/` or `gemini-bridge.user.js` are still tracked on `main` after `.gitignore` removal, untrack them once (`git rm --cached --ignore-unmatch gemini-bridge.user.js packages/userscript-hud/dist/gemini-bridge.user.js packages/edge-worker/dist/worker.mjs packages/local-cli/dist/cli.mjs`).
4. Inspect `git status` and `git diff --stat`, run local checks (`npm run typecheck`, `npm run build`, `npm run test:all`), commit, push the branch, and open a PR to `main` (Squash & Merge with `[minor]` or `[patch]` tag if desired).
5. Enable GitHub Branch Protection on `main` (block Force Push, require PR) to prevent accidental AI Studio Force Push overwrites.

