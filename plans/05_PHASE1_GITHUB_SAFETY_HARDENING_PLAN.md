# Phase 1 — GitHub Safety & Security Hardening (Batched Execution Plan)

## Execution Metadata

- **Plan ID:** `plan-20261212234649-zved`
- **Artifact Path (SSOT):** `.tmp/plans/plan-20261212234649-zved.md` (mirrored to `plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md`)
- **Base SHA:** `untracked-snapshot (no .git in workspace; current BRIDGE_VERSION = 3.5.5)`
- **Recommended Workflow:** `#exec-wave` (or sequential `#exec plan-20261212234649-zved <N>` batch-by-batch)
- **Recommended Execution Model:** `HYBRID (FLASH + PRO)`
- **Flash-Only Viability:** `NO` (Batches 1, 3, and 7 require `PRO`: Worker CORS/auth boundary, centralized GitHub rate-limit/304 client across polling pipelines, and final Red-Team security review)
- **Complexity Assessment:** Combined `8/10` across Edge Worker, Userscript HUD, Shared Contracts, and GitHub Actions; sliced into **6 bounded implementation batches (Scores 5–7)** + **1 mandatory final review batch (Score 8)**.

---

## Batch Roadmap & Optimal Model Matrix

| Batch | Focus | Complexity & Optimal Model | Depends On | Can Run In Parallel With |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 1** | Worker Lockdown: Remove `POST /graphql`, Add `POST /api/branch-head`, Restrict CORS | **7/10 — `PRO`** (`pro` / Argon Medium–High) | Independent | — |
| **Batch 2** | HUD Secrets & Branch-Head Migration: `worker_secret` GM-only (no `localStorage`), `/api/branch-head` client | **5/10 — `FLASH`** (`flash` + `#flash`) | Batch 1 | Batch 3 |
| **Batch 3** | Centralized GitHub Client (`If-None-Match`/`304`, `Retry-After`/`x-ratelimit-reset`, Shared Types) | **7/10 — `PRO`** (`pro` / Argon Medium–High) | Batch 1 | Batch 2 |
| **Batch 4** | Wire Worker Polling Endpoints & HUD Monitors to Conditional Requests (`304`), Backoff & Remove Unauthenticated `403` Fallback | **6/10 — `FLASH`** (`flash` + `#flash`) | Batch 3 | — |
| **Batch 5** | Fix Update Distribution & Polling: GitHub Release Asset + `ETag`/`If-None-Match`, Remove `?t=`, Restore 6h Startup Cooldown | **5/10 — `FLASH`** (`flash` + `#flash`) | Batch 4 | — |
| **Batch 6** | Harden GitHub Actions: Dependency Caching, Drop `contents: write` on `pull_request`, Stop Committing `dist/` to `main`, Remove `Workflows: write` from Standard PAT | **6/10 — `FLASH`** (`flash` + `#flash`) | Batch 5 | — |
| **Batch 7** | **Final Security, Invariant & Full Regression Review (`#review`) + Rules Sync** | **8/10 — `PRO`** (`pro` / Argon High — Red-Team Reviewer) | Batches 1–6 | — |

> [!IMPORTANT] **Operational Rule (Always Prompt Next Task + Optimal Model)**
> After completing **every** batch (1 through 6), the executing agent MUST stop after its batch gate passes and output:
> 1. Batch completion status & modified file list (Combo Anti-Phantom Diff Audit).
> 2. The exact **Next Task Prompt** from the batch below, naming the **optimal model** to select before running it.
> Never skip Batch 7 (`#review`), and never run Hard-Stop commands (`git push`, `npx wrangler deploy`) without explicit user approval.

---

## Kickoff Prompt — Start Batch 1

> **Optimal Model to Execute Batch 1:** **`PRO` (`pro` / Argon Medium–High)** — modifies Edge Worker auth/CORS boundary and removes the open `/graphql` proxy.
>
> **Copy-paste prompt for Batch 1:**
> ```text
> #exec plan-20261212234649-zved 1
> Execute Batch 1 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
> Scope: Remove POST /graphql, add read-only POST /api/branch-head, and restrict Worker CORS to https://gemini.google.com, https://aistudio.google.com, and local dev origins.
> Follow Single-Action Protocol (no chained shell commands) and enforce the < 500-line file law.
> Run the Batch 1 verification gate sequentially. When green, summarize changes and output the exact Next Task Prompt and optimal model for Batch 2.
> ```

---

## 1. Architecture & Logic (7 Batches)

### Batch 1 — Worker Security Lockdown: Remove `/graphql`, Add `POST /api/branch-head`, Restrict CORS
`[Score: 7/10 | Tier: PRO | Depends on: Independent]`

- **Preflight Findings:**
  - `packages/edge-worker/src/index.ts:27-32` currently hardcodes `'Access-Control-Allow-Origin': '*'` on every response and preflight.
  - `packages/edge-worker/src/index.ts:220-232` exposes an open authenticated `POST /graphql` proxy to arbitrary GitHub GraphQL queries/mutations. Its sole runtime consumer in the HUD is `requestBranchHead()` (`packages/userscript-hud/src/services/workerClient.ts:314-326`).
- **Implementation Logic:**
  1. Add `WorkerBranchHeadRequest` (`{ repo: string; branch: string }`) and `WorkerBranchHeadResponse` (`{ status: 'OK' | 'ERROR'; headOid?: string; resolvedBranch?: string; errorCode?: GitHubErrorCode; retryable?: boolean; errorMessage?: string }`) to `shared/types.ts`.
  2. Create `packages/edge-worker/src/utils/cors.ts` (< 80 lines):
     - Allow exact origins `https://gemini.google.com`, `https://aistudio.google.com`, plus local dev origins matching `^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$` (and optional comma-separated `env.ALLOWED_ORIGINS` if set).
     - Return `'Vary': 'Origin'` and echo the exact matched `Origin` header when allowed.
     - Never emit `Access-Control-Allow-Origin: *`. For requests without an `Origin` header (e.g., `GM_xmlhttpRequest`, `curl`, local CLI, GitHub Webhooks), omit `Access-Control-Allow-Origin` and process normally. For `OPTIONS` preflight with a disallowed `Origin`, return HTTP `403` without `Access-Control-Allow-Origin`.
  3. Create `packages/edge-worker/src/modules/branchHead.ts` (< 90 lines):
     - Implement `handleBranchHeadRequest(req, githubToken)` validating `repo` via `parseRepoOwner` + `SAFE_REPO_SEGMENT_PATTERN` and `branch` via `normalizeBranchName` + `isValidBranchName`.
     - Call read-only `getBranchHeadOid(owner, repo, branch, githubToken)` and normalize errors via `classifyGitHubError`.
  4. Update `packages/edge-worker/src/index.ts`:
     - Replace global `CORS_HEADERS` with per-request `resolveCorsHeaders(request, env)` passed through `jsonResponse` / `errorResponse`.
     - Remove `POST /graphql` and the unused `executeGraphQL` import.
     - Add `POST /api/branch-head` calling `handleBranchHeadRequest`.
  5. Extend `scripts/patches_and_tests/test-worker-security-hygiene.mjs` with offline assertions covering `/graphql` returning `404`, `/api/branch-head` valid/invalid/not-found/auth, and CORS allowlist/denylist/no-origin behavior.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `node scripts/patches_and_tests/test-worker-security-hygiene.mjs`
- **Next Task Prompt (output after Batch 1 passes):**
  > **Optimal Model for Batch 2:** **`FLASH` (`flash` + `#flash`)** — Score 5/10, bounded HUD client & storage update with clear contract from Batch 1.
  > ```text
  > #exec plan-20261212234649-zved 2
  > Execute Batch 2 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Scope: Keep worker_secret strictly in GM_getValue/GM_setValue (never localStorage, scrub legacy localStorage entry) and migrate requestBranchHead() from POST /graphql to POST /api/branch-head.
  > Follow #flash Single-Action Protocol. Run Batch 2 verification gates sequentially, then output the Next Task Prompt and optimal model for Batch 3.
  > ```

---

### Batch 2 — HUD Secrets Lockdown (`worker_secret` GM-Only) & `/api/branch-head` Client Migration
`[Score: 5/10 | Tier: FLASH | Depends on: Batch 1]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/services/storage.ts:74-91` writes every key — including `worker_secret` — to BOTH `GM_setValue` and `localStorage.setItem('gemini_bridge_' + key, safeVal)`, exposing `WORKER_SECRET` to any page script on `gemini.google.com` or `aistudio.google.com`.
  - `packages/userscript-hud/src/services/workerClient.ts:283-326` constructs a raw GraphQL query and posts to `${cfg.workerUrl}/graphql`.
- **Implementation Logic:**
  1. In `packages/userscript-hud/src/services/storage.ts`:
     - Define `const GM_ONLY_SECRET_KEYS = new Set(['worker_secret', 'account1_worker_secret']);`.
     - In `setStoredValue(key, value)`: if `GM_ONLY_SECRET_KEYS.has(key)`, write strictly to `GM_setValue(key, safeVal)` and NEVER call `localStorage.setItem`; additionally attempt `localStorage.removeItem('gemini_bridge_' + key)` to scrub any previously leaked value.
     - In `getStoredValue(key, defaultValue)`: if `GM_ONLY_SECRET_KEYS.has(key)`, read strictly from `GM_getValue(key)` (never falling back to `localStorage.getItem`), and best-effort scrub any residual `localStorage.removeItem('gemini_bridge_' + key)` once detected.
  2. In `packages/userscript-hud/src/services/workerClient.ts`:
     - Update `buildBranchHeadRequestBody(repo, branch)` to return `{ repo: `${owner}/${name}`, branch: branchName }` (matching `WorkerBranchHeadRequest`).
     - Update `extractBranchHeadOid(payload)` to validate `payload.status === 'OK'` and extract `payload.headOid` matching `OID_REGEX`.
     - Update `requestBranchHead()` to call `POST ${cfg.workerUrl}/api/branch-head` (with `resolveV2Errors: true`) and surface `payload.errorMessage` when `status !== 'OK'`.
  3. Update `scripts/dev-server-ui.mjs:698` to list `/api/branch-head` instead of `/graphql`.
  4. Update `scripts/patches_and_tests/test-hud-oid-scope.mjs` and `scripts/patches_and_tests/test-live-patch-e2e.mjs` for `/api/branch-head`, and add a regression assertion proving `worker_secret` is never written to or read from `localStorage` and that legacy `gemini_bridge_worker_secret` in `localStorage` is scrubbed.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/userscript-hud run typecheck`
  2. `node scripts/patches_and_tests/test-hud-oid-scope.mjs`
  3. `node scripts/patches_and_tests/test-mix-continuation-and-hud-layout.mjs`
- **Next Task Prompt (output after Batch 2 passes):**
  > **Optimal Model for Batch 3:** **`PRO` (`pro` / Argon Medium–High)** — Score 7/10, designs the centralized GitHub rate-limit, backoff, and conditional-request (`If-None-Match` / `304`) layer across Edge Worker utilities and shared types.
  > ```text
  > #exec plan-20261212234649-zved 3
  > Execute Batch 3 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Scope: Create centralized packages/edge-worker/src/utils/githubClient.ts (If-None-Match / 304 Not Modified, Retry-After & x-ratelimit-reset parsing, zero unauthenticated 403 retry), propagate rate-limit backoff metadata in githubError.ts / githubGraphQL.ts, and update shared/types.ts contracts (remove public_fallback, add etag/notModified/retryAfterMs/rateLimitResetAt).
  > Follow Single-Action Protocol and < 500-line law. Run Batch 3 typecheck gate, then output the Next Task Prompt and optimal model for Batch 4.
  > ```

---

### Batch 3 — Centralized GitHub Rate-Limit & Conditional-Request Layer (`githubClient.ts`)
`[Score: 7/10 | Tier: PRO | Depends on: Batch 1]`

- **Preflight Findings:**
  - Rate-limit checks are duplicated across `releaseStatus.ts`, `ciChecks.ts`, `ciChecksDispatch.ts`, `history.ts`, and `githubError.ts`, and none of them parse `Retry-After` or `x-ratelimit-reset` into structured backoff timing.
  - Polling endpoints never send `If-None-Match`, burning authenticated rate limit on every 6–8s poll even when nothing changed (GitHub `304 Not Modified` responses do not count against rate limits).
  - `shared/types.ts:281,319` still expose `'public_fallback'` on `actionsAccess`.
- **Implementation Logic:**
  1. Create `packages/edge-worker/src/utils/githubClient.ts` (< 200 lines, Pure Web APIs only):
     - `parseGitHubRateLimit(headers, status, bodyText, nowMs?)` -> `{ isRateLimited: boolean; remaining?: number; resetAtMs?: number; rateLimitResetAt?: string; retryAfterMs?: number }`:
       - Recognizes HTTP `429`, HTTP `403` with `x-ratelimit-remaining === '0'`, and secondary rate-limit / abuse bodies (`isRateLimitBody`).
       - Parses `Retry-After` (numeric seconds OR HTTP-date) first; otherwise computes `(x-ratelimit-reset * 1000) - nowMs` (adding 1s jitter floor, clamped to `[5_000, 300_000]` ms when rate-limited).
     - `githubRestFetch(url, options)` where `options = { token, method?, body?, etag?, accept?, headers? }`:
       - Always authenticates via `buildGithubRestHeaders(token, ...)` — **never** retries unauthenticated on `403`.
       - When `method === 'GET'` and `etag` is a non-empty string, attaches `'If-None-Match': etag`.
       - Returns `{ response, status, ok, notModified: status === 304, etag: response.headers?.get('etag') || undefined, rateLimit }`.
  2. Update `packages/edge-worker/src/utils/githubError.ts` (312L -> ~335L):
     - Add optional `retryAfterMs?: number` and `rateLimitResetAt?: string` to `NormalizedGitHubError` and `GitHubApiError`.
     - Extend `createGitHubHttpError(status, statusText, bodyText, headers?)` to call `parseGitHubRateLimit` and attach `retryAfterMs` / `rateLimitResetAt` + concrete wait seconds in `buildRateLimitHint`.
  3. Update `packages/edge-worker/src/utils/githubGraphQL.ts` (196L -> ~205L):
     - Pass `res.headers` into `createGitHubHttpError(res.status, res.statusText, text, res.headers)` on both GraphQL and REST fallback error paths.
  4. Update `shared/types.ts` (407L -> ~445L):
     - Narrow `actionsAccess?: 'ok' | 'unavailable'` (removing `'public_fallback'`) on `WorkerReleaseStatusResponse` and `WorkerCiChecksResponse`.
     - Add `etag?: string` to `WorkerReleaseStatusRequest` and `WorkerCiChecksRequest`.
     - Add `etag?: string`, `notModified?: boolean`, `retryAfterMs?: number`, `rateLimitResetAt?: string` to `WorkerReleaseStatusResponse` and `WorkerCiChecksResponse`.
- **Exit Gate (run sequentially):**
  1. `npm --prefix packages/edge-worker run typecheck`
  2. `npm --prefix packages/userscript-hud run typecheck` *(note: expected temporary type errors only if `public_fallback` references remain in Batch 4 files; confirm Batch 3 files compile cleanly before moving immediately to Batch 4)*
- **Next Task Prompt (output after Batch 3 passes):**
  > **Optimal Model for Batch 4:** **`FLASH` (`flash` + `#flash`)** — Score 6/10, wires existing Worker polling modules & HUD monitors to the Batch 3 contracts and removes `public_fallback` branches (shrinking files well below 500 lines).
  > ```text
  > #exec plan-20261212234649-zved 4
  > Execute Batch 4 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Scope: Wire releaseStatus.ts, ciChecks.ts, and ciChecksDispatch.ts to githubRestFetch (If-None-Match -> 304 Not Modified, Retry-After/x-ratelimit-reset backoff, remove all unauthenticated 403 public_fallback retries), wire hudDeployMonitor.ts & hudCiChecks.ts to cache ETag/run and respect retryAfterMs backoff, and update regression tests.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 4 gates sequentially, then output the Next Task Prompt and optimal model for Batch 5.
  > ```

---

### Batch 4 — Wire Polling Endpoints & HUD Monitors to `304`, Rate-Limit Backoff & Fail-Closed `403`
`[Score: 6/10 | Tier: FLASH | Depends on: Batch 3]`

- **Preflight Findings:**
  - `releaseStatus.ts:177-190` and `:326-353`, `ciChecks.ts:206-235`, and `ciChecksDispatch.ts:102-111` all perform unauthenticated `403` fallbacks that burn GitHub's strict 60 req/hr shared-IP unauthenticated limit on Cloudflare Worker egress IPs.
  - `hudDeployMonitor.ts:373` and `hudCiChecks.ts:286` always reschedule at fixed `pollIntervalMs` (8s / 6s) even when GitHub returns rate-limit backoff headers.
- **Implementation Logic:**
  1. `packages/edge-worker/src/modules/releaseStatus.ts` (440L -> ~375L):
     - Replace direct `fetch` calls for workflow runs with `githubRestFetch(runsUrl, { token: githubToken, etag: req.etag })`.
     - Remove both unauthenticated `403` fallback blocks (`public_fallback`).
     - If `result.notModified`, return `{ status: 'OK', workerVersion, actionsAccess: 'ok', notModified: true, etag: result.etag || req.etag, ...scriptInfo }`.
     - If `result.rateLimit.isRateLimited`, return `{ status: 'OK', workerVersion, actionsAccess: 'unavailable', run: null, retryAfterMs: result.rateLimit.retryAfterMs, rateLimitResetAt: result.rateLimit.rateLimitResetAt, errorMessage: ... }`.
     - On `200`, attach `etag: result.etag` to the response.
  2. `packages/edge-worker/src/modules/ciChecks.ts` (351L -> ~315L) & `packages/edge-worker/src/modules/ciChecksDispatch.ts` (263L -> ~250L):
     - Use `githubRestFetch` for workflow runs, fallback runs, `fetchLatestBranchHeadOid`, and `fetchBaselineRunId`.
     - Remove unauthenticated `403` fallback blocks in `ciChecks.ts` and `ciChecksDispatch.ts`.
     - On `status` `304 Not Modified`, return `{ status: 'OK', actionsAccess: 'ok', workflowFile: rawWorkflow, branch, notModified: true, etag: result.etag || req.etag, ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}) }`.
     - On rate-limit `403`/`429`, propagate `retryAfterMs` and `rateLimitResetAt`.
  3. HUD Polling Monitors (`workerClient.ts`, `deployMonitor.ts`, `hudDeployMonitor.ts`, `ciChecksMonitor.ts`, `hudCiChecks.ts`):
     - Pass `req.etag` in `requestReleaseStatus` and `requestCiChecks`.
     - Remove `'public_fallback'` from `DeployProgressInput.actionsAccess` and `CiCheckEvaluationInput.actionsAccess`.
     - In `hudDeployMonitor.ts` and `hudCiChecks.ts`: retain `lastRunsEtag` and `lastRun` in closure state during active polling (cleared on `stopPolling` / repo or branch change); send `etag: lastRunsEtag` on polls; when `res.notModified === true`, reuse `lastRun` so UI state stays steady without extra quota usage; when `res.retryAfterMs` is returned, compute `nextDelay = Math.max(pollIntervalMs, Math.min(res.retryAfterMs, 120_000))` and show the wait duration in the status message instead of hammering every 6–8s.
  4. Update regression suites (`test-release-status.mjs`, `test-ci-checks.mjs`, `test-merge-fallback-and-deploy-monitor.mjs`):
     - Replace `public_fallback` test cases with fail-closed `403` tests asserting `callCount === 1`, `actionsAccess === 'unavailable'`, and `Actions: Read` guidance.
     - Add tests verifying `If-None-Match` forwarding, `304 Not Modified` handling, and `Retry-After` / `x-ratelimit-reset` `retryAfterMs` calculation & HUD backoff scheduling.
- **Exit Gate (run sequentially):**
  1. `npm run typecheck`
  2. `node scripts/patches_and_tests/test-release-status.mjs`
  3. `node scripts/patches_and_tests/test-ci-checks.mjs`
  4. `node scripts/patches_and_tests/test-merge-fallback-and-deploy-monitor.mjs`
- **Next Task Prompt (output after Batch 4 passes):**
  > **Optimal Model for Batch 5:** **`FLASH` (`flash` + `#flash`)** — Score 5/10, cleanly scoped update distribution & polling cooldown fix across `updateChecker.ts`, `build-userscript.mjs`, `updateBanner.ts`, and `releaseStatus.ts`.
  > ```text
  > #exec plan-20261212234649-zved 5
  > Execute Batch 5 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Scope: Switch userscript update distribution to GitHub Release assets (releases/latest/download/gemini-bridge.user.js), remove ?t=${Date.now()} and no-cache busting against raw.githubusercontent.com, add ETag/If-None-Match (304) support in updateChecker.ts, restore the 6-hour startup check cooldown, and update releaseStatus.ts fetchPublishedScriptInfo to read /releases/latest.
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 5 gates sequentially, then output the Next Task Prompt and optimal model for Batch 6.
  > ```

---

### Batch 5 — Fix Userscript Update Distribution & Restore 6-Hour Startup Cooldown
`[Score: 5/10 | Tier: FLASH | Depends on: Batch 4]`

- **Preflight Findings:**
  - `packages/userscript-hud/src/services/updateChecker.ts:154` busts GitHub's CDN cache on every check with `${SCRIPT_SOURCE_URL}?t=${Date.now()}` + `Cache-Control: no-cache`, and line `200` bypasses the 6-hour cooldown on every single page load (`!options.startup`).
  - `packages/userscript-hud/scripts/build-userscript.mjs:38-39` points `@downloadURL`/`@updateURL` to `raw.githubusercontent.com/.../main/gemini-bridge.user.js`.
  - `packages/edge-worker/src/modules/releaseStatus.ts:164-223` fetches `gemini-bridge.user.js` from `raw.githubusercontent.com/{owner}/{repo}/{sha}/gemini-bridge.user.js`.
- **Implementation Logic:**
  1. `packages/userscript-hud/scripts/build-userscript.mjs` (159L):
     - Point `@downloadURL` and `@updateURL` to `https://github.com/alexanderpeschkaGit/githubgeminibridge/releases/latest/download/gemini-bridge.user.js`.
     - Replace `@connect raw.githubusercontent.com` with `@connect github.com`, `@connect objects.githubusercontent.com`, and `@connect release-assets.githubusercontent.com` (so Tampermonkey `GM_xmlhttpRequest` follows GitHub Release 302 redirects cleanly without prompting).
  2. `packages/userscript-hud/src/services/updateChecker.ts` (210L -> ~240L):
     - Point `SCRIPT_RELEASE_BASE_URL = 'https://github.com/alexanderpeschkaGit/githubgeminibridge/releases'` and `SCRIPT_SOURCE_URL = `${SCRIPT_RELEASE_BASE_URL}/latest/download/gemini-bridge.user.js``.
     - Update `buildUpdateUrl(version)` to return `${SCRIPT_RELEASE_BASE_URL}/download/v${encodeURIComponent(cleanVer)}/gemini-bridge.user.js` when a semver version is provided (immutable release URL, zero Fastly branch cache), falling back to `SCRIPT_SOURCE_URL`.
     - **Remove `?t=${Date.now()}`** and `Cache-Control: no-cache` / `Pragma: no-cache` / `cache: 'no-store'`.
     - Persist `LAST_CHECK_ETAG_KEY = 'script_update_etag'`; send `If-None-Match` when a cached ETag + cached latest version exist; treat HTTP `304 Not Modified` as a successful check returning the cached `latestVersion` and updating `LAST_CHECK_KEY`.
     - **Restore 6-hour startup cooldown:** In `checkForScriptUpdate(options)`, gate on `if (!options.force && !isUpdateCheckDue()) return null;` (removing the `!options.startup` bypass). Cached updates still light up immediately at startup via synchronous `getCachedLatestVersion()` hydration in `updateBanner.ts:316-327`, and manual `⟳` clicks continue passing `{ force: true }`.
  3. `packages/userscript-hud/src/ui/updateBanner.ts` (365L):
     - Update startup check comment (`void runCheck(false, true)`) to document that startup checks respect the 6-hour cooldown while cached updates hydrate synchronously; keep `notifyPublishedVersion` working with release versions.
  4. `packages/edge-worker/src/modules/releaseStatus.ts`:
     - Update `fetchPublishedScriptInfo()` to query `GET ${repoApiBase}/releases/latest` via `githubRestFetch` (extracting version from `tag_name.replace(/^v/i, '')` when the `gemini-bridge.user.js` asset is attached, plus `target_commitish` / release metadata), eliminating `raw.githubusercontent.com` fetches altogether.
  5. Update regression tests (`test-hud-update-check.mjs`, `test-hud-update-banner.mjs`, `test-apply-undo-redo-and-startup-update.mjs`, `test-release-status.mjs`):
     - Verify Release asset URLs, absence of `?t=` cache-busting, `If-None-Match` / `304` handling, and that `checkForScriptUpdate({ force: false, startup: true })` returns `null` during the 6-hour cooldown window while `{ force: true }` still runs immediately.
- **Exit Gate (run sequentially):**
  1. `npm run typecheck`
  2. `npm run build:hud`
  3. `node scripts/patches_and_tests/test-hud-update-check.mjs`
  4. `node scripts/patches_and_tests/test-hud-update-banner.mjs`
  5. `node scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`
- **Next Task Prompt (output after Batch 5 passes):**
  > **Optimal Model for Batch 6:** **`FLASH` (`flash` + `#flash`)** — Score 6/10, hardens both GitHub Actions workflows, keeps `bridgeChecksWorkflowTemplate.ts` byte-identical, stops committing `dist/` bundles to `main`, and removes `Workflows: write` from standard PAT setup.
  > ```text
  > #exec plan-20261212234649-zved 6
  > Execute Batch 6 of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Scope: Add Node/Python/Go/Rust dependency caching & drop contents: write from pull_request in bridge-checks.yml (keeping bridgeChecksWorkflowTemplate.ts byte-identical), update release-and-deploy.yml + .gitignore + deploy-all.mjs + server.mjs to publish gemini-bridge.user.js as a GitHub Release asset and stop committing dist/ bundles to main, and remove Workflows: write from standard PAT setup (githubError.ts + docs + tests).
  > Follow #flash Single-Action Protocol and < 500-line law. Run Batch 6 gates sequentially, then output the Next Task Prompt and optimal model for Batch 7 (Final Review).
  > ```

---

### Batch 6 — Harden GitHub Actions, Stop Committing `dist/` Bundles & Remove `Workflows: write` Requirement
`[Score: 6/10 | Tier: FLASH | Depends on: Batch 5]`

- **Preflight Findings:**
  - `.github/workflows/bridge-checks.yml:40-43` grants top-level `permissions: { contents: write }` to BOTH `workflow_dispatch` AND `pull_request` triggers, and installs Node/Python/Go/Rust dependencies uncached on every run.
  - Note: GitHub Actions `permissions:` cannot use dynamic `${{ ... }}` expressions, and `actions/setup-node@v4` with `cache: 'npm'` fails if a target repo has no `package-lock.json`!
  - `.github/workflows/release-and-deploy.yml:165-169`, `.gitignore:9-12,96-97`, and `scripts/deploy-all.mjs:64-67` track and commit `dist/` bundles (`packages/userscript-hud/dist/gemini-bridge.user.js`, `packages/edge-worker/dist/worker.mjs`, `packages/local-cli/dist/cli.mjs`) directly to `main`.
  - `README.md:40`, `howto.info:163`, `Gemini-to-GitHub-Bridge.info:39`, and `packages/edge-worker/src/utils/githubError.ts:111-114` tell users to grant `Workflows: Read and write` to the standard Worker PAT.
- **Implementation Logic:**
  1. `.github/workflows/bridge-checks.yml` & `packages/userscript-hud/src/services/bridgeChecksWorkflowTemplate.ts` (**must remain byte-identical**):
     - **Least-privilege permissions:** Set top-level `permissions: { contents: read }`. Keep PR checks in a `pull_request`-only job (`pr-checks`, inherits `contents: read`, never runs `Commit & Push Prettier Changes`) and move `workflow_dispatch` checks to `quality-checks` (`if: github.event_name == 'workflow_dispatch'`, job-level `permissions: { contents: write }` strictly for `workflow_dispatch` `prettier_mode == 'write'`). *(Alternative if keeping single-job structure would break `test-ci-checks.mjs`: verify job split in `test-ci-checks.mjs` so PR trigger can NEVER acquire `contents: write`!)*
     - **Multi-language dependency caching:**
       - In `Detect Repository Stacks`, also output `has_npm_lock` (`package-lock.json`), `has_pip_cache` (`requirements.txt` / `pyproject.toml`), `has_go_sum` (`go.sum` / `go.mod`), and `has_cargo_toml` (`Cargo.toml`).
       - Node: use `actions/setup-node@v4` with `cache: 'npm'` when `has_npm_lock == 'true'`, plus `actions/cache@v4` on `~/.npm` keyed by `hashFiles('**/package.json')` when `has_node == 'true' && has_npm_lock != 'true'`.
       - Python: `actions/setup-python@v5` with `cache: 'pip'` when `has_pip_cache == 'true'` (fallback without `cache` if only loose `.py` files exist).
       - Go: `actions/setup-go@v5` with `cache: true`.
       - Rust: `actions/cache@v4` for `~/.cargo/bin/`, `~/.cargo/registry/index/`, `~/.cargo/registry/cache/`, `~/.cargo/git/db/`, and `target/` keyed on `hashFiles('**/Cargo.lock', '**/Cargo.toml')`.
  2. `.github/workflows/release-and-deploy.yml`:
     - Add npm dependency caching (`actions/cache@v4` on `~/.npm` keyed on `packages/edge-worker/package.json` + `package.json`).
     - In `Commit & Push`, stage **only** `shared/version.ts` (stop committing `packages/userscript-hud/dist/gemini-bridge.user.js`, `packages/edge-worker/dist/worker.mjs`, `packages/local-cli/dist/cli.mjs`, and root `gemini-bridge.user.js`).
     - Add `Publish GitHub Release Asset` step (running after regression tests pass, using `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`): creates or updates tag/release `v${VERSION}` and uploads `packages/userscript-hud/dist/gemini-bridge.user.js#gemini-bridge.user.js` (`gh release view "v${VERSION}" && gh release upload "v${VERSION}" packages/userscript-hud/dist/gemini-bridge.user.js --clobber || gh release create "v${VERSION}" packages/userscript-hud/dist/gemini-bridge.user.js --title "v${VERSION}" --generate-notes`).
  3. `.gitignore`, `scripts/deploy-all.mjs`, `server.mjs`, `packages/userscript-hud/scripts/build-userscript.mjs`:
     - `.gitignore`: Remove `!packages/*/dist/`, `!packages/*/dist/*.mjs`, `!packages/*/dist/*.js`, `!packages/*/dist/*.user.js`, `!gemini-bridge.user.js`, `!packages/userscript-hud/dist/gemini-bridge.user.js` so `dist/` and built userscript bundles stay ignored.
     - `scripts/deploy-all.mjs`: Remove `dist/*` and `gemini-bridge.user.js` from `git add` (stage only `shared/version.ts` and `scripts/patches_and_tests/worker-baseline.json`) and upload the built userscript to GitHub Releases via `gh release`.
     - `server.mjs`: Serve `/gemini-bridge.user.js` from `packages/userscript-hud/dist/gemini-bridge.user.js` (with fallback to root `gemini-bridge.user.js`).
  4. Remove `Workflows: write` from standard PAT setup:
     - `packages/edge-worker/src/utils/githubError.ts`: Update `buildWorkflowAuthFixHint()` to guide users that modifying `.github/workflows/*` is intentionally blocked under the standard least-privilege `GITHUB_PAT` setup (edit workflow files locally or via GitHub's web editor / PR instead of adding `Workflows: write` to the Worker PAT).
     - Update `README.md`, `howto.info`, and `Gemini-to-GitHub-Bridge.info` to remove `Workflows: Read and write` from standard PAT instructions, document the GitHub Release asset install URL, and document that `dist/` bundles are no longer committed to `main`.
  5. Update tests & smoke probes (`test-ci-checks.mjs`, `test-release-workflow.mjs`, `test-target-branch-concurrency.mjs`, `test-branch-merge.mjs`, `test-apply-undo-redo-and-startup-update.mjs`, `worker-smoke.mjs`) to enforce:
     - `pull_request` job has `contents: read` (never `contents: write`); caching steps exist; `bridgeChecksWorkflowTemplate.ts` is byte-identical to `.github/workflows/bridge-checks.yml`.
     - `release-and-deploy.yml` never stages `dist/` files and publishes the GitHub Release asset.
     - `buildWorkflowAuthFixHint` reflects least-privilege guidance without demanding `Workflows: Read and write` on standard PATs.
     - `worker-smoke.mjs` Probes 8 & 10 verify freshly built `packages/userscript-hud/dist/gemini-bridge.user.js` and `packages/local-cli/dist/cli.mjs` without requiring tracked root `gemini-bridge.user.js`.
- **Exit Gate (run sequentially):**
  1. `npm run typecheck`
  2. `npm run build`
  3. `node scripts/patches_and_tests/test-ci-checks.mjs`
  4. `node scripts/patches_and_tests/test-release-workflow.mjs`
  5. `node scripts/patches_and_tests/test-branch-merge.mjs`
  6. `node scripts/patches_and_tests/test-target-branch-concurrency.mjs`
- **Next Task Prompt (output after Batch 6 passes):**
  > **Optimal Model for Batch 7 (Final Review):** **`PRO` (`pro` / Argon High)** — Score 8/10, Red-Team security audit, full invariant verification, full 35+ regression + 14 smoke probe run, and architecture docs sync.
  > ```text
  > #review plan-20261212234649-zved
  > Execute Batch 7 (Final Security & Regression Review) of plans/05_PHASE1_GITHUB_SAFETY_HARDENING_PLAN.md (planId: plan-20261212234649-zved).
  > Audit every Acceptance & Invariant Checklist item with file:line citations ([PASS | FAIL | WARNING]), verify < 500-line compliance (Probe 10), run npm run typecheck, npm run build, and npm run test:all sequentially, sync agents.md & .agents/rules/*.md if needed, and report final readiness + Hard-Stop checklist before any git push or wrangler deploy.
  > ```

---

### Batch 7 (Last Step) — Final Security, Invariant & Full Regression Review (`#review`)
`[Score: 8/10 | Tier: PRO | Depends on: Batches 1–6]`

- **Role:** Red-Team Security Auditor & Release Gatekeeper (`.agents/skills/review/SKILL.md` Checklist-Driven Audit Mode).
- **Audit Steps:**
  1. **Point-by-Point Invariant Audit:** Verify every item in Section 6 (Acceptance & Invariant Checklist) against disk with exact `file:line` citations and produce a `[PASS | FAIL | WARNING]` table.
  2. **Security Surface Scan:**
     - Confirm zero `Access-Control-Allow-Origin: *` in `packages/edge-worker/src/`.
     - Confirm zero `/graphql` proxy route in `packages/edge-worker/src/index.ts`.
     - Confirm zero `localStorage.setItem` on `worker_secret` / `account1_worker_secret` in `packages/userscript-hud/src/`.
     - Confirm zero `public_fallback` or unauthenticated `403` retry in `packages/edge-worker/src/`.
     - Confirm zero `?t=` cache-busting against `raw.githubusercontent.com` and restored 6-hour startup check cooldown in `updateChecker.ts`.
     - Confirm `pull_request` trigger in `bridge-checks.yml` cannot acquire `contents: write`, dependency caching is present, and `release-and-deploy.yml` publishes `gemini-bridge.user.js` as a GitHub Release asset without committing `dist/` bundles.
     - Confirm standard PAT documentation and error hints do not require `Workflows: write`.
  3. **Full Verification Gate (sequential, Single-Action Protocol):**
     1. `npm run typecheck`
     2. `npm run build`
     3. `npm run test:all` (all 35+ regression suites + 14 smoke probes including Probe 10 `< 500`-line check)
  4. **Docs/Rules Sync (if any contract drifted):** Update `agents.md`, `.agents/rules/edge-worker-architecture.md`, and `.agents/rules/userscript-shadow-hud.md` to reflect `/api/branch-head`, CORS allowlist, GM-only `worker_secret`, Release asset distribution, 6-hour startup cooldown, `If-None-Match`/`304`, and hardened GitHub Actions.
  5. **Verdict & Hard-Stop Handoff:** Emit `1. Verdict: [PASS | BLOCKING_ISSUES]`, `2. Findings`, and remind the user of manual Hard Stops (`git push`, `npx wrangler deploy`, creating/verifying first GitHub Release asset, and rotating/trimming `GITHUB_PAT` to drop `Workflows: write` if previously granted).

---

## 2. File Inventory & Anchor Snippets

### Batch 1 (`PRO`)
1. `shared/types.ts`
   - Anchor: `export interface WorkerHistoryResponse {` (after line 361) → add `WorkerBranchHeadRequest` and `WorkerBranchHeadResponse`.
2. `packages/edge-worker/src/utils/cors.ts` *(new file)*
   - Exports `resolveCorsHeaders(request, env)` and `handleCorsPreflight(request, env)`.
3. `packages/edge-worker/src/modules/branchHead.ts` *(new file)*
   - Exports `handleBranchHeadRequest(req, githubToken)` using `parseRepoOwner`, `SAFE_REPO_SEGMENT_PATTERN`, `normalizeBranchName`, `isValidBranchName`, `getBranchHeadOid`, `classifyGitHubError`.
4. `packages/edge-worker/src/index.ts`
   - Anchor 1 (L24-42): `import { executeGraphQL, classifyGitHubError } from './utils/github';` & `const CORS_HEADERS: Record<string, string> = {` → remove `executeGraphQL`, switch to per-request `resolveCorsHeaders`.
   - Anchor 2 (L103-108): `if (request.method === 'OPTIONS') {` → delegate to `handleCorsPreflight(request, env)`.
   - Anchor 3 (L220-232): `// 7. Raw GraphQL Proxy Endpoint` → remove `/graphql`, add `POST /api/branch-head`.
5. `scripts/patches_and_tests/test-worker-security-hygiene.mjs`
   - Anchor (L370-374): append `/graphql` removal, `/api/branch-head`, and CORS allowlist/denylist tests.

### Batch 2 (`FLASH`)
6. `packages/userscript-hud/src/services/storage.ts`
   - Anchor 1 (L27-51): `export function getStoredValue(key: string, defaultValue = ''): string {` → gate `GM_ONLY_SECRET_KEYS` strictly to `GM_getValue` + scrub `localStorage`.
   - Anchor 2 (L74-91): `export function setStoredValue(key: string, value: string): void {` → never write `GM_ONLY_SECRET_KEYS` to `localStorage`; call `localStorage.removeItem('gemini_bridge_' + key)`.
7. `packages/userscript-hud/src/services/workerClient.ts`
   - Anchor (L283-326): `export function buildBranchHeadRequestBody(`, `export function extractBranchHeadOid(`, `export async function requestBranchHead(` → target `POST ${cfg.workerUrl}/api/branch-head`.
8. `scripts/dev-server-ui.mjs`
   - Anchor (L698): `<td><code>/push</code>, <code>/commit</code>, <code>/graphql</code></td>` → replace `/graphql` with `/api/branch-head`.
9. `scripts/patches_and_tests/test-hud-oid-scope.mjs` & `scripts/patches_and_tests/test-live-patch-e2e.mjs`
   - Anchor (`test-hud-oid-scope.mjs:236-278`): migrate `/graphql` assertions to `/api/branch-head` + add `worker_secret` GM-only / `localStorage`-scrub test.

### Batch 3 (`PRO`)
10. `packages/edge-worker/src/utils/githubClient.ts` *(new file)*
    - Exports `parseGitHubRateLimit`, `githubRestFetch`, `GitHubRateLimitInfo`, `GitHubRestFetchResult`.
11. `packages/edge-worker/src/utils/githubError.ts`
    - Anchor 1 (L3-10, L33-56): `export interface NormalizedGitHubError` & `export class GitHubApiError` → add `retryAfterMs?`, `rateLimitResetAt?`.
    - Anchor 2 (L278-288): `export function createGitHubHttpError(` → accept optional `headers?: Headers` and populate backoff fields.
12. `packages/edge-worker/src/utils/githubGraphQL.ts`
    - Anchor (L33-36, L135-138): `throw createGitHubHttpError(res.status, res.statusText, text);` → pass `res.headers`.
13. `shared/types.ts`
    - Anchor 1 (L259-286): `WorkerReleaseStatusRequest` / `WorkerReleaseStatusResponse` → remove `'public_fallback'`, add `etag?`, `notModified?`, `retryAfterMs?`, `rateLimitResetAt?`.
    - Anchor 2 (L304-334): `WorkerCiChecksRequest` / `WorkerCiChecksResponse` → remove `'public_fallback'`, add `etag?`, `notModified?`, `retryAfterMs?`, `rateLimitResetAt?`.

### Batch 4 (`FLASH`)
14. `packages/edge-worker/src/modules/releaseStatus.ts`
    - Anchor 1 (L173-190): `if (refRes.status === 403 && githubToken)` → remove unauthenticated retry, use `githubRestFetch`.
    - Anchor 2 (L309-354): `let res = await fetch(runsUrl, ...)` → use `githubRestFetch` with `req.etag`, handle `304`, remove `public_fallback`, return `retryAfterMs`/`rateLimitResetAt`.
15. `packages/edge-worker/src/modules/ciChecks.ts`
    - Anchor (L195-248): `let res = await fetch(workflowRunsUrl, ...)` → use `githubRestFetch` with `req.etag`, handle `304`, remove `public_fallback`, return `retryAfterMs`/`rateLimitResetAt`.
16. `packages/edge-worker/src/modules/ciChecksDispatch.ts`
    - Anchor (L91-121, L123-145, L226-232): remove unauthenticated `403` fallback in `fetchLatestBranchHeadOid`; use `githubRestFetch` and surface `retryAfterMs`/`rateLimitResetAt`.
17. `packages/userscript-hud/src/services/workerClient.ts`, `packages/userscript-hud/src/services/deployMonitor.ts`, `packages/userscript-hud/src/ui/hudDeployMonitor.ts`, `packages/userscript-hud/src/services/ciChecksMonitor.ts`, `packages/userscript-hud/src/ui/hudCiChecks.ts`
    - Anchors: `requestReleaseStatus` (`workerClient.ts:237`), `requestCiChecks` (`workerClient.ts:252`), `actionsAccess?:` (`deployMonitor.ts:89`, `ciChecksMonitor.ts:27`), `scheduleNextPoll(pollIntervalMs)` (`hudDeployMonitor.ts:373`, `hudCiChecks.ts:286`).
18. `scripts/patches_and_tests/test-release-status.mjs`, `scripts/patches_and_tests/test-ci-checks.mjs`, `scripts/patches_and_tests/test-merge-fallback-and-deploy-monitor.mjs`
    - Anchors: `assert.equal(res.actionsAccess, 'public_fallback')` → update to fail-closed `unavailable` + add `304` and backoff tests.

### Batch 5 (`FLASH`)
19. `packages/userscript-hud/scripts/build-userscript.mjs`
    - Anchor (L37-39): `@connect raw.githubusercontent.com`, `@downloadURL`, `@updateURL` → switch to GitHub Releases asset URLs & `@connect` hosts.
20. `packages/userscript-hud/src/services/updateChecker.ts`
    - Anchor 1 (L12-13, L96-101): `SCRIPT_RAW_BASE_URL`, `SCRIPT_SOURCE_URL`, `buildUpdateUrl` → GitHub Releases URLs.
    - Anchor 2 (L109-158): `readText`, `fetchLatestScriptVersion` → remove `?t=${Date.now()}` & `no-cache`, add `If-None-Match` / `304` ETag caching.
    - Anchor 3 (L197-209): `if (!options.force && !options.startup && !isUpdateCheckDue()) return null;` → restore 6h cooldown (`if (!options.force && !isUpdateCheckDue()) return null;`).
21. `packages/userscript-hud/src/ui/updateBanner.ts`
    - Anchor (L330-332): startup comment & call `void runCheck(false, true);`.
22. `packages/edge-worker/src/modules/releaseStatus.ts`
    - Anchor (L164-223): `async function fetchPublishedScriptInfo(` → query `GET ${repoApiBase}/releases/latest` via `githubRestFetch` instead of `raw.githubusercontent.com`.
23. `scripts/patches_and_tests/test-hud-update-check.mjs`, `scripts/patches_and_tests/test-hud-update-banner.mjs`, `scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`, `scripts/patches_and_tests/test-release-status.mjs`
    - Update URL assertions, add ETag/304 & 6h startup cooldown regressions.

### Batch 6 (`FLASH`)
24. `.github/workflows/bridge-checks.yml` & `packages/userscript-hud/src/services/bridgeChecksWorkflowTemplate.ts`
    - Anchor 1 (L40-54): `pull_request:` + `permissions: contents: write` → top-level `contents: read`, separate read-only PR job vs `workflow_dispatch` write job.
    - Anchor 2 (L62-103): `Detect Repository Stacks`, `Setup Node.js`, `Setup Python`, `Setup Go`, `Setup Rust` → add multi-stack dependency caching (`cache: 'npm'` / `~/.npm`, `cache: 'pip'`, `cache: true`, Rust cargo cache).
25. `.github/workflows/release-and-deploy.yml`
    - Anchor 1 (L54-61): add npm cache.
    - Anchor 2 (L161-177): stage only `shared/version.ts` (drop all `dist/*` & `gemini-bridge.user.js` from `git add`); add `Publish GitHub Release Asset` step (`gh release create/upload`).
26. `.gitignore`, `scripts/deploy-all.mjs`, `server.mjs`
    - Anchors: `.gitignore:8-12,95-97`, `scripts/deploy-all.mjs:61-69`, `server.mjs:14,179`.
27. `packages/edge-worker/src/utils/githubError.ts`
    - Anchor (L111-114): `export function buildWorkflowAuthFixHint(` → remove standard-PAT `Workflows: Read and write` instruction.
28. `README.md`, `howto.info`, `Gemini-to-GitHub-Bridge.info`
    - Anchors: `README.md:40,90,98-105`, `howto.info:163`, `Gemini-to-GitHub-Bridge.info:39,50`.
29. `scripts/patches_and_tests/test-ci-checks.mjs`, `scripts/patches_and_tests/test-release-workflow.mjs`, `scripts/patches_and_tests/test-target-branch-concurrency.mjs`, `scripts/patches_and_tests/test-branch-merge.mjs`, `scripts/patches_and_tests/test-apply-undo-redo-and-startup-update.mjs`, `scripts/patches_and_tests/worker-smoke.mjs`
    - Update workflow, PAT hint, and `dist/` tracking assertions.

### Batch 7 (`PRO` — Review & Rule Sync)
30. `agents.md`, `.agents/rules/edge-worker-architecture.md`, `.agents/rules/userscript-shadow-hud.md`
    - Sync documented routes (`/api/branch-head`, removed `/graphql`), CORS allowlist, GM-only `worker_secret`, Release asset distribution, 6h startup cooldown, `If-None-Match`/`304`, and hardened GitHub Actions.

---

## 3. Risk & Complexity Analysis

| Batch | Score | Tier | Primary Risk & Mitigation |
| :--- | :---: | :---: | :--- |
| Batch 1 | 7/10 | `PRO` | Breaking CORS for AI Studio/local dev (`localhost`/`127.0.0.1`) or non-browser callers (CLI/Webhooks). *Mitigation:* Allow exact origins + local dev regex + pass-through when `Origin` header is absent; unit-test all cases in `test-worker-security-hygiene.mjs`. |
| Batch 2 | 5/10 | `FLASH` | Existing users with `worker_secret` only in `localStorage` or tests mocking `localStorage` without `GM_getValue`. *Mitigation:* Keep `GM_getValue`/`GM_setValue` primary (Tampermonkey always provides it), scrub `localStorage` on read/write, and update HUD unit tests to use `gmStore`. |
| Batch 3 | 7/10 | `PRO` | Subtle `304` handling (empty response body — calling `res.json()` on `304` throws!) and `Retry-After` HTTP-date vs delta-seconds parsing. *Mitigation:* Centralize `notModified: status === 304` guard in `githubClient.ts` before any body parsing; clamp backoff cleanly. |
| Batch 4 | 6/10 | `FLASH` | File-size `< 500` line ceiling on `releaseStatus.ts` (440L), `hudDeployMonitor.ts` (463L), and `hudCiChecks.ts` (432L). *Mitigation:* Removing `public_fallback` shrinks Worker modules; keep HUD backoff helper concise (< 15 lines each) and verify via Probe 10. |
| Batch 5 | 5/10 | `FLASH` | Tampermonkey `@connect` prompt when GitHub Releases redirects to `objects.githubusercontent.com` / `release-assets.githubusercontent.com`. *Mitigation:* Explicitly list all 3 release hosts in `@connect` banner and keep `buildUpdateUrl` pointing to immutable release tag URLs. |
| Batch 6 | 6/10 | `FLASH` | `actions/setup-node@v4` `cache: 'npm'` crashes on target repos without `package-lock.json`; `bridgeChecksWorkflowTemplate.ts` byte-identity check fails on any mismatch. *Mitigation:* Gate `cache: 'npm'` on `has_npm_lock == 'true'` with `actions/cache@v4` fallback, and sync template verbatim. |
| Batch 7 | 8/10 | `PRO` | Cross-batch drift or missed regression in any of the 35+ test suites. *Mitigation:* Mandatory full `npm run typecheck`, `npm run build`, `npm run test:all`, plus Red-Team point-by-point invariant table. |

---

## 4. Optimization Hint

- **Disjoint Parallel Opportunity (`#exec-wave`):** After **Batch 1** completes, **Batch 2** (HUD `storage.ts` + `workerClient.ts`) and **Batch 3** (Worker `githubClient.ts` + `githubError.ts` + `githubGraphQL.ts` + `shared/types.ts` polling fields) have **disjoint file inventories** and can execute in parallel in Wave 2 before converging into Batch 4!
- **Sequential Alternative (`#exec`):** If running single-agent / budget-friendly, execute Batches `1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7` strictly in order using each batch's **Next Task Prompt** and switching models (`PRO` for 1, 3, 7; `FLASH` for 2, 4, 5, 6).

---

## 5. Checkpoint Policy

- **Touched Packages:** `packages/edge-worker`, `packages/userscript-hud`, `shared`, `.github/workflows`, `scripts`.
- **Intermediate Gate (after each Batch 1–6):** Run package-scoped `npm --prefix packages/<pkg> run typecheck` + targeted regression script(s) sequentially (Single-Action Protocol — never chain with `&&`/`;`). No version bump until Batch 7 passes.
- **Final Gate (Batch 7):**
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run test:all` (35+ regressions + 14 smoke probes)
- **Hard Stops (always confirm with user):** `git push`, `npx wrangler deploy`, publishing the initial GitHub Release tag, and removing `Workflows: write` from the live GitHub PAT in GitHub settings.

---

## 6. Acceptance & Invariant Checklist (Verified in Batch 7)

1. **Update Distribution & 6h Cooldown:** `gemini-bridge.user.js` `@downloadURL`/`@updateURL` and `updateChecker.ts` target GitHub Release assets; zero `?t=${Date.now()}` or `no-cache` requests against `raw.githubusercontent.com`; `If-None-Match` / `304` works; `checkForScriptUpdate({ force: false, startup: true })` respects the 6-hour cooldown.
2. **Centralized Rate-Limit & Conditional Polling:** Worker polling endpoints (`/api/release-status`, `/api/ci-checks`) route through `githubRestFetch`, send `If-None-Match` and return `notModified: true` on `304`, never retry unauthenticated on `403` (zero `public_fallback`), and parse `Retry-After` / `x-ratelimit-reset` into `retryAfterMs` respected by HUD polling loops.
3. **Worker & HUD Secret Lockdown:** `POST /graphql` returns `404`; `POST /api/branch-head` serves read-only HEAD lookups with strict validation; Worker CORS restricts origins strictly to `https://gemini.google.com`, `https://aistudio.google.com`, and local dev origins (zero `*`); `worker_secret` is strictly stored in `GM_setValue`/`GM_getValue` and scrubbed from `localStorage`.
4. **Hardened GitHub Actions & Zero `dist/` Commits:** `bridge-checks.yml` (byte-identical to `bridgeChecksWorkflowTemplate.ts`) caches Node/Python/Go/Rust dependencies and never grants `contents: write` to `pull_request`; `release-and-deploy.yml` publishes `gemini-bridge.user.js` as a GitHub Release asset and never commits `dist/` bundles to `main`; standard PAT setup docs and `buildWorkflowAuthFixHint` no longer require `Workflows: write`.
5. **Codebase Health & `< 500`-Line Law:** `npm run typecheck`, `npm run build`, and `npm run test:all` (including Probe 10 `< 500`-line check across all active `.ts` files) pass with zero errors.
