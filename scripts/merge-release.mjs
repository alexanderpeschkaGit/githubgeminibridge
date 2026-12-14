#!/usr/bin/env node
// Automates: PR (branch -> main) -> sanity check -> Squash & Merge -> watch CI -> verify live /health.
// Usage: node scripts/merge-release.mjs <branch> [--title "..."] [--bump auto|patch|minor|major|none] [--base main] [--dry-run] [--redeploy]
//   --bump      : auto (default) or replace/append [patch], [minor], [major], or [no-bump] on PR & squash commit title
//   --dry-run   : only preflight + sanity check, no PR / merge
//   --redeploy  : skip PR/merge, dispatch workflow (bump=none) on main, watch, verify (use after fixing the CF token)
// Exit codes: 0 ok | 1 preflight/sanity failed | 2 CI failed | 3 live version mismatch
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSharedVersionSource } from './bump-version.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VALUE_FLAGS = new Set(['--title', '--base', '--bump']);
export const BUMP_TAGS = {
  patch: '[patch]',
  minor: '[minor]',
  major: '[major]',
  none: '[no-bump]',
};
export const ANY_BUMP_TAG_PATTERN = /\s*\[(?:no-bump|bump:none|major|bump:major|minor|bump:minor|patch|bump:patch)\]/gi;
const DEFAULT_WORKFLOW = 'release-and-deploy.yml';
const HEALTH = 'https://gemini-git-bridge.sikanda.workers.dev/health';
export const FORBIDDEN = [
  /(^|\/)server\.mjs$/,
  /^package\.json$/,
  /(^|\/)dist\//,
  /^gemini-bridge\.user\.js$/,
  /^public\/assets\/aistudio\//,
  /^scripts\/dev-server/,
  /^scripts\/hud-preview-entry\.mjs$/,
];

function matchSegmentGlob(text, pattern) {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

function matchPathSegments(pathSegs, patSegs) {
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let matchTi = 0;
  while (ti < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === '**') {
      starPi = pi;
      matchTi = ti;
      pi++;
    } else if (pi < patSegs.length && matchSegmentGlob(pathSegs[ti], patSegs[pi])) {
      ti++;
      pi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      matchTi++;
      ti = matchTi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && patSegs[pi] === '**') pi++;
  return pi === patSegs.length;
}

export function matchesBridgeGlob(filePath, pattern) {
  const normalized = String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  let pat = String(pattern || '')
    .trim()
    .replace(/\\/g, '/');
  if (!normalized || !pat || pat.startsWith('#')) return false;
  const isAnchored = pat.startsWith('/');
  if (isAnchored) pat = pat.replace(/^\/+/, '');
  if (pat.startsWith('./')) pat = pat.replace(/^(?:\.\/)+/, '');
  const isDirPrefix = pat.endsWith('/');
  if (isDirPrefix) pat = pat.replace(/\/+$/, '');
  if (!pat) return false;
  const pathSegs = normalized.split('/').filter(Boolean);
  const rawPatSegs = pat.split('/').filter(Boolean);
  const patSegs = [];
  for (const seg of rawPatSegs) {
    if (seg === '**' && patSegs[patSegs.length - 1] === '**') continue;
    patSegs.push(seg);
  }
  const expanded = isDirPrefix
    ? [...patSegs, '*', '**']
    : patSegs.length >= 2 && patSegs[patSegs.length - 1] === '**'
      ? [...patSegs.slice(0, -1), '*', '**']
      : patSegs;
  if (isAnchored) return matchPathSegments(pathSegs, expanded);
  if (!pat.includes('/') || isDirPrefix) {
    return matchPathSegments(pathSegs, expanded[0] === '**' ? expanded : ['**', ...expanded]);
  }
  return matchPathSegments(pathSegs, expanded);
}

export function loadRootBridgeConfig(rootDir = REPO_ROOT) {
  const cfgPath = path.join(rootDir, '.bridge.json');
  if (!fs.existsSync(cfgPath)) return null;
  const raw = fs.readFileSync(cfgPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Root .bridge.json must be a JSON object.');
  }
  return parsed;
}

export function findForbiddenReleaseFiles(files, rootDir = REPO_ROOT) {
  const cfg = loadRootBridgeConfig(rootDir);
  if (cfg && Array.isArray(cfg.forbiddenMergePaths)) {
    const patterns = cfg.forbiddenMergePaths.filter((p) => typeof p === 'string' && p.trim());
    return files.filter((f) => patterns.some((pat) => matchesBridgeGlob(f, pat)));
  }
  return files.filter((f) => FORBIDDEN.some((re) => re.test(f)));
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const flags = new Set();
  const opts = new Map();
  let positionalBranch;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (VALUE_FLAGS.has(key)) {
          opts.set(key, val);
        } else {
          flags.add(arg);
        }
      } else if (VALUE_FLAGS.has(arg)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          opts.set(arg, next);
          i++;
        } else {
          opts.set(arg, '');
        }
      } else {
        flags.add(arg);
      }
    } else if (positionalBranch === undefined) {
      positionalBranch = arg;
    }
  }
  return {
    branch: positionalBranch,
    flag: (n) => flags.has(n),
    hasOpt: (n) => opts.has(n),
    opt: (n, d) => (opts.has(n) && opts.get(n) !== '' ? opts.get(n) : d),
  };
}

const run = (cmd, a, { allowFail = false } = {}) => {
  const r = spawnSync(cmd, a, { encoding: 'utf8' });
  if (r.status !== 0 && !allowFail) {
    console.error(`FAIL: ${cmd} ${a.join(' ')}\n${r.stderr || r.stdout}`);
    process.exit(1);
  }
  return (r.stdout || '').trim();
};
const gh = (...a) => run('gh', a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[merge-release] ${m}`);

async function verifyLive(expected) {
  for (let i = 0; i < 6; i++) {
    try {
      const h = await (await fetch(HEALTH)).json();
      log(`live /health version=${h.version} (expected ${expected})`);
      if (h.version === expected) return true;
    } catch (e) {
      log(`health error: ${e.message}`);
    }
    await sleep(5000);
  }
  return false;
}

async function watchRun(sha, event, base = 'main', workflow = DEFAULT_WORKFLOW) {
  let id;
  for (let i = 0; i < 12 && !id; i++) {
    const runs = JSON.parse(
      gh('run', 'list', '--workflow', workflow, '--branch', base, '--limit', '8', '--json', 'databaseId,headSha,event'),
    );
    id = runs.find((r) => (sha ? r.headSha === sha : r.event === event))?.databaseId;
    if (!id) await sleep(5000);
  }
  if (!id) {
    log('no workflow run found (paths filter may have skipped CI: no code changes?)');
    return null;
  }
  log(`watching run ${id}`);
  const w = spawnSync('gh', ['run', 'watch', String(id), '--exit-status'], {
    encoding: 'utf8',
  });
  if (w.status !== 0) {
    console.error(
      run('gh', ['run', 'view', String(id), '--log-failed'], {
        allowFail: true,
      }).slice(-3000),
    );
    console.error(
      'CI FAILED. If "Authentication failed"/"No access": fix CLOUDFLARE_API_TOKEN (pure token, template "Edit Cloudflare Workers", this account) then rerun with --redeploy.',
    );
    process.exit(2);
  }
  const logs = run('gh', ['run', 'view', String(id), '--log'], {
    allowFail: true,
  });
  if (/secret is not set; skipping/.test(logs))
    log(
      'WARN: CLOUDFLARE_API_TOKEN missing -> Worker NOT deployed. Set it via `gh secret set CLOUDFLARE_API_TOKEN`, then --redeploy.',
    );
  return id;
}

function readRefVersion(ref) {
  const sharedRaw = run('git', ['show', `${ref}:shared/version.ts`], {
    allowFail: true,
  });
  if (sharedRaw) {
    try {
      return parseSharedVersionSource(sharedRaw);
    } catch {
      // Fall back to legacy manifest if ref predates shared/version.ts
    }
  }
  return JSON.parse(run('git', ['show', `${ref}:packages/userscript-hud/package.json`])).version;
}

export function applyBumpTag(rawTitle, bump, fallbackTitle = '') {
  const normalized = typeof bump === 'string' ? bump.trim().toLowerCase() : '';
  if (!normalized || normalized === 'auto') return rawTitle;
  const tag = BUMP_TAGS[normalized];
  if (!tag) {
    throw new Error(`Invalid --bump "${bump}". Expected one of: auto, patch, minor, major, none.`);
  }
  const cleaned = String(rawTitle || '')
    .replace(ANY_BUMP_TAG_PATTERN, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const effectiveBase = cleaned || String(fallbackTitle || '').trim();
  return effectiveBase ? `${effectiveBase} ${tag}` : tag;
}

async function main() {
  const { branch, flag, hasOpt, opt } = parseCliArgs(process.argv.slice(2));
  const rootConfig = loadRootBridgeConfig();
  const workflow =
    typeof rootConfig?.releaseWorkflow === 'string' && rootConfig.releaseWorkflow.trim()
      ? rootConfig.releaseWorkflow.trim()
      : DEFAULT_WORKFLOW;
  const defaultBase =
    typeof rootConfig?.defaultBranch === 'string' && rootConfig.defaultBranch.trim()
      ? rootConfig.defaultBranch.trim()
      : 'main';
  const base = opt('--base', defaultBase);
  const bumpOpt = (opt('--bump', '') || '').trim().toLowerCase();

  gh('auth', 'status');
  const secrets = gh('secret', 'list');
  if (!/CLOUDFLARE_API_TOKEN/.test(secrets))
    log('WARN: secret CLOUDFLARE_API_TOKEN not set (deploy would be skipped).');

  if (flag('--redeploy')) {
    gh('workflow', 'run', workflow, '--ref', base, '-f', 'bump=none');
    await sleep(5000);
    await watchRun(null, 'workflow_dispatch', base, workflow);
    run('git', ['fetch', 'origin', base]);
    const v = readRefVersion(`origin/${base}`);
    process.exit((await verifyLive(v)) ? 0 : 3);
  }

  if (!branch) {
    console.error(
      'Usage: node scripts/merge-release.mjs <branch> [--title ".."] [--bump auto|patch|minor|major|none] [--dry-run|--redeploy]',
    );
    process.exit(1);
  }
  if ((hasOpt('--bump') && !bumpOpt) || (bumpOpt && bumpOpt !== 'auto' && !BUMP_TAGS[bumpOpt])) {
    console.error(`Invalid --bump "${bumpOpt}". Expected one of: auto, patch, minor, major, none.`);
    process.exit(1);
  }
  run('git', ['fetch', 'origin', '--prune']);
  const files = run('git', ['diff', '--name-only', '--no-renames', `origin/${base}...origin/${branch}`])
    .split(/\r?\n/)
    .filter(Boolean);
  if (!files.length) {
    console.error('Branch has no diff vs ' + base);
    process.exit(1);
  }
  // dist/ + bundle are rebuilt by CI; AI Studio scaffolding must not land on main
  const bad = findForbiddenReleaseFiles(files);
  if (bad.length) {
    console.error('Forbidden files in branch diff:\n' + bad.join('\n'));
    process.exit(1);
  }
  const version = readRefVersion(`origin/${branch}`);
  const mainVersion = readRefVersion(`origin/${base}`);
  const bumpNote =
    bumpOpt && bumpOpt !== 'auto'
      ? ` (tag ${BUMP_TAGS[bumpOpt]})`
      : version === mainVersion
        ? ' (NOT bumped: CI will auto patch-bump)'
        : '';
  log(`${files.length} files OK, version ${mainVersion} -> ${version}${bumpNote}`);
  if (flag('--dry-run')) return log('dry-run done');

  const fallbackTitle = `Merge ${branch} into ${base}`;
  const rawTitle = opt(
    '--title',
    run('git', ['log', '-1', '--format=%s', `origin/${branch}`]).replace(/^batch:\s*/, ''),
  );
  const title = applyBumpTag(rawTitle, bumpOpt, fallbackTitle);
  let pr = JSON.parse(gh('pr', 'list', '--base', base, '--head', branch, '--state', 'open', '--json', 'number,url'))[0];
  if (!pr) {
    gh(
      'pr',
      'create',
      '--base',
      base,
      '--head',
      branch,
      '--title',
      title,
      '--body',
      `Squash & merge of \`${branch}\` (v${version}).`,
    );
    pr = JSON.parse(gh('pr', 'list', '--base', base, '--head', branch, '--state', 'open', '--json', 'number,url'))[0];
  }
  log(`PR #${pr.number} ${pr.url}`);
  gh('pr', 'merge', String(pr.number), '--squash', '--delete-branch', '--subject', title);
  const sha = JSON.parse(gh('pr', 'view', String(pr.number), '--json', 'mergeCommit')).mergeCommit.oid;
  log(`merged as ${sha}`);

  await watchRun(sha, undefined, base, workflow);
  run('git', ['fetch', 'origin', base]);
  const finalV = readRefVersion(`origin/${base}`);
  if (!(await verifyLive(finalV))) {
    console.error('Live version mismatch (deploy skipped/failed?).');
    process.exit(3);
  }
  log(
    `DONE v${finalV} live. Manual: HUD "⟳" -> "⬆ Update", reload tab, clear Target Branch. Local clone: stash dirty files before git pull.`,
  );
}

const isDirectExecution = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  main();
}
