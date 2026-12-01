# Final Review Prompt — `Gemini 4 Carbon` (Thinking: High, Read-Only Audit)

Copy and paste the block below into a fresh **Gemini 4 Carbon (High)** chat after Batch 03 completes:

```text
Perform a strict READ-ONLY diff audit of the "Only Additional Files" feature implemented via plans/only-additional-files/ against baseline commit 46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048.

Do NOT modify any source, test, or bundle files.

Audit Steps (run PowerShell 5.1+ commands sequentially, no && or ;):
1. Read agents.md, .agents/rules/edge-worker-architecture.md, .agents/rules/userscript-shadow-hud.md, plans/only-additional-files/01_ROADMAP.md, and plans/only-additional-files/HANDOFF_STATE.md.
2. Run:
   - git status --short
   - git diff --stat 46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048
   - git diff 46855cbf2e8f8fcf9d99beb8aa0e7c18be22f048 -- shared packages/edge-worker/src packages/userscript-hud/src scripts/patches_and_tests
3. Verify every invariant below and report PASS/FAIL with exact file:line citations for any defect:
   - [P1 Modularity] Every active .ts file under shared/, packages/edge-worker/src/, packages/userscript-hud/src/, packages/local-cli/src/ is strictly < 500 lines (specifically verify packages/edge-worker/src/modules/mixer.ts < 450 lines).
   - [Worker Runtime Purity] Zero Node.js imports (fs, path, crypto, etc.) in packages/edge-worker/src/* and mixRequestOptions.ts.
   - [Strict Allowlist & Fail-Fast] onlyIncludeFiles: true with empty/invalid includeFiles fails fast with 0 GitHub fetches; valid includeFiles suppresses includePaths, onlyLastCommits, includeRecentCommits, includeDiffs, includeRelatedFiles, and .repomixignore* (exactly 1 tarball subrequest).
   - [Ignore-File Leak Guard] Disabled .repomixignore / .repomixignore.cf never leak into fileTreeEntries or files when onlyPaths is active unless explicitly listed in includeFiles; shouldSkipTarEntry's 5/6-arg signature remains unchanged.
   - [Hard Guardrails] 512 KB skip, 24 MB stream cap, binary \0 check, gemini-bridge.user.js skip, 40-char headOid, missingIncludeFiles/skippedFiles, and 0-file ERROR guard all remain intact.
   - [HUD Trusted-Types & Security] Zero raw innerHTML, zero GITHUB_PAT persistence, PAT rejection order in storage.ts preserved, and only_include_files auto-resets when includeFiles becomes empty.
   - [Non-Destructive UX & Backward Compatibility] Competing controls dim/disable without losing saved values; partial stubDom compatibility guarded in hudConfigBindings.ts; requestRepoMix omits onlyIncludeFiles from JSON when inactive.
   - [Artifact & Version Hygiene] gemini-bridge.user.js matches packages/userscript-hud/dist/gemini-bridge.user.js; lockstep version unchanged at 1.0.4 (CI bumps on release).

Output Format:
- Executive Verdict: APPROVE or REQUEST CHANGES
- Findings ordered by severity (Critical / High / Medium / Low) with exact file:line + minimal fix suggestion (or "None").
- Check off "Final Audit" in plans/only-additional-files/01_ROADMAP.md ONLY if verdict is APPROVE (or leave read-only and let the user commit).
```
