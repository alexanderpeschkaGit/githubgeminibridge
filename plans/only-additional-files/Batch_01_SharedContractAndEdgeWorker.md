# Batch 01 — Shared Contract & Edge Worker (`onlyIncludeFiles`)

- **Recommended Antigravity Setting:** `Orchestrator (Neon)` · **Thinking: High**
- **Escalation Trigger:** If typecheck or any test fails after 2 consecutive self-healing attempts, pause and escalate to `Orchestrator (Carbon)` with the exact failing error output.
- **Scope:** Shared `MixRequest`/`MixResponse` types, pure `mixRequestOptions.ts` extraction (shrinking live `mixer.ts` from 486 → ~420 lines), strict allowlist wiring in `mixer.ts`, inactive `.repomixignore*` leak guard in `mixerTarScan.ts`, and offline worker tests.

---

## Pre-Flight Read (Mandatory Before Editing)

1. `agents.md` and `.agents/rules/edge-worker-architecture.md`
2. `plans/only-additional-files/01_ROADMAP.md` and `plans/only-additional-files/HANDOFF_STATE.md`
3. `shared/types.ts` (253 lines)
4. `packages/edge-worker/src/modules/mixer.ts` (486 lines at baseline `46855cbf`)
5. `packages/edge-worker/src/modules/mixerTarFilters.ts` (184 lines)
6. `packages/edge-worker/src/modules/mixerTarScan.ts` (312 lines)

---

## Tasks

### Task 1.1 — Extend Shared Mix Contract (`shared/types.ts`)
- **Line Budget:** `253 -> ~255` lines (limit `< 500`).
- **Anchor Snippets:**
  ```ts
    includePaths?: string[];   // Optionaler Subpfad-Filter (z.B. ["src/", "shared/"])
    includeFiles?: string[];   // Exact repo-relative paths force-included despite includePaths/onlyLastCommits/.repomixignore (hard guards still apply)
    persistToGitHub?: boolean; // Speichert Mix optional nach /_context/repo-mix.xml
  ```
  ```ts
      diffChars?: number;
      diffTruncated?: boolean;
    };
  ```
- **Implementation:**
  1. Add `onlyIncludeFiles?: boolean;` to `MixRequest` directly beneath `includeFiles?: string[];`.
  2. Add `onlyIncludeFiles?: boolean;` to `MixResponse['stats']` directly beneath `diffTruncated?: boolean;`.

### Task 1.2 — Extract Pure Request Options & Tarball Error Diagnostics (`packages/edge-worker/src/modules/mixRequestOptions.ts` — NEW)
- **Line Budget:** `< 160` lines (limit `< 500`; zero Node.js imports).
- **Rationale:** Live `v1.0.4` `mixer.ts` is 486 lines (14 lines below the hard `< 500`-line `worker-smoke.mjs` Probe #10 limit). Moving request option resolution plus `describeTarballNotFound` and `describeTarballAuthFailure` into a cohesive helper module brings `mixer.ts` safely down to `~415–425` lines while making option precedence purely unit-testable.
- **Implementation:**
  1. Export `ResolvedMixRequestOptions`, `InvalidMixRequestOptions`, `MixRequestOptionResolution`, and `resolveMixRequestOptions(req: MixRequest, owner: string, repo: string, resolvedBranch: string)`:
     - Normalize `requestedIncludeFiles = normalizeIncludeFileList(req.includeFiles)`.
     - If `req.onlyIncludeFiles === true && requestedIncludeFiles.length === 0`, return `{ ok: false, errorMessage: 'Only Additional Files mode requires at least one valid repo-relative path in Additional Files for ...' }`.
     - When `onlyIncludeFiles === true`, set `effectiveIncludePaths: undefined`, `onlyLastCommits: false`, `includeDiffs: false`, `includeRelatedFiles: false`, `includeRecentCommits: false`, `disableRepomixIgnore: true`, `disableRepomixIgnoreCf: true`, and `includeFileSet: new Set(requestedIncludeFiles)`.
     - Otherwise preserve existing option semantics identically (`clampLastCommitsCount`, `onlyLastCommits`, `includeDiffs`, `includeRelatedFiles`, `includeRecentCommits`, `disableRepomixIgnore`, `disableRepomixIgnoreCf`).
  2. Move `describeTarballNotFound(owner, repo, branch, token)` and `describeTarballAuthFailure(status, errorBody, owner, repo)` verbatim from `mixer.ts` and export them from `mixRequestOptions.ts` (preserving all `githubError.ts` auth/rate-limit/forbidden handling from `v1.0.4`).

### Task 1.3 — Wire Strict `onlyIncludeFiles` Mode in `packages/edge-worker/src/modules/mixer.ts`
- **Line Budget:** `486 -> ~420` lines (strictly `< 500`, zero Node.js imports).
- **Anchor Snippets (live `v1.0.4`):**
  ```ts
  const resolvedBranch =
    (req.branch || '').trim().replace(/^refs\/heads\//, '') || 'main';
  const requestedIncludeFiles = normalizeIncludeFileList(req.includeFiles);
  ```
  ```ts
    scan = await scanTarGzipStream(res.body, req.includePaths, {
      disableRepomixIgnore: req.disableRepomixIgnore === true,
      disableRepomixIgnoreCf: req.disableRepomixIgnoreCf === true,
      onlyPaths,
      includeFiles: includeFileSet,
    });
  ```
- **Implementation:**
  1. Replace the local `describeTarballNotFound` / `describeTarballAuthFailure` definitions and unused `githubError` / `clampLastCommitsCount` imports with imports from `./mixRequestOptions`.
  2. Call `const resolvedOptions = resolveMixRequestOptions(req, owner, repo, resolvedBranch);`. On `!resolvedOptions.ok`, immediately return `status: 'ERROR'` with `headOid: ''`, `xmlContent: ''`, `stats: { fileCount: 0, estimatedTokens: 0 }`, and `errorMessage: resolvedOptions.errorMessage` (**0 GitHub fetches**).
  3. Initialize `let onlyPaths: ReadonlySet<string> | undefined = onlyIncludeFiles ? includeFileSet : undefined;`.
  4. Pass `effectiveIncludePaths`, `disableRepomixIgnore`, `disableRepomixIgnoreCf`, `onlyPaths`, and `includeFiles: includeFileSet` to `scanTarGzipStream`.
  5. Gate recent commits fetch on `if (includeRecentCommits)` instead of `if (req.includeRecentCommits === true)`.
  6. Include `...(onlyIncludeFiles ? { onlyIncludeFiles: true } : {})` in `baseResponse.stats`.

### Task 1.4 — Prevent Inactive `.repomixignore*` Leak in `packages/edge-worker/src/modules/mixerTarScan.ts`
- **Line Budget:** `312 -> ~326` lines (limit `< 500`).
- **Root Cause:** `shouldSkipTarEntry` in `mixerTarFilters.ts` unconditionally exempts `.repomixignore` and `.repomixignore.cf` from `onlyPaths` so dynamic ignore rules still load in `onlyLastCommits` mode. When both ignore files are disabled (as in `onlyIncludeFiles: true`), they would pass `shouldSkipTarEntry` and leak into `fileTreeEntries` and `files`.
- **Anchor Snippet:**
  ```ts
      const isIgnoreConfig = isActiveIgnoreConfig(relPath);
        if (!isIgnoreConfig && totalCollectedBytes + size > MAX_TOTAL_TAR_BYTES) {
  ```
- **Implementation:**
  1. Immediately before the `MAX_TOTAL_TAR_BYTES` check, normalize `const normalizedRelPath = relPath.replace(/^\.?\/+/, '');` and check `isIgnoreFileEntry = normalizedRelPath === '.repomixignore' || normalizedRelPath === '.repomixignore.cf'`.
  2. If `isIgnoreFileEntry && !isActiveIgnoreConfig(normalizedRelPath) && !isExplicitlyIncluded(normalizedRelPath) && options?.onlyPaths && options.onlyPaths.size > 0 && !options.onlyPaths.has(normalizedRelPath)`, call `await discardBytes(paddedSize); continue;`.
  3. Do **not** alter `shouldSkipTarEntry`'s 5-arg / 6-arg signature in `mixerTarFilters.ts`.

### Task 1.5 — Create Offline Worker Tests (`scripts/patches_and_tests/test-only-include-files.mjs` — NEW)
- **Implementation:**
  1. Write a `node:test` + `node:assert/strict` suite using esbuild bundling (resolving `packages/edge-worker/node_modules/esbuild` with fallback to `require('esbuild')`) covering:
     - `resolveMixRequestOptions`: fail-fast on empty/invalid paths (`../`, `C:/`), strict filter suppression when `onlyIncludeFiles: true`, normal pass-through when false/omitted.
     - `handleMixRequest` (mocked `fetch`, 100% offline):
       - Strict allowlist returns only listed files, sets `stats.onlyIncludeFiles === true`, performs **exactly 1** tarball fetch (0 commit/compare fetches), and excludes non-listed files + disabled `.repomixignore`/`.repomixignore.cf` from both `<files>` and `<file_tree>`.
       - Fail-fast returns `status: 'ERROR'` with **0** fetches on empty/invalid `includeFiles`.
       - Hard guards preserved: `> 512 KB` reported in `skippedFiles` (`too_large`), binary (`\0`) / `gemini-bridge.user.js` / missing path reported in `missingIncludeFiles`, 0-surviving-file request returns `status: 'ERROR'`, and explicitly requesting `.repomixignore` includes it.

---

## Sequential Verification Gates (Windows PowerShell 5.1+, run one by one)

1. `npm --prefix packages/edge-worker run typecheck`
2. `node packages/edge-worker/scripts/build-worker.mjs`
3. `node scripts/patches_and_tests/test-only-include-files.mjs`
4. `node scripts/patches_and_tests/test-mix-extra-files.mjs`

---

## Acceptance Criteria

- [ ] `packages/edge-worker/src/modules/mixer.ts` is strictly `< 440` lines (down from 486) and contains zero Node.js imports.
- [ ] `handleMixRequest` with `onlyIncludeFiles: true` and valid `includeFiles` executes exactly 1 GitHub fetch (tarball), emits `stats.onlyIncludeFiles === true`, and leaks zero non-listed or `.repomixignore*` files.
- [ ] `handleMixRequest` with `onlyIncludeFiles: true` and empty/invalid `includeFiles` returns `status: 'ERROR'` with 0 fetches.
- [ ] All 4 sequential verification commands exit `0`.
- [ ] Version remains `1.0.4` (no version bumps, no `git push`).
