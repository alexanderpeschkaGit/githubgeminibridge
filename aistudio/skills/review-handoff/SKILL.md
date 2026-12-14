# AI Studio Review & Handoff (`#review`, `#handoff`)

## `#review` (Read-Only Audit)
Do not modify files. Audit on-disk code with `file:line` citations across:
- **Edge-Worker Security & Runtime:** Constant-time `WORKER_SECRET`/`BRIDGE_SECRET`, strict CORS allowlist (`utils/cors.ts`, never `*`), fail-closed GitHub `403` (zero unauthenticated fallback), zero Node.js imports, 1-subrequest tarball streaming & 128 MB RAM header-level skip (`mixerTarScan.ts`).
- **Shadow-DOM HUD Isolation:** `#gemini-edge-hud-root` on `document.documentElement` (`spaMountGuard.ts`), Trusted-Types safe (no raw `innerHTML` or `'default'` pass-through), `GM_xmlhttpRequest` CSP bypass, `worker_secret` in `GM_*` only (never `localStorage`), zero `GITHUB_PAT` in browser.
- **Patcher, Linter & Concurrency:** Separate Source/Target HEAD OID concurrency tokens, `shared/repoPaths.ts` canonicalization before GitHub calls, `validateNoPlaceholders`, non-fail-fast JSX/TS-safe syntax scanner (`linter.ts`/`syntaxScanner.ts`), and `harvesterGuards.ts` anti-self-scrape.
- **SSOT, Hygiene & Paths:** Sole version source in `shared/version.ts` (`BRIDGE_VERSION`, sub-package manifests `"0.0.0"`), `.github/workflows/bridge-checks.yml` byte parity with `bridgeChecksWorkflowTemplate.ts`, zero preview scaffolding leaks, and doc/skill path integrity.
- **Modularity Ceiling:** `< 500` lines hard cap (`300–499` warn) across `packages/` and `shared/` (verified by `npm run test:smoke` Probe 10).

## `#handoff` (`.tmp/aistudio_handoff.md`, `< 50` Lines)
Write a concise handoff checkpoint containing only:
1. Goal & plan path (`.tmp/plans/<planId>.md`)
2. Completed files + resulting line counts
3. Changed interfaces/signatures & locked decisions
4. Last passing verification gate(s)
5. Exact next batch/step + copy-pasteable launcher prompt
