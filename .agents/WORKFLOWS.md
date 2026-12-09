# Global Workflow Commands

> [!NOTE]
> `#tags` (e.g. `#plan`, `#grillme`) take priority because `/plan` and `/grill-me` may be intercepted by host IDE slash commands.

When a user request begins with a command or tag, read the corresponding local skill file in addition to `AGENTS.md`. In Kilo the `#...` tags below are prompt markers. The matching skill is also listed as `/skill-name` (here `/flash`) and loads through the `skill` tool; `#dflash` must load the `flash` skill and apply its DeepSeek profile.

- `#ask` (or `/ask`): `.agents/skills/ask/SKILL.md`
- `#grillme` (or `/grillme`, `#grill-me`, `/grill-me`): `.agents/skills/grillme/SKILL.md`
- `#plan` (or `/plan`): `.agents/skills/plan/SKILL.md`
- `#exec` (or `/exec`): `.agents/skills/exec/SKILL.md`
- `#exec-wave` (or `/exec-wave`, `#wave-exec`, `/wave-exec`): `.agents/skills/exec-wave/SKILL.md`
- `#flash` (or `/flash`, `#dflash`, `/dflash`): `.agents/skills/flash/SKILL.md` — `#dflash` (or `/dflash`) activates the DeepSeek-Flash V4.1 profile (`#flash` + budget mode, no Pro escalation).
- `#review` (or `/review`): `.agents/skills/review/SKILL.md`
- `#refactor` (or `/refactor`): `.agents/skills/refactor/SKILL.md`
- `#delegate` (or `/delegate`, `#deligate`, `/deligate`): `.agents/skills/delegate/SKILL.md`
- `#solve` (or `/solve`): `.agents/skills/solve/SKILL.md`
- `#deep-refactor` (or `/deep-refactor`, `#refrag`, `/refrag`, `#oneshot`, `/oneshot`): `.agents/skills/deep-refactor/SKILL.md`
- `#zip-clean` (or `/zip-clean`, `#export-zip`, `/export-zip`, `#zip`, `/zip`): `.agents/skills/zip-clean/SKILL.md`
- `#repomix` (or `/repomix`): `.agents/skills/repomix/SKILL.md`
- `#bundle` (or `/bundle`, `#repomix-split`, `/repomix-split`): `.agents/skills/repomix/SKILL.md`
- `#fetch-skill` (or `/fetch-skill`): `.agents/skills/fetch-skill/SKILL.md`
- `#patch` (or `/patch`, `#hud-patch`, `/hud-patch`): `.agents/skills/patch/SKILL.md` — Emits HUD-compatible V2 `GeminiPatchPayload` JSON block(s) (single or multi-batch onto a Target Branch) so the Shadow-DOM HUD can verify (`🔍 Check All`) and commit (`⚡ Apply All`) without leaking generated bundles or host scaffolding.
- `#update` (or `/update`, `#bump`, `/bump`, `#release`, `/release`): `.agents/skills/bump/SKILL.md` — Guides `githubgeminibridge` GitHub updates & lockstep releases (CI auto-bump or explicit version bump via HUD batches + Target Branch Squash & Merge, CI bundle rebuild, single-Worker deploy, and Tampermonkey update).
- `#merge` (or `/merge-release`, `#merge-release`): `.agents/skills/merge-release/SKILL.md` — Merges a HUD/AI Studio Target Branch into `main` via `scripts/merge-release.mjs` (preflight forbidden-file audit, PR Squash & Merge, GitHub Actions watch, and live Cloudflare Worker `/health` version verification).

