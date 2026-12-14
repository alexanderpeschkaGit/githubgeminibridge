# AI Studio Build Overlay — Human Setup Guide

> This file is for human setup only and is **not** read by the assistant during chat turns.

## Universal Custom Instructions (Paste Once — Works Across All Repos)

```markdown
If the workspace contains `aistudio/ADAPTER.md`, read it first as the AI Studio override and workflow router over `agents.md` / `AGENTS.md` / `.agents/WORKFLOWS.md`, and load only the single matching skill from its table on demand. If absent, follow the repo's root instructions normally.
```

## Porting `aistudio/` to Another Repository

1. Copy the `aistudio/` folder into the target repository root.
2. Update the **project-specific lines** in `aistudio/ADAPTER.md` (repo name, truncation guard line range if `agents.md` / `AGENTS.md` > 24 KB, hard stops, router triggers, and sequential verification commands).
3. Update project-specific details in `skills/exec/SKILL.md` (verification ladder & modularity cap), `skills/review-handoff/SKILL.md` (domain audit invariants), `skills/repomix/SKILL.md` (config/include paths), `skills/zip-clean/SKILL.md` (archive name & exclusions), and `skills/patch-export/SKILL.md` (patch/release delegation).
4. Add `aistudio/**` and `.aistudio/**` to your target repo's `.repomixignore` / `.repomixignore.cf` (and `public/assets/aistudio/` to `.gitignore`) so other IDEs and bundles stay zero-bloat.
