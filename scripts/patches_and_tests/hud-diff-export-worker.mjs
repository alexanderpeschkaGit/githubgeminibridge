/**
 * Section 1 helper: Edge Worker patcher.ts dry-run diffSummary regression checks
 * (VALIDATED, NO_CHANGES_NEEDED, and partial PREFLIGHT_FAILED).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function runWorkerDryRunDiffSuite({ rootDir, esbuild, oidMain }) {
  globalThis.__diffTestMocks = {
    files: {
      'src/app.ts': 'export const count = 1;\nexport const flag = false;\n',
      'src/legacy.ts': 'export const oldCode = true;\n',
      'src/broken.ts': 'export const ok = 1;\n',
    },
  };

  const patcherTmp = path.join(os.tmpdir(), `patcher-diff-test-${process.pid}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'packages/edge-worker/src/modules/patcher.ts')],
    bundle: true,
    outfile: patcherTmp,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'mock-github-and-linter-diff',
        setup(build) {
          build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
            path: 'github-mocks',
            namespace: 'diff-test-mock',
          }));
          build.onLoad({ filter: /^github-mocks$/, namespace: 'diff-test-mock' }, () => ({
            contents: `
              export class BranchNotFoundError extends Error {}
              export function parseRepoOwner(v) {
                const [owner, repo] = String(v).split('/');
                return { owner, repo };
              }
              export async function getBranchHeadOid(_o, _r, branch) {
                return { headOid: ${JSON.stringify(oidMain)}, resolvedBranch: branch, repositoryId: 'repo-1' };
              }
              export async function createBranchRef() { throw new Error('unexpected'); }
              export async function fetchMultipleFilesViaGraphQL(_o, _r, _rev, paths) {
                const files = globalThis.__diffTestMocks.files;
                return Object.fromEntries(paths.map((p) => [p, Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null]));
              }
              export async function createCommitOnBranch() { throw new Error('dryRun must not commit'); }
            `,
            loader: 'js',
          }));
          build.onResolve({ filter: /^\.\/linter$/ }, () => ({
            path: 'linter-mock',
            namespace: 'diff-test-mock',
          }));
          build.onLoad({ filter: /^linter-mock$/, namespace: 'diff-test-mock' }, () => ({
            contents: 'export async function runPreflightLinter() { return []; }',
            loader: 'js',
          }));
        },
      },
    ],
  });

  const { handlePatchRequest } = await import(pathToFileURL(patcherTmp).href);
  try {
    fs.unlinkSync(patcherTmp);
  } catch {}

  const dryRunValidRes = await handlePatchRequest(
    {
      repo: 'test/demo',
      branch: 'main',
      expectedHeadOid: oidMain,
      dryRun: true,
      payload: {
        commitMessage: 'feat: add and update files',
        patches: [
          {
            path: 'src/app.ts',
            action: 'modify',
            blocks: [{ search: 'export const flag = false;', replace: 'export const flag = true;\nexport const extra = 2;' }],
          },
          {
            path: 'src/added.ts',
            action: 'create',
            fullContent: 'export const added = 1;\nexport const two = 2;\n',
          },
          {
            path: 'src/legacy.ts',
            action: 'delete',
          },
        ],
      },
    },
    'fake-pat',
  );

  assert.equal(dryRunValidRes.status, 'VALIDATED');
  assert.equal(dryRunValidRes.diffSummary?.length, 3);
  assert.deepEqual(
    dryRunValidRes.diffSummary.map((d) => [d.path, d.action, d.additions, d.deletions]),
    [
      ['src/app.ts', 'modify', 2, 1],
      ['src/added.ts', 'create', 2, 0],
      ['src/legacy.ts', 'delete', 0, 1],
    ],
  );
  assert.ok(dryRunValidRes.diffSummary[0].unifiedDiff.includes('@@ -1,2 +1,3 @@'));
  assert.ok(dryRunValidRes.diffSummary[2].unifiedDiff.includes('-export const oldCode = true;'));

  const dryRunNoopRes = await handlePatchRequest(
    {
      repo: 'test/demo',
      branch: 'main',
      expectedHeadOid: oidMain,
      dryRun: true,
      payload: {
        commitMessage: 'noop',
        patches: [
          {
            path: 'src/app.ts',
            action: 'modify',
            blocks: [{ search: 'export const count = 1;', replace: 'export const count = 1;' }],
          },
        ],
      },
    },
    'fake-pat',
  );
  assert.equal(dryRunNoopRes.status, 'NO_CHANGES_NEEDED');
  assert.deepEqual(dryRunNoopRes.diffSummary, []);

  const dryRunPartialRes = await handlePatchRequest(
    {
      repo: 'test/demo',
      branch: 'main',
      expectedHeadOid: oidMain,
      dryRun: true,
      payload: {
        commitMessage: 'partial failure',
        patches: [
          {
            path: 'src/added2.ts',
            action: 'create',
            fullContent: 'export const validPart = true;\n',
          },
          {
            path: 'src/broken.ts',
            action: 'modify',
            blocks: [{ search: 'NON_EXISTENT_ANCHOR', replace: 'x' }],
          },
        ],
      },
    },
    'fake-pat',
  );
  assert.equal(dryRunPartialRes.status, 'PREFLIGHT_FAILED');
  assert.equal(dryRunPartialRes.diffSummary?.length, 1);
  assert.equal(dryRunPartialRes.diffSummary?.[0].path, 'src/added2.ts');

  return { dryRunValidRes, dryRunPartialRes };
}
