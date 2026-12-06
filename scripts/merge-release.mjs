#!/usr/bin/env node
// Automates: PR (branch -> main) -> sanity check -> Squash & Merge -> watch CI -> verify live /health.
// Usage: node scripts/merge-release.mjs <branch> [--title "..."] [--base main] [--dry-run] [--redeploy]
//   --dry-run   : only preflight + sanity check, no PR / merge
//   --redeploy  : skip PR/merge, dispatch workflow (bump=none) on main, watch, verify (use after fixing the CF token)
// Exit codes: 0 ok | 1 preflight/sanity failed | 2 CI failed | 3 live version mismatch
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const branch = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--title' && args[args.indexOf(a) - 1] !== '--base');
const base = opt('--base', 'main');
const WORKFLOW = 'release-and-deploy.yml';
const HEALTH = 'https://gemini-git-bridge.sikanda.workers.dev/health';
const FORBIDDEN = [/(^|\/)server\.mjs$/, /^package\.json$/, /(^|\/)dist\//, /^gemini-bridge\.user\.js$/];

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
    } catch (e) { log(`health error: ${e.message}`); }
    await sleep(5000);
  }
  return false;
}

async function watchRun(sha, event) {
  let id;
  for (let i = 0; i < 12 && !id; i++) {
    const runs = JSON.parse(gh('run', 'list', '--workflow', WORKFLOW, '--branch', base, '--limit', '8', '--json', 'databaseId,headSha,event'));
    id = runs.find((r) => (sha ? r.headSha === sha : r.event === event))?.databaseId;
    if (!id) await sleep(5000);
  }
  if (!id) { log('no workflow run found (paths filter may have skipped CI: no code changes?)'); return null; }
  log(`watching run ${id}`);
  const w = spawnSync('gh', ['run', 'watch', String(id), '--exit-status'], { encoding: 'utf8' });
  if (w.status !== 0) {
    console.error(run('gh', ['run', 'view', String(id), '--log-failed'], { allowFail: true }).slice(-3000));
    console.error('CI FAILED. If "Authentication failed"/"No access": fix CLOUDFLARE_API_TOKEN (pure token, template "Edit Cloudflare Workers", this account) then rerun with --redeploy.');
    process.exit(2);
  }
  const logs = run('gh', ['run', 'view', String(id), '--log'], { allowFail: true });
  if (/secret is not set; skipping/.test(logs)) log('WARN: CLOUDFLARE_API_TOKEN missing -> Worker NOT deployed. Set it via `gh secret set CLOUDFLARE_API_TOKEN`, then --redeploy.');
  return id;
}

async function main() {
  gh('auth', 'status');
  const secrets = gh('secret', 'list');
  if (!/CLOUDFLARE_API_TOKEN/.test(secrets)) log('WARN: secret CLOUDFLARE_API_TOKEN not set (deploy would be skipped).');

  if (flag('--redeploy')) {
    gh('workflow', 'run', WORKFLOW, '-f', 'bump=none');
    await sleep(5000);
    await watchRun(null, 'workflow_dispatch');
    run('git', ['fetch', 'origin', base]);
    const v = JSON.parse(run('git', ['show', `origin/${base}:packages/userscript-hud/package.json`])).version;
    process.exit((await verifyLive(v)) ? 0 : 3);
  }

  if (!branch) { console.error('Usage: node scripts/merge-release.mjs <branch> [--title ".."] [--dry-run|--redeploy]'); process.exit(1); }
  run('git', ['fetch', 'origin', '--prune']);
  const files = run('git', ['diff', '--name-only', `origin/${base}...origin/${branch}`]).split(/\r?\n/).filter(Boolean);
  if (!files.length) { console.error('Branch has no diff vs ' + base); process.exit(1); }
  // dist/ + bundle are rebuilt by CI; AI Studio scaffolding must not land on main
  const bad = files.filter((f) => FORBIDDEN.some((re) => re.test(f)));
  if (bad.length) { console.error('Forbidden files in branch diff:\n' + bad.join('\n')); process.exit(1); }
  const version = JSON.parse(run('git', ['show', `origin/${branch}:packages/userscript-hud/package.json`])).version;
  const mainVersion = JSON.parse(run('git', ['show', `origin/${base}:packages/userscript-hud/package.json`])).version;
  log(`${files.length} files OK, version ${mainVersion} -> ${version}${version === mainVersion ? ' (NOT bumped: CI will auto patch-bump)' : ''}`);
  if (flag('--dry-run')) return log('dry-run done');

  const title = opt('--title', run('git', ['log', '-1', '--format=%s', `origin/${branch}`]).replace(/^batch:\s*/, ''));
  let pr = JSON.parse(gh('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'))[0];
  if (!pr) {
    gh('pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', `Squash & merge of \`${branch}\` (v${version}).`);
    pr = JSON.parse(gh('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'))[0];
  }
  log(`PR #${pr.number} ${pr.url}`);
  gh('pr', 'merge', String(pr.number), '--squash', '--delete-branch', '--subject', title);
  const sha = JSON.parse(gh('pr', 'view', String(pr.number), '--json', 'mergeCommit')).mergeCommit.oid;
  log(`merged as ${sha}`);

  await watchRun(sha);
  run('git', ['fetch', 'origin', base]);
  const finalV = JSON.parse(run('git', ['show', `origin/${base}:packages/userscript-hud/package.json`])).version;
  if (!(await verifyLive(finalV))) { console.error('Live version mismatch (deploy skipped/failed?).'); process.exit(3); }
  log(`DONE v${finalV} live. Manual: HUD "⟳" -> "⬆ Update", reload tab, clear Target Branch. Local clone: stash dirty files before git pull.`);
}
main();
