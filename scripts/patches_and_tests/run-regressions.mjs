#!/usr/bin/env node
/**
 * Consolidated local regression gate.
 *
 * Runs the local regression suites (prompt contract, harvest dedupe, target-branch
 * concurrency, metadata budgets, local CLI and webhook) sequentially as child
 * processes. The live-endpoint smoke suite is NOT part of
 * the default gate: it needs network access to the deployed worker, so it stays
 * an explicit invocation (`--include-smoke`) instead of silently degrading the
 * local result. When included, its JSON artifact is written to a throwaway file
 * so `worker-baseline.json` is never overwritten by this runner.
 *
 * Usage:
 *   node scripts/patches_and_tests/run-regressions.mjs
 *   node scripts/patches_and_tests/run-regressions.mjs --include-smoke [--verbose]
 *   node scripts/patches_and_tests/run-regressions.mjs --skip-smoke
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SCRIPTS_DIR = path.join(ROOT, 'scripts/patches_and_tests');
const SMOKE_ARTIFACT = 'scripts/patches_and_tests/.run-regressions-smoke.json';
const DEFAULT_TIMEOUT_MS = 300_000;

const LOCAL_SUITES = [
  {
    id: 'v2-prompt-contract',
    script: 'test-v2-prompt-contract.mjs',
    finding: 'V2 payload schema is executable (embedded + standalone prompts parsed by the harvester)',
  },
  {
    id: 'harvest-dedupe',
    script: 'test-harvest-dedupe.mjs',
    finding: 'Content-derived patch ids: one queue entry per distinct patch, re-renders never duplicate',
  },
  {
    id: 'hud-canvas-and-review',
    script: 'test-hud-canvas-and-review.mjs',
    finding:
      'Scoped Canvas harvester, reload-safe revision-pending restoration, default-scoped review keys, unified holistic Apply All, LOCAL_HEAD_MISMATCH handling, and zero default TT policy',
  },
  {
    id: 'self-healing-diagnostics',
    script: 'test-self-healing-diagnostics.mjs',
    finding:
      'Ground-truth preflight diagnostics, batch retention, closest-match hints, and manual-only repair prompt contracts',
  },
  {
    id: 'target-branch-concurrency',
    script: 'test-target-branch-concurrency.mjs',
    finding: 'Existing target branches patched on their snapshot with separate source/target OIDs',
  },
  {
    id: 'hud-oid-scope',
    script: 'test-hud-oid-scope.mjs',
    finding: 'Persisted patch OIDs are repo+branch scoped (no false GIT_CONFLICT after config switches)',
  },
  {
    id: 'hud-update-check',
    script: 'test-hud-update-check.mjs',
    finding: 'HUD detects published userscript updates (metadata parse, numeric semver order, update URL)',
  },
  {
    id: 'hud-update-banner',
    script: 'test-hud-update-banner.mjs',
    finding: 'Install click retires the update banner; manual check results never stick in the panel',
  },
  {
    id: 'hud-trigger-drag',
    script: 'test-hud-trigger-drag.mjs',
    finding:
      'Compact hover-expanding trigger, Pointer-Event drag clamping, hud_trigger_pos persistence, and smart panel anchoring',
  },
  {
    id: 'hud-repo-mismatch',
    script: 'test-hud-repo-mismatch.mjs',
    finding:
      'Chat/AI Studio repo context detection, conversation binding LRU, and non-blocking offensive mismatch warning popup',
  },
  {
    id: 'hud-spa-mount-guard',
    script: 'test-hud-spa-mount-guard.mjs',
    finding:
      'HUD mounts on documentElement, survives SPA navigations/hydration detachment, propagates CSP nonce/adoptedStyleSheets, and cancels stale route settle timers',
  },
  {
    id: 'patch-idempotence',
    script: 'test-patch-idempotence.mjs',
    finding: 'Insert-style patches re-apply as NO_CHANGES_NEEDED (no duplicated lines), replace-style stays idempotent',
  },
  {
    id: 'recent-commits-opt-in',
    script: 'test-recent-commits-opt-in.mjs',
    finding: 'Recent commits opt-in with one-time migration and persisted user choice',
  },
  {
    id: 'only-last-commits',
    script: 'test-only-last-commits.mjs',
    finding:
      'Only-last-commits changed-file allowlist, hard-error contract, 24k metadata cap, 1..50 clamping and HUD wiring',
  },
  {
    id: 'only-last-commits-diff',
    script: 'test-only-last-commits-diff.mjs',
    finding:
      'Only-mode platform-adaptive commit diffs, opt-in monorepo related files, zero extra subrequests, and Part-1 budget safety',
  },
  {
    id: 'mix-include-files',
    script: 'test-mix-extra-files.mjs',
    finding:
      'Explicit additional files bypass soft mix filters, survive ignore parsing, get truncation priority, and report missing paths',
  },
  {
    id: 'metadata-budget-hard-limit',
    script: 'test-metadata-budget-hard-limit.mjs',
    finding: 'Capped metadata and absolute 100k part ceiling',
  },
  {
    id: 'mix-tarball-404',
    script: 'test-mix-tarball-404.mjs',
    finding: 'Tarball 404 names the missing branch (with default hint) or repo/token access',
  },
  {
    id: 'mix-continuation-and-hud-layout',
    script: 'test-mix-continuation-and-hud-layout.mjs',
    finding:
      'Pre-packed RepoMix continuation parts (11..50) obey 100k ceiling and 4-row compact HUD dropdown/toggles work without innerHTML',
  },
  {
    id: 'mix-capacity',
    script: 'test-mix-capacity.mjs',
    finding:
      'Negation excludes, noise ignores, CRLF normalization, greedy backfill, compact parts 2..N, and unrecoverable-only manifest',
  },
  {
    id: 'mix-empty-and-missing-includes',
    script: 'test-mix-empty-and-missing-includes.mjs',
    finding: 'Zero-file RepoMix guard, missing include-path detection and HUD no-injection wiring',
  },
  {
    id: 'aistudio-platform-limits',
    script: 'test-aistudio-platform-limits.mjs',
    finding:
      'Platform-adaptive RepoMix limits (Gemini 100k/10+40 vs AI Studio 1M/50+100), ladder escalation, and HUD platform/storage isolation',
  },
  {
    id: 'hud-mix-injector',
    script: 'test-hud-mix-injector.mjs',
    finding:
      'Async batched RepoMix paste (5/frame, background-tab/no-rAF safe), auto-submit selector specificity, and continueMixBtn re-entrancy/reset guards',
  },
  {
    id: 'path-normalization',
    script: 'test-path-normalization.mjs',
    finding: 'Repo-relative paths are canonicalized before GraphQL blob reads/commits; no invented default path',
  },
  {
    id: 'jsx-syntax-scan',
    script: 'test-jsx-syntax-scan.mjs',
    finding: 'Valid JSX passes preflight while real syntax/conflict-marker defects are still reported',
  },
  {
    id: 'local-cli',
    script: 'test-local-cli.mjs',
    finding: 'Local CLI argument/preflight contracts',
  },
  {
    id: 'webhook-worker',
    script: 'test-webhook-worker.mjs',
    finding: 'Webhook HMAC validation, fail-closed author_association, comments_url origin lock, and async bridge',
  },
  {
    id: 'worker-security-hygiene',
    script: 'test-worker-security-hygiene.mjs',
    finding:
      'Preflight ReDoS/regex hardening, XML attribute escaping + coveredPaths, and linear multi-chunk tar streaming',
  },
  {
    id: 'release-workflow',
    script: 'test-release-workflow.mjs',
    finding:
      'Release GitHub Action YAML safety (no secrets in if:, [skip ci] loop guard, step-scoped CF token), bump-resolution matrix, isolated lockstep build, and smoke parity flags',
  },
  {
    id: 'release-status',
    script: 'test-release-status.mjs',
    finding:
      'Edge Worker POST /api/release-status exact headSha matching, public 403->200 fallback, private 403->404 Actions: Read preservation, failed step extraction, validation, and auth gate',
  },
  {
    id: 'branch-merge',
    script: 'test-branch-merge.mjs',
    finding:
      'Edge Worker POST /api/merge forbidden-file preflight, dry-run, Squash & Merge + branch deletion, conflict/empty-diff handling, and HUD inline Merge button transitions',
  },
  {
    id: 'mix-scope-modes',
    script: 'test-mix-scope-modes.mjs',
    finding:
      'Explicit Only vs. Additive RepoMix scope checkboxes (2x2 onlyIncludePaths x onlyIncludeFiles) across normal & onlyLastCommits modes, Worker tar/diff filters, and HUD storage/bindings',
  },
  {
    id: 'apply-undo-redo-and-startup-update',
    script: 'test-apply-undo-redo-and-startup-update.mjs',
    finding:
      'Hybrid Git Undo/Redo (/api/history ref rollback + protected-branch commit fallback), persisted per-repo/branch multi-step stack, and startup update lighting on header button and collapsed trigger',
  },
  {
    id: 'merge-fallback-and-deploy-monitor',
    script: 'test-merge-fallback-and-deploy-monitor.mjs',
    finding:
      'Pull request 403 permission hint, safe Contents-only direct squash fallback, POST /api/release-status with public-repo fallback, and self-hosting HUD Deploy Monitor + Target Branch quick-clear',
  },
  {
    id: 'ci-checks',
    script: 'test-ci-checks.mjs',
    finding:
      'Safe zero-eval bridge-checks.yml workflow template, Edge Worker POST /api/ci-checks dispatch/status/log-redaction, HUD CI Checks bar with prettier --write HEAD OID sync, 1-click workflow queueing, and #solve CI failure repair prompt injection',
  },
  {
    id: 'hud-diff-export',
    script: 'test-hud-diff-export.mjs',
    finding:
      'Edge Worker dry-run diffSummary generation, queued item & Check Results interactive diff inspector, and canonical V2 JSON export controls',
  },
  {
    id: 'v2-patch-diff',
    script: 'test-v2-patch-diff.mjs',
    finding:
      'Shared Myers O(ND) line-diff engine (600-line multi-hunk accuracy, safety cap, EOL-only meta notice, CRLF path helper) and canonical V2 diff/export unit tests',
  },
];

const SMOKE_SUITE = {
  id: 'worker-smoke',
  script: 'worker-smoke.mjs',
  finding: 'Live /health probe, modularity audit, bundle identity, contract probes',
};

const LIVE_SUITE = {
  id: 'live-patch-e2e',
  script: 'test-live-patch-e2e.mjs',
  finding: 'Real-repo /api/patch pipeline: path variants, missing files, throwaway-branch commit',
};

const HELP = `Usage: node scripts/patches_and_tests/run-regressions.mjs [options]

Runs sequentially, as child processes, in the repository root:
${LOCAL_SUITES.map((suite) => `  - scripts/patches_and_tests/${suite.script}`).join('\n')}

Options:
  --include-smoke   Also run the live-endpoint smoke suite
                    (scripts/patches_and_tests/${SMOKE_SUITE.script}). That suite
                    calls the deployed worker /health endpoint, so it is excluded
                    from the default local gate. Its JSON artifact is written to
                    ${SMOKE_ARTIFACT} and removed afterwards, so
                    worker-baseline.json stays untouched.
  --skip-smoke      Explicitly acknowledge skipping the live smoke suite
                    (the default; the run still prints that it was excluded).
  --include-live    Also run the real-repository patch suite
                    (scripts/patches_and_tests/${LIVE_SUITE.script}) in read-only
                    mode. Needs a GitHub token (GITHUB_TOKEN or \`gh auth token\`);
                    the write path stays opt-in via that script's \`--commit\` flag.
  --verbose         Print full child output instead of the concise tail.
  --filter <pat>    Run only local suites whose id or script contains <pat>
  -t <pat>          (case-insensitive). Exits with code 2 if zero suites match.
  --timeout <ms>    Per-suite timeout, default ${DEFAULT_TIMEOUT_MS}.
  --help            Show this help.
`;

function parseArgs(argv) {
  const options = {
    includeSmoke: false,
    skipSmoke: false,
    includeLive: false,
    verbose: false,
    filter: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--include-smoke' || arg === '--with-smoke') {
      options.includeSmoke = true;
    } else if (arg === '--skip-smoke' || arg === '--no-smoke') {
      options.skipSmoke = true;
    } else if (arg === '--include-live' || arg === '--with-live') {
      options.includeLive = true;
    } else if (arg === '--verbose' || arg === '-v') {
      options.verbose = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--filter' || arg === '-t') {
      const value = argv[++index];
      if (!value || value.startsWith('-')) {
        throw new Error(`${arg} expects a non-empty pattern`);
      }
      options.filter = value;
    } else if (arg.startsWith('--filter=')) {
      const value = arg.slice('--filter='.length);
      if (!value) {
        throw new Error('--filter expects a non-empty pattern');
      }
      options.filter = value;
    } else if (arg === '--timeout') {
      const value = Number(argv[++index]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error('--timeout expects a positive number of milliseconds');
      }
      options.timeoutMs = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function tailLines(text, count) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-count);
}

function runSuite(suite, options) {
  const entry = path.join(SCRIPTS_DIR, suite.script);
  if (!fs.existsSync(entry)) {
    return {
      id: suite.id,
      script: suite.script,
      status: 'MISSING',
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: `Runner could not find ${entry}`,
    };
  }

  const startedAt = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [entry], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(suite.env || {}) },
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);

  let status;
  if (result.error && result.error.code === 'ETIMEDOUT') {
    status = 'TIMEOUT';
  } else if (result.error) {
    status = 'ERROR';
  } else if (result.signal) {
    status = `SIGNAL:${result.signal}`;
  } else if (result.status === 0) {
    status = 'PASS';
  } else {
    status = 'FAIL';
  }

  return {
    id: suite.id,
    script: suite.script,
    status,
    exitCode: result.status,
    durationMs,
    stdout: result.stdout || '',
    stderr: result.stderr || (result.error ? String(result.error.message) : ''),
  };
}

function printSuiteDetail(result, options) {
  if (options.verbose) {
    if (result.stdout.trim()) console.log(result.stdout.replace(/\s+$/, ''));
    if (result.stderr.trim()) console.log(result.stderr.replace(/\s+$/, ''));
    return;
  }

  const lines =
    result.status === 'PASS'
      ? tailLines(result.stdout, 1)
      : [...tailLines(result.stdout, 10), ...tailLines(result.stderr, 10)];
  for (const line of lines) {
    console.log(`      | ${line}`);
  }
}

function pad(value, width) {
  return String(value).padEnd(width);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[run-regressions] ${error.message}`);
    console.error('');
    console.error(HELP);
    return 2;
  }

  if (options.help) {
    console.log(HELP);
    return 0;
  }
  if (options.includeSmoke && options.skipSmoke) {
    console.error('[run-regressions] --include-smoke and --skip-smoke are mutually exclusive.');
    return 2;
  }

  let suites = [...LOCAL_SUITES];
  if (options.filter) {
    const needle = options.filter.toLowerCase();
    suites = suites.filter(
      (suite) => suite.id.toLowerCase().includes(needle) || suite.script.toLowerCase().includes(needle),
    );
    if (suites.length === 0) {
      console.error(`[run-regressions] No local suites matched --filter "${options.filter}".`);
      return 2;
    }
  }
  if (options.includeLive) {
    suites.push(LIVE_SUITE);
  }
  if (options.includeSmoke) {
    suites.push({
      ...SMOKE_SUITE,
      env: {
        OUTPUT_FILE: process.env.SMOKE_OUTPUT_FILE || SMOKE_ARTIFACT,
      },
    });
  }

  console.log(`[run-regressions] root: ${ROOT}`);
  console.log(`[run-regressions] suites: ${suites.length} (sequential, one child process each)`);
  if (!options.includeSmoke) {
    const reason = options.skipSmoke ? '--skip-smoke requested' : 'default local gate';
    console.log(
      `[run-regressions] live-endpoint smoke suite EXCLUDED (${reason}); ` +
        're-run with --include-smoke to probe the deployed worker /health endpoint.',
    );
  }
  console.log('');

  const results = [];
  for (const suite of suites) {
    console.log(`[run] ${suite.id} -> ${suite.script}`);
    if (suite.finding) console.log(`      proves: ${suite.finding}`);
    const result = runSuite(suite, options);
    results.push(result);
    console.log(`      status: ${result.status} (exit ${result.exitCode}) in ${result.durationMs} ms`);
    printSuiteDetail(result, options);
    console.log('');
  }

  const smokeArtifact = path.join(ROOT, process.env.SMOKE_OUTPUT_FILE || SMOKE_ARTIFACT);
  if (options.includeSmoke && !process.env.SMOKE_OUTPUT_FILE && fs.existsSync(smokeArtifact)) {
    fs.rmSync(smokeArtifact, { force: true });
  }

  const idWidth = Math.max(...results.map((result) => result.id.length), 5);
  const statusWidth = Math.max(...results.map((result) => result.status.length), 6);

  console.log('Regression summary');
  console.log(`${pad('SUITE', idWidth)}  ${pad('STATUS', statusWidth)}  ${pad('EXIT', 4)}  TIME`);
  console.log(`${'-'.repeat(idWidth)}  ${'-'.repeat(statusWidth)}  ${'-'.repeat(4)}  ${'-'.repeat(6)}`);
  for (const result of results) {
    console.log(
      `${pad(result.id, idWidth)}  ${pad(result.status, statusWidth)}  ${pad(result.exitCode === null ? '-' : result.exitCode, 4)}  ${result.durationMs} ms`,
    );
  }

  const failed = results.filter((result) => result.status !== 'PASS');
  console.log('');
  if (failed.length > 0) {
    console.log(
      `[run-regressions] FAIL: ${failed.length}/${results.length} suite(s) failed: ${failed.map((r) => r.id).join(', ')}`,
    );
  } else {
    console.log(`[run-regressions] PASS: ${results.length}/${results.length} suite(s) passed`);
  }
  if (!options.includeSmoke) {
    console.log('[run-regressions] not verified by this run: live /health smoke probe (excluded by design).');
  }

  return failed.length > 0 ? 1 : 0;
}

process.exitCode = main();
