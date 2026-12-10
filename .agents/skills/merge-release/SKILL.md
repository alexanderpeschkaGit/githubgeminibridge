---
name: merge-release
description: Merges an AI Studio / HUD feature branch (e.g. wave-2-3.1.0) into main via PR + Squash & Merge, watches the GitHub Actions release, and verifies the live Cloudflare Worker version. Triggered by #merge, /merge-release, or "merge branch X".
---

# `#merge` — Branch → main → Release → Live-Check (script-driven)

All deterministic work lives in `scripts/merge-release.mjs` (needs `gh` logged in). **Do not redo its steps manually** — just run it and interpret the result. Keep output reading short.

## Steps

1. Find the branch name (user message, or `git fetch origin --prune; git branch -r`). Ask only if ambiguous.
2. Dry run first: `node scripts/merge-release.mjs <branch> --dry-run`
   - Exit 1 → report forbidden files / missing diff; stop.
3. Real run: `node scripts/merge-release.mjs <branch> [--title "feat: ..."] [--bump patch|minor|major|none]` (use `WaitMsBeforeAsync` 10000 + `NotificationTimeoutSeconds`; it takes ~1–2 min). Version checks read `shared/version.ts` (`BRIDGE_VERSION`).
4. Handle exit codes:
   - `0` → done; relay the "Manual" hints (HUD `⟳` → `⬆ Update`, reload, clear Target Branch).
   - `2` (CI failed) → read the printed log tail. Cloudflare `Authentication failed 9106/6111` or `No access to the specified service` = bad `CLOUDFLARE_API_TOKEN`: user must set a **pure token** from template _Edit Cloudflare Workers_ for the account (`gh secret set CLOUDFLARE_API_TOKEN --body "<token>"`, no `Bearer`, no quotes). Then run `node scripts/merge-release.mjs --redeploy`.
   - `3` → live version differs: deploy skipped (`WARN` line about missing secret) or failed; same fix + `--redeploy`.
5. Never print or ask to paste the token in chat. Never touch the user's dirty local working tree (no `git pull`/`checkout` on it; the script only uses `git fetch`/`git show`).

## Flags

`--dry-run` (checks only) · `--redeploy` (workflow_dispatch `bump=none` on main, watch, verify) · `--bump patch|minor|major|none` (tags PR & squash commit title with `[patch]`/`[minor]`/`[major]`/`[no-bump]`) · `--title` · `--base`.
