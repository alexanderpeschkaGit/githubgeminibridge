import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

const OID_MAIN = '1111111111111111111111111111111111111111';
const OID_LOWBAND = '3b5166503b5166503b5166503b5166503b516650';

const githubCalls = [];
const branches = new Map();

globalThis.__diagPatchMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split('/');
    return { owner, repo };
  },
  async getBranchHeadOid(_owner, _repo, branch) {
    const key = branch.replace(/^refs\/heads\//, '');
    githubCalls.push({ kind: 'getBranchHeadOid', branch: key });
    const entry = branches.get(key);
    if (!entry) {
      throw new globalThis.__diagPatchMocks.BranchNotFoundError('test', 'repo', key);
    }
    return {
      headOid: entry.headOid,
      resolvedBranch: key,
      repositoryId: 'repo-id',
    };
  },
  async createBranchRef() {
    throw new Error('createBranchRef should not be called in existing-branch preflight test');
  },
  async fetchMultipleFilesViaGraphQL(_owner, _repo, revision, paths) {
    githubCalls.push({
      kind: 'fetchMultipleFilesViaGraphQL',
      revision,
      count: paths.length,
    });
    const entry = [...branches.values()].find((candidate) => candidate.headOid === revision);
    assert.ok(entry, `expected branch entry for revision ${revision}`);
    return Object.fromEntries(paths.map((p) => [p, entry.files[p] ?? null]));
  },
  async createCommitOnBranch() {
    throw new Error('createCommitOnBranch must not be called on PREFLIGHT_FAILED');
  },
};

const patcherBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/patcher.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'mock-github-only',
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: 'github-mocks',
          namespace: 'test-mock',
        }));
        build.onLoad({ filter: /^github-mocks$/, namespace: 'test-mock' }, () => ({
          contents: `
          export class BranchNotFoundError extends Error {}
          globalThis.__diagPatchMocks.BranchNotFoundError = BranchNotFoundError;
          export const parseRepoOwner = (...args) => globalThis.__diagPatchMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__diagPatchMocks.getBranchHeadOid(...args);
          export const createBranchRef = (...args) => globalThis.__diagPatchMocks.createBranchRef(...args);
          export const fetchMultipleFilesViaGraphQL = (...args) => globalThis.__diagPatchMocks.fetchMultipleFilesViaGraphQL(...args);
          export const createCommitOnBranch = (...args) => globalThis.__diagPatchMocks.createCommitOnBranch(...args);
        `,
          loader: 'js',
        }));
      },
    },
  ],
});

const patcherModule = await import(
  `data:text/javascript;base64,${Buffer.from(patcherBuild.outputFiles[0].text).toString('base64')}`
);
const { applyPatchesInMemory, handlePatchRequest } = patcherModule;

const injectCalls = [];
let nextInjectReturn = true;
globalThis.__selfHealingInjectorStub = {
  injectPromptText(prompt, autoSubmit) {
    injectCalls.push({ prompt, autoSubmit });
    return nextInjectReturn;
  },
};

const selfHealingBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/userscript-hud/src/services/selfHealing.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'mock-injector',
      setup(build) {
        build.onResolve({ filter: /\.\.\/dom\/injector$/ }, () => ({
          path: 'injector-mock',
          namespace: 'test-mock',
        }));
        build.onLoad({ filter: /^injector-mock$/, namespace: 'test-mock' }, () => ({
          contents: `
          export function injectPromptText(prompt, autoSubmit) {
            return globalThis.__selfHealingInjectorStub.injectPromptText(prompt, autoSubmit);
          }
          export async function injectRepoMixParts() { return true; }
        `,
          loader: 'js',
        }));
      },
    },
  ],
});

const selfHealingModule = await import(
  `data:text/javascript;base64,${Buffer.from(selfHealingBuild.outputFiles[0].text).toString('base64')}`
);
const { buildSelfHealingPrompt, injectManualRepairPrompt } = selfHealingModule;

// Build realistic 8-file / 10-error drift scenario (3 passing files + 5 failing files)
const largeFileLines = [];
for (let i = 1; i <= 220; i++) {
  if (i === 40) {
    largeFileLines.push('export function computeLayoutMetrics(viewportWidth: number) {');
    largeFileLines.push('  const gutter = viewportWidth < 768 ? 12 : 24;');
    largeFileLines.push('  return { gutter, columns: viewportWidth < 768 ? 1 : 3 };');
    largeFileLines.push('}');
  } else if (i === 180) {
    largeFileLines.push('export const DEFAULT_MEDIA_QUALITY = "lowBand";');
    largeFileLines.push('export function selectStreamUrl(highUrl: string, lowUrl: string) {');
    largeFileLines.push('  return lowUrl || highUrl;');
    largeFileLines.push('}');
  } else {
    largeFileLines.push(`// layout helper line ${i}`);
  }
}

const smallEscalatedFile = [
  'export interface HeaderConfig {',
  '  title: string;',
  '  showLowBandBadge: boolean;',
  '  docsHint: string;',
  '}',
  '',
  'export function buildHeaderProps(cfg: HeaderConfig) {',
  '  const badge = cfg.showLowBandBadge ? "LOW" : "HD";',
  '  const exampleFence = "```json\\n{ \\"mode\\": \\"lowBand\\" }\\n```";',
  '  const footerText = "ready";',
  '  return { title: cfg.title, badge, exampleFence, footerText };',
  '}',
].join('\n');

const lowBandFiles = {
  'src/DesktopMediaSlideshow.tsx': 'export function DesktopMediaSlideshow() {\n  return <div>desktop</div>;\n}\n',
  'src/MobileSingleColumnMediaSwiper.tsx':
    'export function MobileSingleColumnMediaSwiper() {\n  return <div>mobile</div>;\n}\n',
  'src/FeedItem.tsx': 'export function FeedItem() {\n  return <article>item</article>;\n}\n',
  'src/HeaderBanner.ts': smallEscalatedFile,
  'src/LayoutGrid.ts': largeFileLines.join('\n'),
  'src/MediaFilter.ts': [
    'export function filterMediaItems(items: string[]) {',
    '  return items.filter((entry) => entry.length > 0);',
    '}',
  ].join('\n'),
  'src/PlayerState.ts': [
    'export function createPlayerState(autoplay: boolean) {',
    '  return { autoplay, muted: true, quality: "lowBand" };',
    '}',
  ].join('\n'),
  'src/LegacyShim.ts': [
    'export const SHIM_VERSION = 2;',
    'export function initLegacyShim() {',
    '  return true;',
    '}',
  ].join('\n'),
};

branches.set('main', { headOid: OID_MAIN, files: { ...lowBandFiles } });
branches.set('lowBand', { headOid: OID_LOWBAND, files: { ...lowBandFiles } });

const commitMessage = 'feat(media): tune lowBand player and responsive layout';
const patches = [
  // 3 passing files
  {
    path: 'src/DesktopMediaSlideshow.tsx',
    action: 'modify',
    blocks: [
      {
        search: 'return <div>desktop</div>;',
        replace: 'return <div data-mode="lowBand">desktop</div>;',
      },
    ],
  },
  {
    path: 'src/MobileSingleColumnMediaSwiper.tsx',
    action: 'modify',
    blocks: [
      {
        search: 'return <div>mobile</div>;',
        replace: 'return <div data-mode="lowBand">mobile</div>;',
      },
    ],
  },
  {
    path: 'src/FeedItem.tsx',
    action: 'modify',
    blocks: [
      {
        search: 'return <article>item</article>;',
        replace: 'return <article data-band="low">item</article>;',
      },
    ],
  },
  // Failing file 1 (small file with triple backticks & 4 errors -> triggers escalation)
  {
    path: 'src/HeaderBanner.ts',
    action: 'modify',
    blocks: [
      {
        search: '  title: string;\n  showLowBandBadge: boolean;\n  docsHintWrong: string;',
        replace: '  title: string;\n  showLowBandBadge: boolean;\n  docsHint: string;\n  extra?: boolean;',
      },
      {
        search: '  const badge = cfg.showLowBandBadge ? "LOW" : "HIGH";',
        replace: '  const badge = cfg.showLowBandBadge ? "LOW_BAND" : "HIGH";',
      },
      {
        search: '  const exampleFence = "```json\\n{ \\"mode\\": \\"highBand\\" }\\n```";',
        replace: '  const exampleFence = "```json\\n{ \\"mode\\": \\"lowBand-v2\\" }\\n```";',
      },
      {
        search: '  const footerText = "pending";',
        replace: '  const footerText = "updated";',
      },
    ],
  },
  // Failing file 2 (large file > 140 lines with 2 drifted blocks -> merged windows)
  {
    path: 'src/LayoutGrid.ts',
    action: 'modify',
    blocks: [
      {
        search:
          'export function computeLayoutMetrics(viewportWidth: number) {\n  const gutter = viewportWidth < 768 ? 8 : 16;',
        replace:
          'export function computeLayoutMetrics(viewportWidth: number) {\n  const gutter = viewportWidth < 768 ? 10 : 20;',
      },
      {
        search: 'export function selectStreamUrl(highUrl: string, lowUrl: string) {\n  return highUrl || lowUrl;',
        replace: 'export function selectStreamUrl(highUrl: string, lowUrl: string) {\n  return lowUrl;',
      },
    ],
  },
  // Failing file 3 (2 errors)
  {
    path: 'src/MediaFilter.ts',
    action: 'modify',
    blocks: [
      {
        search:
          'export function filterMediaItems(items: string[]) {\n  return items.filter((entry) => entry.length > 5);',
        replace:
          'export function filterMediaItems(items: string[]) {\n  return items.filter((entry) => entry.length > 1);',
      },
      {
        search: 'return items.filter((entry) => entry.length > 99);',
        replace: 'return items.filter((entry) => entry.length > 2);',
      },
    ],
  },
  // Failing file 4 (1 error)
  {
    path: 'src/PlayerState.ts',
    action: 'modify',
    blocks: [
      {
        search: '  return { autoplay, muted: false, quality: "lowBand" };',
        replace: '  return { autoplay, muted: true, quality: "hd" };',
      },
    ],
  },
  // Failing file 5 (1 error with zero token overlap)
  {
    path: 'src/LegacyShim.ts',
    action: 'modify',
    blocks: [
      {
        search: 'totallyUnrelatedSymbolAlpha(fooBarBaz);',
        replace: 'totallyUnrelatedSymbolBeta(fooBarBaz);',
      },
    ],
  },
];

// 1. Direct applyPatchesInMemory verification
const inMem = await applyPatchesInMemory(patches, lowBandFiles, undefined, () => []);
assert.equal(inMem.errors.length, 10, 'collects all 10 SEARCH_REPLACE errors without failing fast');
assert.equal(inMem.errors[0].blockIndex, 1, 'tracks 1-based blockIndex');
assert.equal(inMem.errors[0].blockCount, 4, 'tracks blockCount for multi-block file');
assert.equal(inMem.errors[1].blockIndex, 2, 'tracks second failing block index');
assert.ok(
  inMem.errors.every((e) => !/Target snippet:/i.test(e.message)),
  'strips legacy Target snippet tail from error message',
);
assert.ok(
  inMem.errors.every((e) => /could not be resolved/i.test(e.message)),
  'preserves could not be resolved phrase',
);
assert.ok(
  inMem.resultingFiles['src/FeedItem.tsx']?.includes('data-band="low"'),
  'captures resultingFiles for passing files',
);

// 2. End-to-end handlePatchRequest verification (0 extra GitHub API calls)
githubCalls.length = 0;
const patchRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'main',
    targetBranch: 'lowBand',
    expectedHeadOid: OID_MAIN,
    expectedTargetHeadOid: OID_LOWBAND,
    payload: { commitMessage, patches },
  },
  'ghp_test_token',
  () => [],
);

assert.equal(patchRes.status, 'PREFLIGHT_FAILED');
assert.equal(patchRes.evaluatedBranch, 'lowBand', 'reports evaluated target branch');
assert.equal(patchRes.evaluatedHeadOid, OID_LOWBAND, 'reports evaluated target HEAD OID');
assert.equal(patchRes.targetBranch, 'lowBand');
assert.equal(patchRes.errors.length, 10);
assert.deepEqual(
  githubCalls.map((c) => c.kind),
  ['getBranchHeadOid', 'getBranchHeadOid', 'fetchMultipleFilesViaGraphQL'],
  'uses zero extra GitHub subrequests beyond source/target HEAD + single GraphQL batch read',
);

// Ground-truth fileContexts assertions
assert.ok(Array.isArray(patchRes.fileContexts), 'returns fileContexts on PREFLIGHT_FAILED');
assert.equal(patchRes.fileContexts.length, 5, 'deduplicates fileContexts to only the 5 failing files');
const totalContextChars = patchRes.fileContexts.reduce((sum, ctx) => sum + ctx.content.length, 0);
assert.ok(totalContextChars <= 16_000, `total fileContexts chars <= 16000 (got ${totalContextChars})`);
for (const ctx of patchRes.fileContexts) {
  assert.ok(ctx.content.length <= 4_800, `${ctx.path} context <= 4800 chars`);
  assert.ok(!/\/\/\s*\.\.\.\s*existing code\s*\.\.\./i.test(ctx.content), `${ctx.path} has zero placeholder comments`);
  assert.ok(!/^\d+\s*\|\s/m.test(ctx.content), `${ctx.path} has zero line-number prefixes inside code`);
}

const headerCtx = patchRes.fileContexts.find((c) => c.path === 'src/HeaderBanner.ts');
assert.ok(headerCtx && headerCtx.truncated === false, 'small failing file is sent in full');
assert.equal(headerCtx.content, smallEscalatedFile, 'small file context is 100% verbatim');

const layoutCtx = patchRes.fileContexts.find((c) => c.path === 'src/LayoutGrid.ts');
assert.ok(layoutCtx && layoutCtx.truncated === true, 'large failing file uses bounded excerpt windows');
assert.ok(layoutCtx.content.includes('--- [lines '), 'large file windows use neutral line headers');
assert.ok(
  layoutCtx.content.includes('computeLayoutMetrics') && layoutCtx.content.includes('selectStreamUrl'),
  'excerpt covers both drifted blocks',
);

const shimCtx = patchRes.fileContexts.find((c) => c.path === 'src/LegacyShim.ts');
assert.ok(shimCtx, 'no-overlap file still provides live context');
const shimErr = patchRes.errors.find((e) => e.file === 'src/LegacyShim.ts');
assert.match(shimErr.matchHint || '', /No similar block found/i);

const layoutErr = patchRes.errors.find((e) => e.file === 'src/LayoutGrid.ts' && e.blockIndex === 1);
assert.ok(
  layoutErr.actualLineStart >= 38 && layoutErr.actualLineStart <= 44,
  'closest-match locates drifted block near line 40',
);
assert.match(layoutErr.matchHint || '', /Closest match at lines \d+-\d+ \(\d+% overlap\)/);

// 3. buildSelfHealingPrompt assertions (8-file pass/fail retention, deduplication, dynamic fence, escalation)
const allTargetFiles = patches.map((p) => p.path);
const prompt = buildSelfHealingPrompt(
  patchRes.errors,
  'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
  'main',
  OID_MAIN,
  5,
  {
    targetFiles: allTargetFiles,
    targetBranch: 'lowBand',
    originalCommitMessage: commitMessage,
    evaluatedBranch: patchRes.evaluatedBranch,
    evaluatedHeadOid: patchRes.evaluatedHeadOid,
    fileContexts: patchRes.fileContexts,
  },
);

assert.ok(prompt.includes('#solve Linter & Preflight Repair Prompt (Repair #5)'), 'uses clean Repair #5 header');
assert.ok(!/Retry\s*5\/3|\(5\/3\)/i.test(prompt), 'never emits Retry 5/3');
assert.ok(prompt.includes(`Evaluated HEAD commit: "${OID_LOWBAND}"`), 'prints evaluated target branch OID');
assert.ok(prompt.includes('branch "lowBand"'), 'names evaluated branch');
assert.ok(
  prompt.includes(`Target Files in Scope: ${allTargetFiles.join(', ')}`),
  'preserves Target Files in Scope contract',
);
assert.ok(
  prompt.includes('Anchor Context: Provide 2–4 lines of verbatim surrounding context'),
  'preserves Anchor Context contract',
);
assert.ok(prompt.includes('directly importable Markdown/JSON patch block'), 'preserves importable block contract');
assert.ok(prompt.includes(JSON.stringify(commitMessage)), 'preserves original semantic commitMessage');
assert.ok(prompt.includes('Files With Errors (5):'), 'lists 5 failing files');
assert.ok(
  prompt.includes(
    'Already Valid Files (keep intact in your single consolidated replacement JSON — nothing was committed) (3): src/DesktopMediaSlideshow.tsx, src/MobileSingleColumnMediaSwiper.tsx, src/FeedItem.tsx',
  ),
  'lists the 3 passing files to keep intact',
);
assert.ok(prompt.includes('[Block 1/4] src/HeaderBanner.ts'), 'prints blockIndex/blockCount');
assert.ok(prompt.includes('LIVE FILE GROUND TRUTH (branch "lowBand" @'), 'renders LIVE FILE GROUND TRUTH section');
assert.ok(
  prompt.includes('````ts\nexport interface HeaderConfig'),
  'uses 4-backtick fence when file contains triple backticks',
);
assert.ok(
  prompt.includes('Escalation Permitted: For ') &&
    prompt.includes('src/HeaderBanner.ts') &&
    prompt.includes('(full live file provided below), you may use "action": "modify" with complete "fullContent"'),
  'permits fullContent escalation on repair >= 2 for full files',
);

const firstTryPrompt = buildSelfHealingPrompt(
  patchRes.errors,
  'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
  'main',
  OID_MAIN,
  1,
  {
    targetFiles: allTargetFiles,
    targetBranch: 'lowBand',
    originalCommitMessage: commitMessage,
    evaluatedBranch: patchRes.evaluatedBranch,
    evaluatedHeadOid: patchRes.evaluatedHeadOid,
    fileContexts: patchRes.fileContexts,
  },
);
assert.ok(
  firstTryPrompt.includes(
    'Escalation Permitted: For src/HeaderBanner.ts (full live file provided below), you may use "action": "modify" with complete "fullContent"',
  ),
  'on repair #1, permits fullContent escalation specifically for >= 3 errors on full file',
);

// Legacy worker compatibility: strip embedded Target snippet tails without duplicating snippet noise
const legacyPrompt = buildSelfHealingPrompt(
  [
    {
      file: 'src/Legacy.ts',
      stage: 'SEARCH_REPLACE',
      message:
        'Search block could not be resolved for file "src/Legacy.ts".\nTarget snippet:\nconst a = 1;\nconst b = 2;',
      codeSnippet: 'const a = 1;\nconst b = 2;',
    },
  ],
  'owner/repo',
  'main',
  OID_MAIN,
  2,
);
assert.ok(!legacyPrompt.includes('Target snippet:'), 'strips legacy Target snippet tail in HUD prompt');
assert.equal(legacyPrompt.split('const a = 1;').length - 1, 1, 'never prints the same snippet twice');

const cappedPrompt = buildSelfHealingPrompt(patchRes.errors, 'owner/repo', 'main', OID_MAIN, 1, {
  targetFiles: allTargetFiles,
  fileContexts: patchRes.fileContexts,
  maxPromptChars: 3_200,
});
assert.ok(cappedPrompt.length <= 3_200, `enforces maxPromptChars budget (got ${cappedPrompt.length})`);

// 3b. Overflow prompt budgeting: 400 long errors must keep the output contract intact
const overflowErrors = Array.from({ length: 400 }, (_, idx) => ({
  file: `src/File${idx % 40}.ts`,
  stage: 'SEARCH_REPLACE',
  message: `Search block could not be resolved for file "src/File${idx % 40}.ts". ${'x'.repeat(220)}`,
  blockIndex: (idx % 4) + 1,
  blockCount: 4,
  matchHint: 'No similar block found; verify the anchor context and retry.',
}));

const defaultOverflowPrompt = buildSelfHealingPrompt(overflowErrors, 'owner/repo', 'main', OID_MAIN, 1);
assert.ok(
  defaultOverflowPrompt.length <= 24_000,
  `overflow prompt stays within 24k (got ${defaultOverflowPrompt.length})`,
);
assert.ok(defaultOverflowPrompt.includes('Fix Instructions:'), 'overflow prompt keeps Fix Instructions');
assert.ok(
  defaultOverflowPrompt.includes('directly importable Markdown/JSON patch block'),
  'overflow prompt keeps importable JSON/Markdown contract',
);
assert.match(
  defaultOverflowPrompt,
  /more error\(s\) omitted to preserve prompt budget/,
  'overflow prompt carries the omission marker',
);

const narrowOverflowPrompt = buildSelfHealingPrompt(overflowErrors, 'owner/repo', 'main', OID_MAIN, 1, {
  maxPromptChars: 3_200,
});
assert.ok(
  narrowOverflowPrompt.length <= 3_200,
  `narrow overflow prompt stays within 3200 (got ${narrowOverflowPrompt.length})`,
);
assert.ok(narrowOverflowPrompt.includes('Fix Instructions:'), 'narrow overflow prompt keeps Fix Instructions');
assert.ok(
  narrowOverflowPrompt.includes('directly importable Markdown/JSON patch block'),
  'narrow overflow prompt keeps importable JSON/Markdown contract',
);
assert.match(
  narrowOverflowPrompt,
  /more error\(s\) omitted to preserve prompt budget/,
  'narrow overflow prompt carries the omission marker',
);

// 3c. Bounded path lists: 400 errors across 40 files with a 700-file target scope must not evict instructions
const manyTargetFiles = Array.from(
  { length: 700 },
  (_, idx) => `src/targets/FeatureModule${String(idx).padStart(3, '0')}.ts`,
);
const closedJsonFence = /```json\r?\n[\s\S]*?```/;

const largeBatchPrompt = buildSelfHealingPrompt(overflowErrors, 'owner/repo', 'main', OID_MAIN, 7, {
  targetFiles: manyTargetFiles,
});
assert.ok(largeBatchPrompt.length <= 24_000, `large-batch prompt stays within 24k (got ${largeBatchPrompt.length})`);
assert.ok(largeBatchPrompt.includes('Fix Instructions:'), 'large-batch prompt keeps Fix Instructions');
assert.ok(
  largeBatchPrompt.includes('directly importable Markdown/JSON patch block'),
  'large-batch prompt keeps the importable contract',
);
assert.ok(!closedJsonFence.test(largeBatchPrompt), 'large-batch prompt emits zero harvestable ```json example fences');
assert.ok(
  largeBatchPrompt.includes('"commitMessage"') &&
    largeBatchPrompt.includes('"patches"') &&
    largeBatchPrompt.includes('"action": "modify"') &&
    largeBatchPrompt.includes('"action": "create"') &&
    largeBatchPrompt.includes('"create" requires "fullContent" — never "content"') &&
    largeBatchPrompt.includes('"action": "delete"'),
  'large-batch prompt keeps complete inline V2 schema rules',
);
assert.match(
  largeBatchPrompt,
  /more error\(s\) omitted to preserve prompt budget/,
  'large-batch prompt keeps the omission marker',
);
assert.match(largeBatchPrompt, /\.\.\. \(\+\d+ more\)/, 'large-batch prompt caps the 700-file path lists');

const narrowBatchPrompt = buildSelfHealingPrompt(overflowErrors, 'owner/repo', 'main', OID_MAIN, 7, {
  targetFiles: manyTargetFiles.slice(0, 80),
  maxPromptChars: 3_200,
});
assert.ok(
  narrowBatchPrompt.length <= 3_200,
  `narrow large-batch prompt stays within 3200 (got ${narrowBatchPrompt.length})`,
);
assert.ok(narrowBatchPrompt.includes('Fix Instructions:'), 'narrow large-batch prompt keeps Fix Instructions');
assert.ok(
  narrowBatchPrompt.includes('directly importable Markdown/JSON patch block'),
  'narrow large-batch prompt keeps the importable contract',
);
assert.ok(
  !closedJsonFence.test(narrowBatchPrompt),
  'narrow large-batch prompt emits zero harvestable ```json example fences',
);
assert.ok(
  narrowBatchPrompt.includes('"commitMessage"') &&
    narrowBatchPrompt.includes('"patches"') &&
    narrowBatchPrompt.includes('"action": "modify"') &&
    narrowBatchPrompt.includes('"action": "create"') &&
    narrowBatchPrompt.includes('"create" requires "fullContent" — never "content"') &&
    narrowBatchPrompt.includes('"action": "delete"'),
  'narrow large-batch prompt keeps complete inline V2 schema rules under 3200-char budget',
);
assert.match(
  narrowBatchPrompt,
  /more error\(s\) omitted to preserve prompt budget/,
  'narrow large-batch prompt keeps the omission marker',
);

const smallBatchTargets = Array.from({ length: 10 }, (_, idx) => `src/small/BatchFile${idx}.ts`);
const smallBatchPrompt = buildSelfHealingPrompt(overflowErrors.slice(0, 2), 'owner/repo', 'main', OID_MAIN, 1, {
  targetFiles: smallBatchTargets,
});
assert.ok(
  smallBatchPrompt.includes('Whole-Batch Status Breakdown'),
  'small batch still renders the whole-batch breakdown',
);
assert.ok(
  smallBatchPrompt.includes(`Target Files in Scope: ${smallBatchTargets.join(', ')}`),
  'small batch keeps the exact comma-joined scope list',
);
assert.ok(
  smallBatchPrompt.includes(
    `Already Valid Files (keep intact in your single consolidated replacement JSON — nothing was committed) (10): ${smallBatchTargets.join(', ')}`,
  ),
  'small batch keeps the exact comma-joined valid-file list',
);

// 4. Manual-only invariant verification
const mockConfig = {
  workerUrl: 'https://example.workers.dev',
  workerSecret: 'secret',
  owner: 'alexanderpeschkaGit',
  repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
  branch: 'main',
  targetBranch: 'lowBand',
  includePaths: [],
  persistToGitHub: false,
  maxChunkChars: 85_000,
  includeRecentCommits: false,
};
const mockState = {
  status: 'PREFLIGHT_FAILED',
  statusMessage: '',
  headOid: OID_MAIN,
  retryCount: 4,
  harvestedPatches: [],
  lastErrors: patchRes.errors,
  lastFileContexts: patchRes.fileContexts,
  lastRepairMeta: {
    commitMessage,
    targetFiles: allTargetFiles,
    evaluatedBranch: 'lowBand',
    evaluatedHeadOid: OID_LOWBAND,
  },
};

injectCalls.length = 0;
nextInjectReturn = false;
const missingInputResult = injectManualRepairPrompt(patchRes.errors, mockConfig, mockState);
assert.equal(missingInputResult.injected, false, 'returns injected: false when prompt input is missing');
assert.equal(missingInputResult.nextRepairCount, 4, 'does not burn a repair count when prompt input is missing');
assert.equal(missingInputResult.reason, 'PROMPT_INPUT_NOT_FOUND');
assert.equal(injectCalls.length, 1);
assert.equal(injectCalls[0].autoSubmit, false, 'injectManualRepairPrompt never passes autoSubmit=true');

nextInjectReturn = true;
const manualResult = injectManualRepairPrompt(patchRes.errors, mockConfig, mockState);
assert.equal(manualResult.injected, true);
assert.equal(manualResult.nextRepairCount, 5, 'increments repair count on successful manual injection');
assert.equal(manualResult.reason, 'MANUAL_REPAIR_INJECTED');
assert.equal(injectCalls.length, 2);
assert.equal(injectCalls[1].autoSubmit, false, 'manual repair injection always requires user Send confirmation');
assert.ok(manualResult.prompt.includes('Repair #5'));

// 5. OXC_SYNTAX diagnostics on >140-line TSX file: live ground-truth + post_patch excerpt + Opened-at-line span
const mediaLines = [];
for (let i = 1; i <= 231; i++) {
  if (i === 106) {
    mediaLines.push('export function FeedItemDesktopMedia(props: { width: number }) {');
  } else if (i === 150) {
    mediaLines.push('  const ratio = props.width / 2;');
  } else if (i === 168) {
    mediaLines.push('  const label = "desktop-media";');
  } else if (i === 169) {
    mediaLines.push('  return <div>{ratio}:{label}</div>;');
  } else if (i === 231) {
    mediaLines.push('}');
  } else {
    mediaLines.push(`  // desktop media line ${i}`);
  }
}
const OID_MEDIA = '4444444444444444444444444444444444444444';
const liveMediaTsx = mediaLines.join('\n');
const mediaBranchFiles = {
  'src/components/feed/FeedItemDesktopMedia.tsx': liveMediaTsx,
};
branches.set('media-main', {
  headOid: OID_MEDIA,
  files: { ...mediaBranchFiles },
});

githubCalls.length = 0;
const syntaxPatchRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'media-main',
    expectedHeadOid: OID_MEDIA,
    payload: {
      commitMessage: 'fix(media): adjust desktop ratio',
      patches: [
        {
          path: 'src/components/feed/FeedItemDesktopMedia.tsx',
          action: 'modify',
          blocks: [
            {
              search: '  // desktop media line 149\n  const ratio = props.width / 2;\n  // desktop media line 151',
              replace: '  // desktop media line 149\n  const ratio = (props.width / 2;\n  // desktop media line 151',
            },
          ],
        },
      ],
    },
  },
  'ghp_test_token',
);

assert.equal(syntaxPatchRes.status, 'PREFLIGHT_FAILED');
assert.ok(
  syntaxPatchRes.errors.some((e) => e.stage === 'OXC_SYNTAX' && /Opened at line 106/i.test(e.message)),
  `expected OXC_SYNTAX Opened at line 106 error, got ${JSON.stringify(syntaxPatchRes.errors)}`,
);
assert.deepEqual(
  githubCalls.map((c) => c.kind),
  ['getBranchHeadOid', 'fetchMultipleFilesViaGraphQL'],
  'uses zero extra GitHub subrequests on OXC_SYNTAX failure',
);

const liveMediaCtx = syntaxPatchRes.fileContexts.find(
  (c) => c.path === 'src/components/feed/FeedItemDesktopMedia.tsx' && c.source === 'live',
);
const postMediaCtx = syntaxPatchRes.fileContexts.find(
  (c) => c.path === 'src/components/feed/FeedItemDesktopMedia.tsx' && c.source === 'post_patch',
);
assert.ok(liveMediaCtx, 'emits live baseline context on OXC_SYNTAX failure');
assert.ok(postMediaCtx, 'emits post_patch excerpt context on OXC_SYNTAX failure');
assert.ok(
  liveMediaCtx.content.includes('const ratio = props.width / 2;') &&
    !liveMediaCtx.content.includes('const ratio = (props.width / 2;'),
  'live context reflects committed GitHub content, not broken post-patch output',
);
assert.ok(
  postMediaCtx.content.includes('export function FeedItemDesktopMedia') &&
    postMediaCtx.content.includes('const ratio = (props.width / 2;'),
  'post_patch excerpt includes both Opened-at line 106 and broken line 150',
);
for (const ctx of syntaxPatchRes.fileContexts) {
  assert.ok(ctx.content.length <= 4_800, `context <= 4800 chars (got ${ctx.content.length})`);
}
const syntaxTotalChars = syntaxPatchRes.fileContexts.reduce((s, c) => s + c.content.length, 0);
assert.ok(syntaxTotalChars <= 16_000, `total context <= 16000 chars (got ${syntaxTotalChars})`);

const syntaxRepairPrompt = buildSelfHealingPrompt(
  syntaxPatchRes.errors,
  'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
  'media-main',
  OID_MEDIA,
  1,
  {
    targetFiles: ['src/components/feed/FeedItemDesktopMedia.tsx'],
    evaluatedBranch: syntaxPatchRes.evaluatedBranch,
    evaluatedHeadOid: syntaxPatchRes.evaluatedHeadOid,
    fileContexts: syntaxPatchRes.fileContexts,
  },
);
assert.ok(
  syntaxRepairPrompt.includes('LIVE FILE GROUND TRUTH (branch "media-main" @'),
  'renders LIVE FILE GROUND TRUTH section',
);
assert.ok(syntaxRepairPrompt.includes('REJECTED POST-PATCH RESULT'), 'renders REJECTED POST-PATCH RESULT section');
assert.ok(
  syntaxRepairPrompt.includes('NEVER copy "search" anchors from this section for existing files'),
  'warns not to copy search anchors from rejected post-patch output',
);

// Newly created file with OXC_SYNTAX error has no live baseline and emits source: 'post_patch'
const createSyntaxRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'media-main',
    expectedHeadOid: OID_MEDIA,
    payload: {
      commitMessage: 'feat: create broken file',
      patches: [
        {
          path: 'src/NewBroken.ts',
          action: 'create',
          fullContent: 'export function broken() {\n  return (1 + 2;\n}\n',
        },
      ],
    },
  },
  'ghp_test_token',
);
assert.equal(createSyntaxRes.status, 'PREFLIGHT_FAILED');
assert.equal(createSyntaxRes.fileContexts.length, 1);
assert.equal(createSyntaxRes.fileContexts[0].source, 'post_patch');

// 6a. Multi-block insert-then-fail reports committed-baseline line coordinates and live baseline excerpt
const shiftLines = [];
for (let i = 1; i <= 190; i++) {
  if (i === 15) {
    shiftLines.push('export const SHIFT_ANCHOR = 1;');
  } else if (i === 155) {
    shiftLines.push('export function evaluateBaselineCoords(flag: boolean) {');
    shiftLines.push('  const mode = flag ? "live-a" : "live-b";');
    shiftLines.push('  return mode;');
    shiftLines.push('}');
  } else {
    shiftLines.push(`// shift baseline line ${i}`);
  }
}
const OID_SHIFT = '5555555555555555555555555555555555555555';
const shiftBaseline = shiftLines.join('\n');
branches.set('shift-main', {
  headOid: OID_SHIFT,
  files: { 'src/MultiBlockShift.ts': shiftBaseline },
});

const insertedTwentyLines = Array.from(
  { length: 20 },
  (_, idx) => `export const INSERTED_${idx + 1} = ${idx + 1};`,
).join('\n');
const shiftPatchRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'shift-main',
    expectedHeadOid: OID_SHIFT,
    payload: {
      commitMessage: 'fix: insert then fail at drifted anchor',
      patches: [
        {
          path: 'src/MultiBlockShift.ts',
          action: 'modify',
          blocks: [
            {
              search: 'export const SHIFT_ANCHOR = 1;',
              replace: `export const SHIFT_ANCHOR = 1;\n${insertedTwentyLines}`,
            },
            {
              search:
                'export function evaluateBaselineCoords(flag: boolean) {\n  const mode = flag ? "wrong-a" : "wrong-b";\n  return mode;',
              replace:
                'export function evaluateBaselineCoords(flag: boolean) {\n  const mode = flag ? "next-a" : "next-b";\n  return mode;',
            },
          ],
        },
      ],
    },
  },
  'ghp_test_token',
);

assert.equal(shiftPatchRes.status, 'PREFLIGHT_FAILED');
const shiftErr = shiftPatchRes.errors.find(
  (e) => e.file === 'src/MultiBlockShift.ts' && e.stage === 'SEARCH_REPLACE' && e.blockIndex === 2,
);
assert.ok(shiftErr, 'captures block 2 SEARCH_REPLACE failure after block 1 insert');
assert.ok(
  shiftErr.actualLineStart >= 153 && shiftErr.actualLineStart <= 157,
  `actualLineStart must be in committed baseline coordinates near 155, not shifted +20 (got ${shiftErr.actualLineStart})`,
);
const shiftLiveCtx = shiftPatchRes.fileContexts.find((c) => c.path === 'src/MultiBlockShift.ts' && c.source === 'live');
assert.ok(shiftLiveCtx, 'emits live baseline context for multi-block insert-then-fail');
assert.ok(
  shiftLiveCtx.content.includes('evaluateBaselineCoords') && !shiftLiveCtx.content.includes('INSERTED_1'),
  'live baseline excerpt centers on baseline line 155 without inserted working-buffer lines',
);

// 6b. Syntax error on modified >140-line file after earlier insert windows the changed baseline region in live context
const syntaxShiftLines = [];
for (let i = 1; i <= 200; i++) {
  if (i === 15) {
    syntaxShiftLines.push('export const SYNTAX_TOP_ANCHOR = true;');
  } else if (i === 160) {
    syntaxShiftLines.push('export function computeTailValue(input: number) {');
    syntaxShiftLines.push('  return input + 1;');
    syntaxShiftLines.push('}');
  } else {
    syntaxShiftLines.push(`// syntax shift line ${i}`);
  }
}
const OID_SYNTAX_SHIFT = '6666666666666666666666666666666666666666';
branches.set('syntax-shift-main', {
  headOid: OID_SYNTAX_SHIFT,
  files: { 'src/SyntaxShift.ts': syntaxShiftLines.join('\n') },
});

const insertedFifteenLines = Array.from(
  { length: 15 },
  (_, idx) => `export const SYN_INS_${idx + 1} = ${idx + 1};`,
).join('\n');
const syntaxShiftRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'syntax-shift-main',
    expectedHeadOid: OID_SYNTAX_SHIFT,
    payload: {
      commitMessage: 'fix: shift lines then introduce syntax error at tail',
      patches: [
        {
          path: 'src/SyntaxShift.ts',
          action: 'modify',
          blocks: [
            {
              search: 'export const SYNTAX_TOP_ANCHOR = true;',
              replace: `export const SYNTAX_TOP_ANCHOR = true;\n${insertedFifteenLines}`,
            },
            {
              search: 'export function computeTailValue(input: number) {\n  return input + 1;\n}',
              replace: 'export function computeTailValue(input: number) {\n  return (input + 1;\n}',
            },
          ],
        },
      ],
    },
  },
  'ghp_test_token',
);

assert.equal(syntaxShiftRes.status, 'PREFLIGHT_FAILED');
assert.ok(
  syntaxShiftRes.errors.some((e) => e.file === 'src/SyntaxShift.ts' && e.stage === 'OXC_SYNTAX'),
  'detects OXC_SYNTAX error in modified tail function',
);
const syntaxShiftLiveCtx = syntaxShiftRes.fileContexts.find(
  (c) => c.path === 'src/SyntaxShift.ts' && c.source === 'live',
);
const syntaxShiftPostCtx = syntaxShiftRes.fileContexts.find(
  (c) => c.path === 'src/SyntaxShift.ts' && c.source === 'post_patch',
);
assert.ok(syntaxShiftLiveCtx, 'emits live baseline context for modified file syntax error');
assert.ok(syntaxShiftPostCtx, 'emits post_patch context for modified file syntax error');
assert.ok(
  syntaxShiftLiveCtx.content.includes('export function computeTailValue(input: number)') &&
    syntaxShiftLiveCtx.content.includes('return input + 1;') &&
    !syntaxShiftLiveCtx.content.includes('return (input + 1;'),
  'live excerpt captures the changed baseline region around line 160',
);
assert.ok(
  syntaxShiftPostCtx.content.includes('return (input + 1;'),
  'post_patch excerpt captures the broken post-patch syntax line',
);

// 7. Unchanged-file CUSTOM_RULE diagnostics keep the error-line window (no 1-60 fallback)
const unchangedLines = [];
for (let i = 1; i <= 180; i++) {
  if (i === 1) {
    unchangedLines.push('export function unchangedDiagnosticHelper(input: number) {');
  } else if (i === 150) {
    unchangedLines.push("  console.log('unchanged-violation');");
  } else if (i === 180) {
    unchangedLines.push('}');
  } else {
    unchangedLines.push(`  // unchanged diagnostic line ${i}`);
  }
}
const unchangedContent = unchangedLines.join('\n');
const OID_UNCHANGED = '7777777777777777777777777777777777777777';
branches.set('unchanged-main', {
  headOid: OID_UNCHANGED,
  files: { 'src/UnchangedDiagnostic.ts': unchangedContent },
});

githubCalls.length = 0;
const unchangedRes = await handlePatchRequest(
  {
    repo: 'alexanderpeschkaGit/sikanda_projectinart_11-on-main',
    branch: 'unchanged-main',
    expectedHeadOid: OID_UNCHANGED,
    payload: {
      commitMessage: 'chore: identical fullContent must still surface diagnostics',
      preflight: { forbidPatterns: ['console\\.log'] },
      patches: [
        {
          path: 'src/UnchangedDiagnostic.ts',
          action: 'modify',
          fullContent: unchangedContent,
        },
      ],
    },
  },
  'ghp_test_token',
);

assert.equal(unchangedRes.status, 'PREFLIGHT_FAILED', 'unchanged fullContent with a violation fails preflight');
const unchangedErr = unchangedRes.errors.find(
  (e) => e.file === 'src/UnchangedDiagnostic.ts' && e.stage === 'CUSTOM_RULE',
);
assert.ok(unchangedErr, 'reports a CUSTOM_RULE error for the unchanged file');
assert.equal(unchangedErr.line, 150, 'reports the exact violation line');
const unchangedCtx = unchangedRes.fileContexts.find(
  (c) => c.path === 'src/UnchangedDiagnostic.ts' && c.source === 'live',
);
assert.ok(unchangedCtx, 'emits a live context for the unchanged file');
assert.ok(
  unchangedCtx.content.includes("console.log('unchanged-violation');"),
  'live context includes the violation line',
);
const unchangedHeader = unchangedCtx.content.match(/--- \[lines (\d+)-(\d+) of (\d+)\] ---/);
assert.ok(unchangedHeader, 'live context uses a bounded line window header');
const unchangedStart = Number(unchangedHeader[1]);
const unchangedEnd = Number(unchangedHeader[2]);
assert.ok(
  unchangedStart <= 150 && unchangedEnd >= 150,
  `live context window covers line 150 (got ${unchangedHeader[0]})`,
);
assert.ok(!(unchangedStart === 1 && unchangedEnd === 60), 'live context is not the head-only 1-60 fallback');
assert.deepEqual(
  githubCalls.map((c) => c.kind),
  ['getBranchHeadOid', 'fetchMultipleFilesViaGraphQL'],
  'unchanged-file diagnostics add zero extra GitHub subrequests',
);

// 8. Closest-match diagnostics: 200k size cap + single-entry parse reuse
const diagnosticsBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/patchDiagnostics.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const diagnosticsModule = await import(
  `data:text/javascript;base64,${Buffer.from(diagnosticsBuild.outputFiles[0].text).toString('base64')}`
);
const { findClosestSearchMatch, MAX_DIAGNOSTIC_FILE_CHARS } = diagnosticsModule;

assert.equal(MAX_DIAGNOSTIC_FILE_CHARS, 200_000, 'exports the 200,000-char diagnostic cap');

const oversizedResult = findClosestSearchMatch('x'.repeat(MAX_DIAGNOSTIC_FILE_CHARS + 1), 'const alpha = 1;');
assert.equal(oversizedResult.overlapPct, 0, 'oversized file returns overlapPct 0');
assert.match(
  oversizedResult.matchHint || '',
  /File exceeds closest-match diagnostic cap \(200,000 chars\)/,
  'oversized file returns the cap hint',
);
assert.equal(oversizedResult.actualLineStart, undefined, 'oversized file skips line resolution');

const sampleFile = ['const alpha = 1;', 'const beta = 2;', 'const gamma = 3;'].join('\n');
const sampleSearch = ['const alpha = 1;', 'const beta = 2;'].join('\n');
const firstMatch = findClosestSearchMatch(sampleFile, sampleSearch);
assert.equal(firstMatch.actualLineStart, 1, 'small exact block resolves actualLineStart');
assert.equal(firstMatch.actualLineEnd, 2, 'small exact block resolves actualLineEnd');
assert.match(firstMatch.matchHint || '', /Closest match at lines 1-2/, 'small exact block emits a matchHint');

const secondMatch = findClosestSearchMatch(sampleFile, sampleSearch);
assert.deepEqual(secondMatch, firstMatch, 'consecutive calls on identical content return identical results');

// 9. Repair prompt schema includes create ("fullContent", never "content") and delete alongside modify
const parserBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'shared/patchPayloadParser.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const parserModule = await import(
  `data:text/javascript;base64,${Buffer.from(parserBuild.outputFiles[0].text).toString('base64')}`
);
const { parseV2PatchPayloadFromCode } = parserModule;

const missingFileRes = await applyPatchesInMemory(
  [
    {
      path: 'packages/userscript-hud/src/ui/hudPanelDrag.ts',
      action: 'modify',
      blocks: [{ search: 'x', replace: 'y' }],
    },
  ],
  {},
  undefined,
  () => [],
);
assert.equal(missingFileRes.errors.length, 1);
assert.match(missingFileRes.errors[0].message, /action "create" with "fullContent"/i);

const missingFileRepairPrompt = buildSelfHealingPrompt(missingFileRes.errors, 'owner/repo', 'main', OID_MAIN, 1, {
  targetFiles: ['packages/userscript-hud/src/ui/hudPanelDrag.ts'],
});
assert.ok(
  missingFileRepairPrompt.includes('"create" requires "fullContent" — never "content"'),
  'repair prompt explicitly requires fullContent instead of content for create',
);
assert.ok(missingFileRepairPrompt.includes('"commitMessage"'), 'repair prompt documents commitMessage inline');
assert.ok(missingFileRepairPrompt.includes('"patches"'), 'repair prompt documents patches inline');
assert.ok(missingFileRepairPrompt.includes('"action": "modify"'), 'repair prompt documents modify inline');
assert.ok(missingFileRepairPrompt.includes('"action": "create"'), 'repair prompt documents create inline');
assert.ok(missingFileRepairPrompt.includes('"action": "delete"'), 'repair prompt documents delete inline');

assert.ok(
  !closedJsonFence.test(missingFileRepairPrompt),
  'repair prompt must not emit a harvestable ```json example fence',
);
assert.equal(
  parseV2PatchPayloadFromCode(missingFileRepairPrompt),
  null,
  'repair prompt itself must not parse as a harvestable V2 patch payload',
);
assert.equal(
  parseV2PatchPayloadFromCode(narrowBatchPrompt),
  null,
  'narrow-budget repair prompt must not parse as a harvestable V2 patch payload',
);

// 10. Actionable .github/workflows/ PAT error diagnostics (message-based and path-based 403/404)
const githubErrorBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/utils/githubError.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const githubErrorModule = await import(
  `data:text/javascript;base64,${Buffer.from(githubErrorBuild.outputFiles[0].text).toString('base64')}`
);
const { classifyGitHubError, GitHubApiError } = githubErrorModule;

const msgScopeErr = classifyGitHubError(
  new Error(
    'GitHub GraphQL error: refusing to allow a Personal Access Token to create or update workflow without `workflow` scope',
  ),
  { repo: 'owner/repo', branch: 'main', operation: 'commit' },
);
assert.equal(msgScopeErr.code, 'AUTH_FORBIDDEN');
assert.equal(msgScopeErr.httpStatus, 403);
assert.match(msgScopeErr.message, /least-privilege GITHUB_PAT/);
assert.match(msgScopeErr.message, /GitHub's web editor \/ Pull Request/);
assert.doesNotMatch(msgScopeErr.message, /Workflows: Read and write/);

const msgOAuthErr = classifyGitHubError(
  new Error(
    'GitHub GraphQL error: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml`',
  ),
  { repo: 'owner/repo', branch: 'main' },
);
assert.equal(msgOAuthErr.code, 'AUTH_FORBIDDEN');
assert.match(msgOAuthErr.message, /least-privilege GITHUB_PAT/);
assert.doesNotMatch(msgOAuthErr.message, /Workflows: Read and write/);

const path403Err = classifyGitHubError(
  new Error('GitHub GraphQL HTTP error 403 (Forbidden): Resource not accessible by personal access token'),
  {
    repo: 'owner/repo',
    branch: 'main',
    operation: 'commit',
    paths: ['.github/workflows/release-and-deploy.yml'],
  },
);
assert.equal(path403Err.code, 'AUTH_FORBIDDEN');
assert.equal(path403Err.httpStatus, 403);
assert.match(path403Err.message, /least-privilege GITHUB_PAT/);
assert.match(path403Err.message, /GitHub's web editor \/ Pull Request/);
assert.doesNotMatch(path403Err.message, /Workflows: Read and write/);

const path404HttpErr = classifyGitHubError(new Error('GitHub GraphQL HTTP error 404 (Not Found): Not Found'), {
  repo: 'owner/repo',
  branch: 'main',
  operation: 'commit',
  paths: ['.github/workflows/ci.yml'],
});
assert.equal(path404HttpErr.code, 'AUTH_FORBIDDEN');
assert.equal(path404HttpErr.httpStatus, 403);
assert.match(path404HttpErr.message, /least-privilege GITHUB_PAT/);
assert.doesNotMatch(path404HttpErr.message, /Workflows: Read and write/);

const path404GraphqlErr = classifyGitHubError(
  new GitHubApiError({
    message: 'GitHub GraphQL error: Could not resolve to a Repository with the name owner/repo',
    code: 'REPO_NOT_FOUND',
    httpStatus: 404,
    graphqlTypes: ['NOT_FOUND'],
    retryable: false,
  }),
  {
    repo: 'owner/repo',
    branch: 'main',
    operation: 'commit',
    paths: ['.github/workflows/ci.yml'],
  },
);
assert.equal(path404GraphqlErr.code, 'AUTH_FORBIDDEN');
assert.match(path404GraphqlErr.message, /least-privilege GITHUB_PAT/);

const nonWorkflow403Err = classifyGitHubError(
  new Error('GitHub GraphQL HTTP error 403 (Forbidden): Resource not accessible by personal access token'),
  {
    repo: 'owner/repo',
    branch: 'main',
    operation: 'commit',
    paths: ['src/app.ts'],
  },
);
assert.equal(nonWorkflow403Err.code, 'AUTH_FORBIDDEN');
assert.match(nonWorkflow403Err.message, /Contents: Read and write/);
assert.ok(
  !/least-privilege GITHUB_PAT/.test(nonWorkflow403Err.message),
  'non-workflow 403 preserves standard Contents-only diagnostic',
);

const nonWorkflow404Err = classifyGitHubError(
  new GitHubApiError({
    message: 'GitHub GraphQL error: Could not resolve to a Repository with the name owner/missing',
    code: 'REPO_NOT_FOUND',
    httpStatus: 404,
    graphqlTypes: ['NOT_FOUND'],
    retryable: false,
  }),
  { repo: 'owner/missing', branch: 'main', paths: ['src/app.ts'] },
);
assert.equal(nonWorkflow404Err.code, 'REPO_NOT_FOUND');
assert.equal(nonWorkflow404Err.httpStatus, 404);
assert.ok(!/least-privilege GITHUB_PAT/.test(nonWorkflow404Err.message), 'non-workflow 404 stays REPO_NOT_FOUND');

const workflowConflictErr = classifyGitHubError(
  new Error(
    `GitHub GraphQL error: Expected branch to point to "${OID_MAIN}" but it points to "${OID_LOWBAND}" for .github/workflows/ci.yml`,
  ),
  {
    repo: 'owner/repo',
    branch: 'main',
    operation: 'commit',
    paths: ['.github/workflows/ci.yml'],
  },
);
assert.equal(
  workflowConflictErr.code,
  'GIT_CONFLICT',
  'GIT_CONFLICT touching .github/workflows/ is not misclassified as AUTH_FORBIDDEN',
);

// 11. No-op .github/workflows/ read in allTargetPaths must NOT trigger missing Workflows scope classification
{
  const OID_WF_NOOP = '8888888888888888888888888888888888888888';
  const workflowContent = 'name: CI\non: [push]\n';
  branches.set('wf-noop-main', {
    headOid: OID_WF_NOOP,
    files: {
      'src/app.ts': 'export const count = 1;\n',
      '.github/workflows/ci.yml': workflowContent,
    },
  });

  const noopWorkflowBatch = {
    commitMessage: 'fix: update app count (idempotent workflow entry)',
    patches: [
      {
        path: 'src/app.ts',
        action: 'modify',
        blocks: [
          {
            search: 'export const count = 1;',
            replace: 'export const count = 2;',
          },
        ],
      },
      {
        path: '.github/workflows/ci.yml',
        action: 'modify',
        fullContent: workflowContent,
      },
    ],
  };

  const origCreateCommit = globalThis.__diagPatchMocks.createCommitOnBranch;
  try {
    // 11a. Unrelated 403 during commit when only src/app.ts is mutated must stay Contents-only (not Workflows)
    globalThis.__diagPatchMocks.createCommitOnBranch = async () => {
      throw new Error('GitHub GraphQL HTTP error 403 (Forbidden): Resource not accessible by personal access token');
    };
    const noop403Res = await handlePatchRequest(
      {
        repo: 'owner/repo',
        branch: 'wf-noop-main',
        expectedHeadOid: OID_WF_NOOP,
        payload: noopWorkflowBatch,
      },
      'ghp_test_token',
      () => [],
    );
    assert.equal(noop403Res.status, 'ERROR');
    assert.equal(noop403Res.errorCode, 'AUTH_FORBIDDEN');
    assert.match(noop403Res.errorMessage || '', /Contents: Read and write/);
    assert.ok(
      !/least-privilege GITHUB_PAT/.test(noop403Res.errorMessage || ''),
      'no-op .github/workflows/ read does not misclassify unrelated 403 as workflow-refusal',
    );

    // 11b. Unrelated 404 during commit when only src/app.ts is mutated must stay REPO_NOT_FOUND (not Workflows AUTH_FORBIDDEN)
    globalThis.__diagPatchMocks.createCommitOnBranch = async () => {
      throw new Error('GitHub GraphQL HTTP error 404 (Not Found): Not Found');
    };
    const noop404Res = await handlePatchRequest(
      {
        repo: 'owner/repo',
        branch: 'wf-noop-main',
        expectedHeadOid: OID_WF_NOOP,
        payload: noopWorkflowBatch,
      },
      'ghp_test_token',
      () => [],
    );
    assert.equal(noop404Res.status, 'ERROR');
    assert.notEqual(
      noop404Res.errorCode,
      'AUTH_FORBIDDEN',
      'no-op workflow read does not turn unrelated 404 into AUTH_FORBIDDEN',
    );
    assert.ok(
      !/least-privilege GITHUB_PAT/.test(noop404Res.errorMessage || ''),
      'no-op .github/workflows/ read does not misclassify unrelated 404 as workflow-refusal',
    );

    // 11c. Positive control: actually mutating .github/workflows/ci.yml surfaces least-privilege workflow guidance on 403
    globalThis.__diagPatchMocks.createCommitOnBranch = async () => {
      throw new Error('GitHub GraphQL HTTP error 403 (Forbidden): Resource not accessible by personal access token');
    };
    const realWf403Res = await handlePatchRequest(
      {
        repo: 'owner/repo',
        branch: 'wf-noop-main',
        expectedHeadOid: OID_WF_NOOP,
        payload: {
          commitMessage: 'ci: update workflow',
          patches: [
            {
              path: '.github/workflows/ci.yml',
              action: 'modify',
              fullContent: 'name: CI\non: [push, pull_request]\n',
            },
          ],
        },
      },
      'ghp_test_token',
      () => [],
    );
    assert.equal(realWf403Res.status, 'ERROR');
    assert.equal(realWf403Res.errorCode, 'AUTH_FORBIDDEN');
    assert.match(
      realWf403Res.errorMessage || '',
      /least-privilege GITHUB_PAT/,
      'mutating .github/workflows/ci.yml surfaces least-privilege workflow guidance on 403',
    );
    assert.doesNotMatch(realWf403Res.errorMessage || '', /Workflows: Read and write/);
  } finally {
    globalThis.__diagPatchMocks.createCommitOnBranch = origCreateCommit;
  }
}

// 12. Ambiguous SEARCH/REPLACE PREFLIGHT_FAILED diagnostics & V2 unifiedDiff payload support
{
  const OID_AMBIG = '9999999999999999999999999999999999999999';
  const ambigFile = [
    'export function alpha() {',
    '  const status = "idle";',
    '  return status;',
    '}',
    'export function beta() {',
    '  const status = "idle";',
    '  return status;',
    '}',
    'export const alreadyPresent = "active-status-token";',
    '',
  ].join('\n');
  branches.set('ambig-main', {
    headOid: OID_AMBIG,
    files: { 'src/Ambiguous.ts': ambigFile },
  });

  const ambigRes = await handlePatchRequest(
    {
      repo: 'owner/repo',
      branch: 'ambig-main',
      expectedHeadOid: OID_AMBIG,
      dryRun: true,
      payload: {
        commitMessage: 'fix: ambiguous update',
        patches: [
          {
            path: 'src/Ambiguous.ts',
            action: 'modify',
            blocks: [
              {
                search: '  const status = "idle";',
                replace: 'export const alreadyPresent = "active-status-token";',
              },
            ],
          },
        ],
      },
    },
    'ghp_test_token',
    () => [],
  );

  assert.equal(ambigRes.status, 'PREFLIGHT_FAILED', 'ambiguous block returns PREFLIGHT_FAILED (not NO_CHANGES_NEEDED)');
  assert.equal(ambigRes.errors.length, 1);
  assert.equal(ambigRes.errors[0].stage, 'SEARCH_REPLACE');
  assert.equal(ambigRes.errors[0].line, 2);
  assert.equal(ambigRes.errors[0].actualLineStart, 2);
  assert.match(ambigRes.errors[0].message, /matched 2 times \(lines 2, 6\)/i);
  assert.ok(
    ambigRes.fileContexts.some((c) => c.path === 'src/Ambiguous.ts' && c.source === 'live'),
    'emits live file context for ambiguous match diagnostics',
  );

  const validUnifiedPayloadText = JSON.stringify({
    commitMessage: 'refactor: update beta via unifiedDiff',
    patches: [
      {
        path: 'src/Ambiguous.ts',
        action: 'modify',
        unifiedDiff: [
          '@@ -5,4 +5,4 @@',
          ' export function beta() {',
          '-  const status = "idle";',
          '+  const status = "ready";',
          '   return status;',
          ' }',
        ].join('\n'),
      },
    ],
  });
  const parsedUnified = parseV2PatchPayloadFromCode(validUnifiedPayloadText);
  assert.ok(parsedUnified, 'parseV2PatchPayloadFromCode accepts modify operation with unifiedDiff');
  assert.equal(parsedUnified.patches[0].path, 'src/Ambiguous.ts');

  const invalidUnifiedPayloadText = JSON.stringify({
    commitMessage: 'bad: unifiedDiff missing hunk marker',
    patches: [{ path: 'src/Ambiguous.ts', action: 'modify', unifiedDiff: 'not a diff' }],
  });
  assert.equal(
    parseV2PatchPayloadFromCode(invalidUnifiedPayloadText),
    null,
    'parseV2PatchPayloadFromCode rejects modify unifiedDiff lacking @@ hunk header',
  );

  const unifiedDryRun = await handlePatchRequest(
    {
      repo: 'owner/repo',
      branch: 'ambig-main',
      expectedHeadOid: OID_AMBIG,
      dryRun: true,
      payload: parsedUnified,
    },
    'ghp_test_token',
    () => [],
  );
  assert.equal(unifiedDryRun.status, 'VALIDATED', 'valid V2 unifiedDiff passes dry-run validation');
}

console.log(
  'PASS: self-healing ground-truth diagnostics, workflow PAT classification, ambiguous-match rejection, unifiedDiff, and manual-only repair prompt contracts verified',
);
