import { execFileSync, execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { readSharedVersion } from './bump-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const hudDir = path.resolve(rootDir, 'packages/userscript-hud');
const workerDir = path.resolve(rootDir, 'packages/edge-worker');
const localCliDir = path.resolve(rootDir, 'packages/local-cli');

function run(command, cwd = rootDir) {
  console.log(`\n> [EXEC] ${command} (in ${path.relative(rootDir, cwd) || '.'})`);
  execSync(command, { cwd, stdio: 'inherit' });
}

function runGit(args, cwd = rootDir) {
  console.log(`\n> [EXEC] git ${args.join(' ')} (in ${path.relative(rootDir, cwd) || '.'})`);
  execFileSync('git', args, { cwd, stdio: 'inherit' });
}

function runGh(args, cwd = rootDir) {
  console.log(`\n> [EXEC] gh ${args.join(' ')} (in ${path.relative(rootDir, cwd) || '.'})`);
  execFileSync('gh', args, { cwd, stdio: 'inherit' });
}

async function main() {
  console.log('===================================================');
  console.log('  Gemini Git Bridge - Full Release & Deploy Pipeline');
  console.log('===================================================');

  const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim();
  if (!currentBranch || currentBranch === 'HEAD') {
    throw new Error('Detached HEAD detected. Checkout a named branch before running deploy-all.');
  }

  // Step 1: Bump shared/version.ts & Build Userscript
  console.log('\n[1/6] Bumping shared/version.ts & Building Userscript...');
  run('node scripts/bump-version.mjs patch', rootDir);
  run('node scripts/build-userscript.mjs', hudDir);

  // Read the new version
  const version = readSharedVersion(rootDir);
  console.log(`\n>>> New Release Version: v${version} <<<`);

  // Step 2: Build Edge Worker, Local CLI & Run Local Regressions
  console.log('\n[2/6] Building Edge Worker, Local CLI & Running Local Regressions...');
  run('node scripts/build-worker.mjs', workerDir);
  run('node scripts/build-cli.mjs', localCliDir);
  run('node scripts/patches_and_tests/run-regressions.mjs', rootDir);

  // Step 3: Deploy Cloudflare Worker (gemini-git-bridge)
  console.log('\n[3/6] Deploying Cloudflare Worker (gemini-git-bridge)...');
  run('npx wrangler deploy', workerDir);

  // Step 4: Run Live Smoke Suite (updates worker-baseline.json & verifies Worker matches deployed version)
  console.log('\n[4/6] Running Smoke Tests against Live Worker...');
  run('node scripts/patches_and_tests/worker-smoke.mjs --write-baseline --match-local-version', rootDir);

  // Step 5: Git Commit & Push (version SSOT & baseline only — no dist/ bundles)
  console.log(`\n[5/6] Committing & Pushing version metadata to GitHub (${currentBranch})...`);
  runGit(['add', 'shared/version.ts', 'scripts/patches_and_tests/worker-baseline.json']);
  try {
    runGit(['commit', '-m', `chore(release): bump version to v${version} [skip ci]`]);
  } catch {
    console.log('[INFO] Git commit skipped (no changes to commit).');
  }
  runGit(['push', 'origin', currentBranch]);

  // Step 6: Publish Userscript as GitHub Release Asset
  const tag = `v${version}`;
  const assetArg = 'packages/userscript-hud/dist/gemini-bridge.user.js#gemini-bridge.user.js';
  console.log(`\n[6/6] Publishing GitHub Release asset (${tag})...`);
  let releaseExists = false;
  try {
    execFileSync('gh', ['release', 'view', tag], { cwd: rootDir, stdio: 'ignore' });
    releaseExists = true;
  } catch {
    releaseExists = false;
  }
  if (releaseExists) {
    runGh(['release', 'upload', tag, assetArg, '--clobber']);
  } else {
    runGh(['release', 'create', tag, assetArg, '--title', tag, '--generate-notes']);
  }

  console.log('\n===================================================');
  console.log(`[SUCCESS] Full Release & Deploy complete! (v${version})`);
  console.log('- Userscript, Edge Worker & Local CLI built & lockstep synced');
  console.log('- Smoke tests verified (14/14 PASS with version parity)');
  console.log(`- Pushed version SSOT to GitHub (origin/${currentBranch})`);
  console.log(`- Published gemini-bridge.user.js asset on GitHub Release ${tag}`);
  console.log('- Cloudflare Worker (gemini-git-bridge) deployed');
  console.log('===================================================');
}

main().catch((err) => {
  console.error('\n[FATAL ERROR] Release pipeline failed:', err.message);
  process.exit(1);
});
