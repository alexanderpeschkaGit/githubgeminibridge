# AI Studio Build Overlay — Human Setup Guide

> This file is for human setup only and is **not** read by the assistant during chat turns.
> **Täglicher Praxis-Guide, AI-Studio-Besonderheiten & komplette Skill-Referenz:** [`aistudio/HOWTO.md`](./HOWTO.md)
> **Maschinen-Adapter & Workflow-Router:** [`aistudio/ADAPTER.md`](./ADAPTER.md)

## Universal Custom Instructions (Paste Once — Works Across All Repos)

```markdown
If the workspace contains `aistudio/ADAPTER.md`, read it first as the AI Studio override and workflow router over `agents.md` / `AGENTS.md` / `.agents/WORKFLOWS.md`, and load only the single matching skill from its table on demand. If absent, follow the repo's root instructions normally.
```

## Included Skills (`aistudio/skills/` + `.agents/` Fallbacks)

- `plan/SKILL.md` (`#plan`) — Mode C multi-chat slicing and Gemini 4 thinking-depth matrix.
- `exec/SKILL.md` (`#exec`, `#exec-wave`, `#delegate`, `#solve`, `#refactor`, `#deep-refactor`) — Sequential inline passes (`~4–6` files/pass), bottom-up refactors, and `< 500` line cap.
- `review-handoff/SKILL.md` (`#review`, `#handoff`) — Read-only `file:line` invariant audit and compact `< 50`-line handoff checkpoints.
- `repomix/SKILL.md` (`#repomix`, `#bundle`, `#repomix-split`) — Linux-native CLI bundle generation and `<= 130k` char audit.
- `zip-clean/SKILL.md` (`#zip-clean`, `#zip`, `#export-zip`) — Clean sync archive creation excluding secrets, build artifacts, `shared/version.ts`, and preview scaffolding.
- `patch-export/SKILL.md` (`#patch`, `#hud-patch`, `#update`, `#bump`, `#release`) — Bridge HUD V2 patch batches and single-source version release export.
- `ship/SKILL.md` (`#ship`, `#publish`) — Guided delivery triage (layer check, start orientation block, HUD checklist, and handoff to HUD V2 batches or `#sync-github`).
- `github-sync/SKILL.md` — Two-mode GitHub sync workflow:
  - **Modus 1 (`#sync-check`, `#parity-check`):** Read-only parity comparison between GitHub `main` (via Bridge HUD RepoMix upload) and the AI Studio workspace across 5 drift categories.
  - **Modus 2 (`#sync-github`, `#gh-sync`, `#sync-main`):** Large AI Studio → GitHub updates via sequential quality gates, audited Clean-ZIP (delegating to `zip-clean/SKILL.md`), local feature branch, and PR (Squash & Merge).
- **`.agents/WORKFLOWS.md` Fallbacks in AI Studio:** `#ask` (read-only analysis), `#grillme` (critical design challenge), `#flash`/`#dflash` (compact low-overhead edits), `#fetch-skill` (external doc lookup); `#merge` runs via the HUD `🔀` button in No-Git sandboxes. Details in [`HOWTO.md`](./HOWTO.md#4-ai-studio-relevante-skills-overlay--agents-fallbacks).

## Porting `aistudio/` to Another Repository

1. Copy the `aistudio/` folder into the target repository root.
2. Update the **project-specific lines** in `aistudio/ADAPTER.md` (repo name, truncation guard line range if `agents.md` / `AGENTS.md` > 24 KB, hard stops, router triggers, and sequential verification commands).
3. Update project-specific details in `skills/exec/SKILL.md` (verification ladder & modularity cap), `skills/review-handoff/SKILL.md` (domain audit invariants), `skills/repomix/SKILL.md` (config/include paths), `skills/zip-clean/SKILL.md` (archive name & exclusions), `skills/patch-export/SKILL.md` (patch/release delegation), `skills/ship/SKILL.md` (delivery triage & HUD/ZIP routing), and `skills/github-sync/SKILL.md` (parity exclusions & local sync commands).
4. Add `aistudio/**` and `.aistudio/**` to your target repo's `.repomixignore` / `.repomixignore.cf` (and `public/assets/aistudio/` to `.gitignore`) so other IDEs and bundles stay zero-bloat.
