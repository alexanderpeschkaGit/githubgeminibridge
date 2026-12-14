import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  loadBatchFormulaModule,
  loadHarvesterModules,
  loadPatchQueueModules,
  loadSelfHealingModule,
} from './harvester-modules.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function loadModules() {
  const modules = await loadHarvesterModules(ROOT_DIR);
  const queue = await loadPatchQueueModules(ROOT_DIR);
  const formula = await loadBatchFormulaModule(ROOT_DIR);
  const selfHealing = await loadSelfHealingModule(ROOT_DIR);
  return {
    canonicalize: modules.canonicalize,
    computePatchSignature: modules.computePatchSignature,
    createStablePatchId: modules.createStablePatchId,
    startDomHarvester: modules.startDomHarvester,
    DEFAULT_HARVEST_DEBOUNCE_MS: modules.DEFAULT_HARVEST_DEBOUNCE_MS,
    MAX_STREAMING_DEFER_POLLS: modules.MAX_STREAMING_DEFER_POLLS,
    STREAMING_ATTRIBUTE_FILTER: modules.STREAMING_ATTRIBUTE_FILTER,
    attachRootContainerWatcher: modules.attachRootContainerWatcher,
    isElementActivelyStreaming: modules.isElementActivelyStreaming,
    isHudInternalMutation: modules.isHudInternalMutation,
    resolveHarvesterObserveTarget: modules.resolveHarvesterObserveTarget,
    isUnifiedDiffBlock: modules.isUnifiedDiffBlock,
    parseV2PatchPayloadFromCode: modules.parseV2PatchPayloadFromCode,
    convertLegacyBlocksToV2Payload: modules.convertLegacyBlocksToV2Payload,
    ...selfHealing,
    ...queue,
    ...formula,
  };
}

/* ---------------------------- minimal DOM shim ---------------------------- */

const NOT_PSEUDO = ':not(';

function splitTopLevel(selector) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of selector) {
    if (char === '[' || char === '(') depth++;
    if (char === ']' || char === ')') depth--;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function readBalanced(text, startIndex) {
  let depth = 0;
  for (let index = startIndex; index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')') {
      depth--;
      if (depth === 0) return { inner: text.slice(startIndex + 1, index), end: index };
    }
  }
  throw new Error(`unbalanced selector: ${text}`);
}

function readIdentifier(text, startIndex) {
  let index = startIndex;
  while (index < text.length && /[A-Za-z0-9_-]/.test(text[index])) index++;
  return { value: text.slice(startIndex, index), end: index };
}

function matchesAttribute(element, inner) {
  const match = inner.match(/^([A-Za-z0-9_-]+)(?:(\*=|=)"?([^"]*)"?)?$/);
  if (!match) throw new Error(`unsupported attribute selector: [${inner}]`);
  const [, name, operator, expected] = match;
  const actual = element.getAttribute(name);
  if (!operator) return actual !== null;
  if (actual === null) return false;
  return operator === '*=' ? actual.includes(expected) : actual === expected;
}

function matchesCompound(element, compound) {
  let index = 0;
  if (compound === '*') return true;
  while (index < compound.length) {
    const char = compound[index];
    if (char === '.') {
      const { value, end } = readIdentifier(compound, index + 1);
      const classes = String(element.className || '')
        .split(/\s+/)
        .filter(Boolean);
      if (!classes.includes(value)) return false;
      index = end;
    } else if (char === '[') {
      const close = compound.indexOf(']', index);
      if (!matchesAttribute(element, compound.slice(index + 1, close))) return false;
      index = close + 1;
    } else if (compound.startsWith(NOT_PSEUDO, index)) {
      const { inner, end } = readBalanced(compound, index + NOT_PSEUDO.length - 1);
      if (matchesCompound(element, inner)) return false;
      index = end + 1;
    } else if (/[A-Za-z]/.test(char)) {
      const { value, end } = readIdentifier(compound, index);
      if (element.tagName !== value.toUpperCase()) return false;
      index = end;
    } else {
      index++;
    }
  }
  return true;
}

function matchesSelector(element, selector) {
  return splitTopLevel(selector).some((compound) => matchesCompound(element, compound));
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.style = { cssText: '', position: '', top: '', right: '' };
    this.className = '';
    this.onclick = null;
    this._text = '';
    this.shadowRoot = null;
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  get previousElementSibling() {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    const index = this.children.indexOf(reference);
    child.parentElement = this;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (element) => {
      for (const child of element.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  attachShadow() {
    this.shadowRoot = new FakeElement('shadow-root', this.ownerDocument);
    return this.shadowRoot;
  }

  addEventListener() {}
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this);
    this.documentElement = new FakeElement('html', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.body.querySelector(selector);
  }

  addEventListener() {}
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.observedTargets = [];
    this.disconnectCount = 0;
  }

  observe(target, options) {
    this.observedTargets.push({ target, options });
  }

  disconnect() {
    this.disconnectCount += 1;
  }
}

function mountHarvester(startDomHarvester, options = { debounceMs: 0 }, setupDoc) {
  const document = new FakeDocument();
  if (typeof setupDoc === 'function') setupDoc(document);
  globalThis.document = document;
  const observers = [];
  globalThis.MutationObserver = class TrackedMutationObserver extends FakeMutationObserver {
    constructor(callback) {
      super(callback);
      observers.push(this);
    }
  };
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  const harvested = [];
  const inlineApplied = [];
  const observer = startDomHarvester(
    (patch) => harvested.push(patch),
    (patch) => inlineApplied.push(patch),
    undefined,
    options,
  );
  return { document, harvested, inlineApplied, observer, observers };
}

function addCodeBlock(document, codeText, options = {}) {
  const codeBlock = document.createElement('code-block');
  const header = document.createElement('div');
  header.className = options.headerClass || 'code-header';
  if (options.clonedButton) {
    const cloned = document.createElement('button');
    cloned.className = 'ggb-inline-btn';
    cloned.textContent = '⚡ Push Patch (/api/patch)';
    header.appendChild(cloned);
  }
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = codeText;
  pre.appendChild(code);
  codeBlock.appendChild(header);
  codeBlock.appendChild(pre);
  document.body.appendChild(codeBlock);
  return { codeBlock, header, pre };
}

function payloadJson({
  commitMessage = 'feat(types): add SocialLink.label',
  pathName = 'src/types.ts',
  search = 'a',
  replace = 'b',
} = {}) {
  return JSON.stringify({
    commitMessage,
    patches: [
      {
        path: pathName,
        action: 'modify',
        blocks: [{ search, replace }],
      },
    ],
  });
}

/* --------------------------------- tests --------------------------------- */

const {
  canonicalize,
  computePatchSignature,
  createStablePatchId,
  startDomHarvester,
  DEFAULT_HARVEST_DEBOUNCE_MS,
  MAX_STREAMING_DEFER_POLLS,
  STREAMING_ATTRIBUTE_FILTER,
  attachRootContainerWatcher,
  isElementActivelyStreaming,
  isHudInternalMutation,
  resolveHarvesterObserveTarget,
  enqueueHarvestedPatch,
  isDuplicatePatch,
  removeHarvestedPatch,
  fifoQueue,
  runPatchQueue,
  coalescePatchesIntoBatch,
  formatBatchCommitMessage,
  buildBatchFormulaPrompt,
  buildNextBatchPrompt,
  MAX_QUEUED_PATCHES,
  partitionQueueForHolisticCheck,
  isUnifiedDiffBlock,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
  buildSelfHealingPrompt,
} = await loadModules();

{
  const payload = {
    commitMessage: 'feat(types): add SocialLink.label',
    patches: [
      {
        path: 'src/types.ts',
        action: 'modify',
        blocks: [{ search: 'a', replace: 'b' }],
      },
    ],
  };
  const reordered = {
    patches: [
      {
        blocks: [{ replace: 'b', search: 'a' }],
        action: 'modify',
        path: 'src/types.ts',
      },
    ],
    commitMessage: 'feat(types): add SocialLink.label',
  };

  assert.deepEqual(canonicalize(reordered), canonicalize(payload), 'canonicalize ignores JSON key order');
  assert.equal(
    computePatchSignature('v2_json', reordered),
    computePatchSignature('v2_json', payload),
    'signature is key-order independent',
  );

  const baseId = createStablePatchId('v2_json', payload);
  assert.match(baseId, /^patch-[0-9a-z]+$/, 'stable id has the patch-<hash> shape');
  assert.equal(createStablePatchId('v2_json', reordered), baseId, 'identical payloads share one id');
  assert.equal(
    createStablePatchId('v2_json', payload),
    createStablePatchId('v2_json', payload),
    'ids are deterministic',
  );

  const variants = {
    commitMessage: { ...payload, commitMessage: 'feat(types): other message' },
    path: {
      ...payload,
      patches: [{ ...payload.patches[0], path: 'src/other.ts' }],
    },
    search: {
      ...payload,
      patches: [{ ...payload.patches[0], blocks: [{ search: 'a2', replace: 'b' }] }],
    },
    replace: {
      ...payload,
      patches: [{ ...payload.patches[0], blocks: [{ search: 'a', replace: 'b2' }] }],
    },
    patchOrder: {
      ...payload,
      patches: [
        payload.patches[0],
        {
          path: 'src/second.ts',
          action: 'create',
          fullContent: 'export const x = 1;',
        },
      ],
    },
  };

  const seen = new Set([baseId]);
  for (const [label, variant] of Object.entries(variants)) {
    const variantId = createStablePatchId('v2_json', variant);
    assert.notEqual(variantId, baseId, `${label} changes the id`);
    assert.ok(!seen.has(variantId), `${label} is a distinct identity`);
    seen.add(variantId);
  }
  assert.notEqual(createStablePatchId('v1_search_replace', payload), baseId, 'mode participates in the identity');
}

{
  const identical = payloadJson();
  const { document, harvested, inlineApplied, observer } = mountHarvester(startDomHarvester);

  addCodeBlock(document, identical);
  observer.callback();
  assert.equal(harvested.length, 1, 'initial scan harvests exactly one patch');
  assert.equal(
    document.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    1,
    'exactly one inline apply button is attached',
  );
  assert.equal(
    document.querySelectorAll('.ggb-inline-check-btn').length,
    1,
    'exactly one inline check button is attached',
  );
  assert.equal(harvested[0].id, createStablePatchId('v2_json', JSON.parse(identical)), 'queue id is content-derived');

  observer.callback();
  assert.equal(harvested.length, 1, 'a repeated scan does not re-harvest the same block');
  assert.equal(
    document.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    1,
    'a repeated scan adds no second apply button',
  );
  assert.equal(
    document.querySelectorAll('.ggb-inline-check-btn').length,
    1,
    'a repeated scan adds no second check button',
  );

  const inlineButton = document.querySelector('.ggb-inline-btn:not(.ggb-inline-check-btn)');
  inlineButton.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(inlineApplied.length, 1, 'the inline button applies the harvested patch once');
  assert.equal(inlineApplied[0].id, harvested[0].id, 'inline apply uses the same stable patch');

  addCodeBlock(document, identical, { clonedButton: true });
  observer.callback();
  assert.equal(harvested.length, 1, 'a re-rendered block with an inline button is not queued again');
  assert.equal(
    document.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    2,
    'the re-rendered block keeps only its cloned apply button',
  );
  assert.equal(
    document.querySelectorAll('.ggb-inline-check-btn').length,
    2,
    'the re-rendered block is retrofitted with one check button',
  );

  addCodeBlock(
    document,
    payloadJson({
      commitMessage: 'fix(types): different payload',
      pathName: 'src/other.ts',
    }),
  );
  observer.callback();
  assert.equal(harvested.length, 2, 'a genuinely different payload is still harvested');
  assert.notEqual(harvested[1].id, harvested[0].id, 'the second patch has its own identity');
  assert.equal(
    document.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    3,
    'the third block receives its own apply button',
  );
  assert.equal(
    document.querySelectorAll('.ggb-inline-check-btn').length,
    3,
    'the third block receives its own check button',
  );
}

{
  const patchText = [
    '<<<<<<< SEARCH',
    'if (data.theme) {',
    '  baseThemeSettings = data.theme;',
    '}',
    '=======',
    'if (data.theme) {',
    '  baseThemeSettings = data.theme;',
    '}',
    '>>>>>>> REPLACE',
  ].join('\n');

  const first = mountHarvester(startDomHarvester);
  const { codeBlock } = addCodeBlock(first.document, patchText);
  first.observer.callback();
  assert.equal(first.harvested.length, 1, 'a path-less block is harvested');
  assert.equal(first.harvested[0].payload.patches[0].path, '', 'the path is still missing at harvest');

  // Gemini streams the filename heading only after the fenced block exists.
  const heading = first.document.createElement('p');
  heading.textContent = 'file :`src/store/portfolioFetchActions.ts`';
  first.document.body.insertBefore(heading, codeBlock);

  first.observer.callback();
  assert.equal(
    first.harvested[0].payload.patches[0].path,
    'src/store/portfolioFetchActions.ts',
    'a heading rendered after the harvest fills the queued patch',
  );

  const second = mountHarvester(startDomHarvester);
  const secondBlock = addCodeBlock(second.document, patchText);
  second.observer.callback();
  assert.equal(second.harvested[0].payload.patches[0].path, '', 'second harvest starts path-less');

  const lateHeading = second.document.createElement('p');
  lateHeading.textContent = 'file :`src/store/portfolioFetchActions.ts`';
  second.document.body.insertBefore(lateHeading, secondBlock.codeBlock);
  // No extra scan: the click itself must re-read the DOM.
  const button = secondBlock.codeBlock.querySelector('.ggb-inline-btn:not(.ggb-inline-check-btn)');
  button.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(
    second.inlineApplied[0].payload.patches[0].path,
    'src/store/portfolioFetchActions.ts',
    'the inline apply refreshes a missing path from the live DOM',
  );
}

{
  const legacy = [
    '// filepath: src/legacy.ts',
    '<<<<<<< SEARCH',
    'export const value = 1;',
    '=======',
    'export const value = 2;',
    '>>>>>>> REPLACE',
  ].join('\n');
  const first = mountHarvester(startDomHarvester);
  addCodeBlock(first.document, legacy);
  first.observer.callback();
  assert.equal(first.harvested.length, 1, 'legacy SEARCH/REPLACE blocks are harvested once');
  assert.equal(first.harvested[0].mode, 'v1_search_replace', 'legacy blocks keep their V1 mode');
  assert.match(first.harvested[0].id, /^patch-[0-9a-z]+$/, 'legacy ids are content-derived too');
  first.observer.callback();
  assert.equal(first.harvested.length, 1, 'a second scan of a legacy block stays at one harvest');

  const second = mountHarvester(startDomHarvester);
  addCodeBlock(second.document, legacy);
  second.observer.callback();
  assert.equal(second.harvested[0].id, first.harvested[0].id, 'legacy ids are stable across re-harvests');
}

{
  const makePatch = (id, payload) => ({
    id,
    mode: 'v2_json',
    commitMessage: payload.commitMessage,
    payload,
    timestamp: '',
  });

  const first = makePatch('patch-a', JSON.parse(payloadJson()));
  const duplicateById = { ...first };
  const duplicateByContent = makePatch('patch-other-id', JSON.parse(payloadJson()));
  const other = makePatch('patch-b', JSON.parse(payloadJson({ commitMessage: 'fix: other patch' })));

  let queue = [];
  queue = enqueueHarvestedPatch(queue, first);
  assert.equal(queue.length, 1, 'the first patch is queued');
  assert.equal(enqueueHarvestedPatch(queue, duplicateById), queue, 'a repeated id is ignored');
  assert.equal(
    enqueueHarvestedPatch(queue, duplicateByContent),
    queue,
    'an identical payload with a different id is ignored',
  );
  assert.ok(isDuplicatePatch(queue, duplicateByContent), 'content duplicates are detected');

  queue = enqueueHarvestedPatch(queue, other);
  assert.equal(queue.length, 2, 'a distinct payload is queued');
  assert.deepEqual(
    fifoQueue(queue).map((entry) => entry.id),
    ['patch-a', 'patch-b'],
    'FIFO applies the oldest harvest first',
  );
  assert.deepEqual(
    removeHarvestedPatch(queue, 'patch-a').map((entry) => entry.id),
    ['patch-b'],
    'committed patches leave the queue',
  );

  let capped = [];
  for (let index = 0; index < MAX_QUEUED_PATCHES + 5; index++) {
    capped = enqueueHarvestedPatch(
      capped,
      makePatch('cap-' + index, JSON.parse(payloadJson({ commitMessage: 'cap ' + index }))),
    );
  }
  assert.equal(capped.length, MAX_QUEUED_PATCHES, 'the queue keeps its size cap');
  assert.equal(capped[0].id, 'cap-' + (MAX_QUEUED_PATCHES + 4), 'the newest patch stays on top');

  const attempts = [];
  const progress = [];
  const run = await runPatchQueue(
    queue,
    async (patch) => {
      attempts.push(patch.id);
      return patch.id !== 'patch-b';
    },
    (_patch, index, total) => progress.push(`${index + 1}/${total}`),
  );

  assert.deepEqual(attempts, ['patch-a', 'patch-b'], 'the queue runs in FIFO order');
  assert.deepEqual(progress, ['1/2', '2/2'], 'progress reports index and total');
  assert.equal(run.applied, 1, 'fail-fast counts only applied patches');
  assert.equal(run.total, 2, 'total reflects the queue length at start');
}

{
  const makeBatchPatch = (id, pathName, commitMessage, preflight) => ({
    id,
    mode: 'v2_json',
    commitMessage,
    payload: {
      commitMessage,
      patches: [
        {
          path: pathName,
          action: 'modify',
          blocks: [{ search: 'a', replace: 'b' }],
        },
      ],
      ...(preflight ? { preflight } : {}),
    },
    timestamp: '',
  });

  const first = makeBatchPatch('batch-a', 'src/a.ts', 'feat: a', {
    forbidPatterns: ['console\\.log', ': any'],
    requireExports: { 'src/a.ts': ['useAuth'] },
  });
  const second = makeBatchPatch('batch-b', 'src/b.ts', 'feat: b', {
    forbidPatterns: [': any', 'debugger'],
    requireExports: { 'src/a.ts': ['useAuth', 'init'], 'src/b.ts': ['helper'] },
  });

  let batchQueue = [];
  batchQueue = enqueueHarvestedPatch(batchQueue, first);
  batchQueue = enqueueHarvestedPatch(batchQueue, second);

  const batch = coalescePatchesIntoBatch(batchQueue);
  assert.ok(batch, 'a two-entry queue coalesces into one atomic batch');
  assert.deepEqual(
    batch.payload.patches.map((operation) => operation.path),
    ['src/a.ts', 'src/b.ts'],
    'the coalesced batch keeps FIFO order',
  );
  assert.equal(batch.payload.patches.length, 2, 'the batch carries one operation per queued patch');
  assert.deepEqual(
    batch.payload.preflight.forbidPatterns,
    ['console\\.log', ': any', 'debugger'],
    'forbidPatterns merge without duplicates',
  );
  assert.deepEqual(
    batch.payload.preflight.requireExports,
    { 'src/a.ts': ['useAuth', 'init'], 'src/b.ts': ['helper'] },
    'requireExports merge per file',
  );
  assert.equal(batch.commitMessage, 'batch: feat: a | feat: b', 'the consolidated commit message keeps FIFO messages');
  assert.equal(batch.id, createStablePatchId('v2_json', batch.payload), 'the batch id stays content-derived');

  assert.equal(coalescePatchesIntoBatch([first]), null, 'a single patch is not coalesced');
  const unresolved = makeBatchPatch('batch-c', '', 'feat: c');
  assert.equal(coalescePatchesIntoBatch([unresolved, second]), null, 'an unresolved path disables atomic coalescing');

  const formula = buildBatchFormulaPrompt(
    {
      repo: 'owner/repo',
      branch: 'main',
      targetBranch: 'preview',
      includePaths: ['src/', 'packages/edge-worker/'],
    },
    { headOid: '1234567890abcdef1234567890abcdef12345678' },
  );
  assert.match(formula, /owner\/repo@preview/, 'the formula names the active repo and target branch');
  assert.ok(formula.includes('base headOid: 1234567'), 'the formula grounds the model in the snapshot head');
  assert.ok(formula.includes('src/, packages/edge-worker/'), 'the formula carries the active path scope');
  assert.ok(formula.includes('SINGLE atomic V2 GeminiPatchPayload'), 'the formula demands one atomic payload');
  assert.ok(formula.includes('exactly ONE ```json block'), 'the formula caps output to one JSON block');
  assert.ok(formula.includes('at most ONCE'), 'the formula forbids duplicate file entries');
  assert.ok(formula.includes('NEVER use placeholders'), 'the formula repeats the placeholder ban');
  assert.equal(
    formula.includes('without reordering union types'),
    true,
    'the formula protects unchanged function and union type signatures',
  );

  // Batch commit message deduplication of repeated leading "batch: " prefixes
  if (typeof formatBatchCommitMessage === 'function') {
    assert.equal(
      formatBatchCommitMessage(['batch: feat: a', 'batch: batch: feat: b', 'BATCH: feat: a'], 2),
      'batch: feat: a | feat: b',
      'formatBatchCommitMessage strips repeated batch: prefixes and deduplicates FIFO messages',
    );
  }
  const prefixedA = makeBatchPatch('pref-a', 'src/a.ts', 'batch: feat: a');
  const prefixedB = makeBatchPatch('pref-b', 'src/b.ts', 'batch: batch: feat: b');
  const coalescedPrefixed = coalescePatchesIntoBatch([prefixedB, prefixedA]);
  assert.equal(
    coalescedPrefixed.commitMessage,
    'batch: feat: a | feat: b',
    'coalescePatchesIntoBatch never produces "batch: batch: ..."',
  );
  const partitionedPrefixed = partitionQueueForHolisticCheck([prefixedB, prefixedA]);
  assert.equal(
    partitionedPrefixed.validBatch.commitMessage,
    'batch: feat: a | feat: b',
    'partitionQueueForHolisticCheck never produces "batch: batch: ..."',
  );

  // Live targetHeadOid preference in buildBatchFormulaPrompt & buildNextBatchPrompt
  const targetFormula = buildBatchFormulaPrompt(
    {
      owner: 'owner',
      repo: 'repo',
      branch: 'main',
      targetBranch: '8_12',
      includePaths: ['src/'],
    },
    {
      headOid: '1111111890abcdef1234567890abcdef12345678',
      targetHeadOid: '9999999890abcdef1234567890abcdef12345678',
      targetHeadBranch: '8_12',
    },
  );
  assert.ok(
    targetFormula.includes('owner/repo@8_12 (base headOid: 9999999)'),
    'buildBatchFormulaPrompt prefers live state.targetHeadOid when targetHeadBranch matches targetBranch',
  );

  assert.equal(
    buildNextBatchPrompt(
      { owner: 'owner', repo: 'repo', branch: 'main', targetBranch: '8_12' },
      {
        headOid: '1111111890abcdef1234567890abcdef12345678',
        targetHeadOid: '9999999890abcdef1234567890abcdef12345678',
        targetHeadBranch: '8_12',
      },
    ),
    'Next batch — targeting owner/repo@8_12 (base headOid: 9999999)',
    'buildNextBatchPrompt uses live targetHeadOid on matching targetBranch',
  );
  assert.equal(
    buildNextBatchPrompt(
      { repo: 'owner/repo', branch: 'main', targetBranch: '' },
      {
        headOid: '1111111890abcdef1234567890abcdef12345678',
        targetHeadOid: '9999999890abcdef1234567890abcdef12345678',
        targetHeadBranch: '8_12',
      },
    ),
    'Next batch — targeting owner/repo@main (base headOid: 1111111)',
    'buildNextBatchPrompt falls back cleanly to source headOid when targeting base branch',
  );

  // 1. Holistic queue partition with mixed valid and invalid snippets
  const p1 = makeBatchPatch('q-1', 'src/a.ts', 'feat: a');
  const p2 = {
    id: 'q-2',
    mode: 'v2_json',
    commitMessage: 'broken path snippet',
    payload: {
      commitMessage: 'broken',
      patches: [
        {
          path: '',
          action: 'modify',
          blocks: [{ search: 'old', replace: 'new' }],
        },
      ],
    },
    timestamp: new Date().toISOString(),
  };
  const p3 = makeBatchPatch('q-3', 'src/a.ts', 'feat: a part 2');
  const p4 = makeBatchPatch('q-4', 'src/b.ts', 'feat: b');

  const partition = partitionQueueForHolisticCheck([p4, p3, p2, p1]);
  assert.equal(partition.totalSnippets, 4, 'inspects all 4 snippets');
  assert.equal(partition.localErrors.length, 1, 'aggregates missing path error');
  assert.match(partition.localErrors[0].file, /snippet #2/, 'identifies snippet #2 as having missing path');
  assert.equal(partition.localErrors[0].stage, 'SEARCH_REPLACE');
  assert.ok(partition.validBatch, 'extracts valid batch even when other snippets have local errors');
  assert.deepEqual(partition.targetFiles, ['src/a.ts', 'src/b.ts'], 'lists all unique valid target files');
  assert.equal(partition.validBatch.payload.patches.length, 2, 'merges snippets targeting the same file');
  assert.equal(partition.validBatch.payload.patches[0].blocks.length, 2, 'concatenates modify blocks on same file');

  // 2. parseV2PatchPayloadFromCode with markdown wrappers
  const wrappedMd =
    '```md\nHere is your fix:\n```json\n{\n  "commitMessage": "test fix",\n  "patches": [\n    {\n      "path": "src/index.ts",\n      "action": "modify",\n      "blocks": [{ "search": "old", "replace": "new" }]\n    }\n  ]\n}\n```\nHope this helps!\n```';
  const parsedMd = parseV2PatchPayloadFromCode(wrappedMd);
  assert.ok(parsedMd, 'extracts inner JSON payload from markdown block');
  assert.equal(parsedMd.commitMessage, 'test fix');
  assert.equal(parsedMd.patches[0].path, 'src/index.ts');

  // 3. convertLegacyBlocksToV2Payload with multi-file diff sections
  const blockA = [
    '<' + '<<<<<< SEARCH',
    'export const A = 1;',
    '='.repeat(7),
    'export const A = 2;',
    '>'.repeat(7) + ' REPLACE',
  ].join('\n');
  const blockB = [
    '<' + '<<<<<< SEARCH',
    'export const B = 1;',
    '='.repeat(7),
    'export const B = 2;',
    '>'.repeat(7) + ' REPLACE',
  ].join('\n');
  const multiFileDiff = `// filepath: src/header.ts\n${blockA}\n\n### src/footer.ts\n${blockB}`;
  const legacyParsed = convertLegacyBlocksToV2Payload(multiFileDiff);
  assert.ok(legacyParsed, 'parses multi-file diff block');
  assert.equal(legacyParsed.payload.patches.length, 2, 'produces 2 FilePatchOperations');
  assert.equal(legacyParsed.payload.patches[0].path, 'src/header.ts');
  assert.equal(legacyParsed.payload.patches[1].path, 'src/footer.ts');

  // 4. buildSelfHealingPrompt with targetFiles & importable instructions
  const prompt = buildSelfHealingPrompt(
    partition.localErrors,
    'owner/repo',
    'main',
    '1234567890abcdef1234567890abcdef12345678',
    1,
    { targetFiles: ['src/a.ts', 'src/b.ts'], targetBranch: 'preview' },
  );
  assert.ok(prompt.includes('Target Files in Scope: src/a.ts, src/b.ts'), 'includes target files');
  assert.ok(prompt.includes('branch "preview"'), 'includes target branch');
  assert.ok(
    prompt.includes('Anchor Context: Provide 2–4 lines of verbatim surrounding context'),
    'includes anchor context rule',
  );
  assert.ok(prompt.includes('directly importable Markdown/JSON patch block'), 'demands importable code block');

  // 5. Same-file create followed by modify is preserved in sequence in partitionQueueForHolisticCheck
  const createPatch = {
    id: 'q-create',
    mode: 'v2_json',
    commitMessage: 'feat: create c.ts',
    payload: {
      commitMessage: 'feat: create c.ts',
      patches: [
        {
          path: './src/c.ts',
          action: 'create',
          fullContent: 'export const c = 1;\n',
        },
      ],
      preflight: { requireExports: { './src/c.ts': ['c'] } },
    },
    timestamp: '',
  };
  const modifyCreatedPatch = makeBatchPatch('q-mod-c', 'src/c.ts', 'feat: update c.ts');
  const createThenModPartition = partitionQueueForHolisticCheck([modifyCreatedPatch, createPatch]);
  assert.equal(
    createThenModPartition.validBatch.payload.patches.length,
    2,
    'create followed by modify on the same file stays a 2-step sequence',
  );
  assert.equal(createThenModPartition.validBatch.payload.patches[0].action, 'create');
  assert.equal(createThenModPartition.validBatch.payload.patches[1].action, 'modify');
  assert.deepEqual(
    createThenModPartition.validBatch.payload.preflight.requireExports,
    { 'src/c.ts': ['c'] },
    'requireExports keys are canonicalized via normalizeRepoPath',
  );

  // 6. parseV2PatchPayloadFromCode preserves JSON strings containing inner backtick fences and surrounding prose braces
  const fenceInsideString =
    '```md\nFix for `function demo() {}`:\n```json\n' +
    JSON.stringify({
      commitMessage: 'docs: example fence',
      patches: [
        {
          path: 'src/prompt.ts',
          action: 'modify',
          blocks: [{ search: 'old', replace: 'Example:\n```json\n{ "a": 1 }\n```' }],
        },
      ],
    }) +
    '\n```\nNotes: `{ done: true }`\n```';
  const parsedWithInnerFence = parseV2PatchPayloadFromCode(fenceInsideString);
  assert.ok(
    parsedWithInnerFence,
    'parses JSON payload even when replace string contains backtick fences and prose has braces',
  );
  assert.equal(parsedWithInnerFence.patches[0].path, 'src/prompt.ts');

  // 7. Streaming guardrails: incomplete diff or incomplete V2 JSON with a path hint must return null
  const incompleteDiff = '// filepath: src/streaming.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;';
  assert.equal(
    convertLegacyBlocksToV2Payload(incompleteDiff, 'src/streaming.ts'),
    null,
    'incomplete streaming SEARCH/REPLACE block must not fall through to full-file create',
  );
  const incompleteJson = '{\n  "commitMessage": "feat: streaming",\n  "patches": [\n    { "path": "src/a.ts"';
  assert.equal(
    convertLegacyBlocksToV2Payload(incompleteJson, 'src/a.ts'),
    null,
    'incomplete streaming V2 JSON must not fall through to full-file create',
  );

  // 8. Bare path comments between multi-file diff sections are resolved
  const bareMultiFileDiff = `// src/first.ts\n${blockA}\n\n// src/second.ts\n${blockB}`;
  const bareMultiParsed = convertLegacyBlocksToV2Payload(bareMultiFileDiff);
  assert.ok(bareMultiParsed, 'parses multi-file diff with bare path comments');
  assert.deepEqual(
    bareMultiParsed.payload.patches.map((p) => p.path),
    ['src/first.ts', 'src/second.ts'],
    'resolves bare path comment for second diff section',
  );

  // 9. Multiple sibling <pre> blocks in a shared parent container (no <code-block> wrapper) are all harvested
  const siblingEnv = mountHarvester(startDomHarvester);
  const sharedContainer = siblingEnv.document.createElement('div');
  siblingEnv.document.body.appendChild(sharedContainer);
  for (const file of ['src/one.ts', 'src/two.ts']) {
    const pre = siblingEnv.document.createElement('pre');
    const code = siblingEnv.document.createElement('code');
    code.textContent = payloadJson({
      commitMessage: `feat: ${file}`,
      pathName: file,
    });
    pre.appendChild(code);
    sharedContainer.appendChild(pre);
  }
  siblingEnv.observer.callback();
  assert.equal(siblingEnv.harvested.length, 2, 'both sibling <pre> blocks in a shared container are harvested');

  // 10. Plain non-diff code block with a path hint in chat is NOT harvested as an action: 'create' overwrite
  const plainEnv = mountHarvester(startDomHarvester);
  const plainPre = plainEnv.document.createElement('pre');
  const plainCode = plainEnv.document.createElement('code');
  plainCode.textContent = '// filepath: src/plain.ts\nexport function example() { return 42; }\n';
  plainPre.appendChild(plainCode);
  plainEnv.document.body.appendChild(plainPre);
  plainEnv.observer.callback();
  assert.equal(plainEnv.harvested.length, 0, 'plain code blocks in chat must never be harvested as file creates');

  // 11. Repair patches with action: "create" (both canonical "fullContent" and fallback "content") render inline buttons in AI Studio ms-code-block
  const createEnv = mountHarvester(startDomHarvester);
  const addMsCodeBlock = (codeText) => {
    const msBlock = createEnv.document.createElement('ms-code-block');
    const header = createEnv.document.createElement('div');
    header.className = 'code-header';
    const pre = createEnv.document.createElement('pre');
    const code = createEnv.document.createElement('code');
    code.textContent = codeText;
    pre.appendChild(code);
    msBlock.appendChild(header);
    msBlock.appendChild(pre);
    createEnv.document.body.appendChild(msBlock);
    return msBlock;
  };

  addMsCodeBlock(
    JSON.stringify({
      commitMessage: 'feat: canonical create',
      patches: [
        {
          path: 'packages/userscript-hud/src/ui/hudPanelDrag.ts',
          action: 'create',
          fullContent: 'export const x = 1;\n',
        },
      ],
    }),
  );
  addMsCodeBlock(
    JSON.stringify({
      commitMessage: 'feat: repair create with content alias',
      patches: [
        {
          path: 'packages/userscript-hud/src/ui/hudPanelDrag.ts',
          action: 'create',
          content: 'export const y = 2;\n',
        },
      ],
    }),
  );
  addMsCodeBlock(
    JSON.stringify({
      commitMessage: 'feat: invalid create without content',
      patches: [
        {
          path: 'packages/userscript-hud/src/ui/hudPanelDrag.ts',
          action: 'create',
        },
      ],
    }),
  );
  createEnv.observer.callback();
  assert.equal(
    createEnv.harvested.length,
    2,
    'harvests canonical fullContent and content-aliased create patches, skips empty create',
  );
  assert.equal(
    createEnv.harvested[1].payload.patches[0].fullContent,
    'export const y = 2;\n',
    'normalizes create "content" into "fullContent"',
  );
  assert.equal(
    'content' in createEnv.harvested[1].payload.patches[0],
    false,
    'removes raw "content" key after normalization',
  );
  assert.equal(
    createEnv.document.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    2,
    'renders inline apply buttons for both valid create repair patches',
  );
  assert.equal(
    createEnv.document.querySelectorAll('.ggb-inline-check-btn').length,
    2,
    'renders inline check buttons for both valid create repair patches',
  );

  // 12. User-authored turns (Gemini user-query + AI Studio ms-chat-turn[data-turn-role="User"] / .user-prompt-container) are NEVER harvested
  const userTurnEnv = mountHarvester(startDomHarvester);
  const appendBlockInto = (parent, tagName, codeText) => {
    const block = userTurnEnv.document.createElement(tagName);
    const header = userTurnEnv.document.createElement('div');
    header.className = 'code-header';
    const pre = userTurnEnv.document.createElement('pre');
    const code = userTurnEnv.document.createElement('code');
    code.textContent = codeText;
    pre.appendChild(code);
    block.appendChild(header);
    block.appendChild(pre);
    parent.appendChild(block);
    return { block, header, pre, code };
  };

  const geminiUserQuery = userTurnEnv.document.createElement('user-query');
  userTurnEnv.document.body.appendChild(geminiUserQuery);
  appendBlockInto(
    geminiUserQuery,
    'code-block',
    payloadJson({
      commitMessage: 'user: gemini',
      pathName: 'src/userGemini.ts',
    }),
  );

  const aiStudioUserTurn = userTurnEnv.document.createElement('ms-chat-turn');
  aiStudioUserTurn.setAttribute('data-turn-role', 'User');
  userTurnEnv.document.body.appendChild(aiStudioUserTurn);
  appendBlockInto(
    aiStudioUserTurn,
    'ms-code-block',
    payloadJson({
      commitMessage: 'user: aistudio turn',
      pathName: 'src/userAiStudio.ts',
    }),
  );

  const aiStudioPromptBox = userTurnEnv.document.createElement('div');
  aiStudioPromptBox.className = 'user-prompt-container';
  userTurnEnv.document.body.appendChild(aiStudioPromptBox);
  appendBlockInto(
    aiStudioPromptBox,
    'ms-code-block',
    payloadJson({
      commitMessage: 'user: prompt container',
      pathName: 'src/userPromptBox.ts',
    }),
  );

  userTurnEnv.observer.callback();
  assert.equal(
    userTurnEnv.harvested.length,
    0,
    'code blocks inside Gemini/AI Studio user turns must never be harvested',
  );
  assert.equal(
    userTurnEnv.document.querySelectorAll('.ggb-inline-btn').length,
    0,
    'user-authored code blocks receive zero inline buttons',
  );

  // 13. #solve repair prompt turn container is NEVER harvested, while a sibling assistant turn IS harvested
  const repairTurnEnv = mountHarvester(startDomHarvester);
  const repairTurn = repairTurnEnv.document.createElement('ms-chat-turn');
  const repairHeader = repairTurnEnv.document.createElement('p');
  repairHeader.textContent = '#solve Linter & Preflight Repair Prompt (Repair #1)';
  repairTurn.appendChild(repairHeader);
  const repairBlock = repairTurnEnv.document.createElement('ms-code-block');
  const repairBlockHeader = repairTurnEnv.document.createElement('div');
  repairBlockHeader.className = 'code-header';
  const repairPre = repairTurnEnv.document.createElement('pre');
  const repairCode = repairTurnEnv.document.createElement('code');
  repairCode.textContent = payloadJson({
    commitMessage: 'repair: embedded snippet',
    pathName: 'src/fromRepair.ts',
  });
  repairPre.appendChild(repairCode);
  repairBlock.appendChild(repairBlockHeader);
  repairBlock.appendChild(repairPre);
  repairTurn.appendChild(repairBlock);
  repairTurnEnv.document.body.appendChild(repairTurn);

  const assistantTurn = repairTurnEnv.document.createElement('ms-chat-turn');
  assistantTurn.setAttribute('data-turn-role', 'Model');
  const assistantBlock = repairTurnEnv.document.createElement('ms-code-block');
  const assistantHeader = repairTurnEnv.document.createElement('div');
  assistantHeader.className = 'code-header';
  const assistantPre = repairTurnEnv.document.createElement('pre');
  const assistantCode = repairTurnEnv.document.createElement('code');
  assistantCode.textContent = payloadJson({
    commitMessage: 'fix: real assistant patch',
    pathName: 'src/realAssistant.ts',
  });
  assistantPre.appendChild(assistantCode);
  assistantBlock.appendChild(assistantHeader);
  assistantBlock.appendChild(assistantPre);
  assistantTurn.appendChild(assistantBlock);
  repairTurnEnv.document.body.appendChild(assistantTurn);

  repairTurnEnv.observer.callback();
  assert.equal(
    repairTurnEnv.harvested.length,
    1,
    'harvests only the assistant turn and skips the #solve repair prompt turn',
  );
  assert.equal(repairTurnEnv.harvested[0].payload.patches[0].path, 'src/realAssistant.ts');
  assert.equal(repairTurn.querySelectorAll('.ggb-inline-btn').length, 0, 'repair turn receives zero inline buttons');
  assert.equal(
    assistantTurn.querySelectorAll('.ggb-inline-btn').length,
    2,
    'assistant turn receives both apply and check buttons',
  );

  // 13b. CI repair prompt turn container is NEVER harvested, while a sibling assistant turn mentioning the marker inside JSON IS harvested
  const ciRepairTurnEnv = mountHarvester(startDomHarvester);
  const ciRepairTurn = ciRepairTurnEnv.document.createElement('ms-chat-turn');
  const ciRepairHeader = ciRepairTurnEnv.document.createElement('p');
  ciRepairHeader.textContent = '#solve CI Workflow Failure Repair Prompt — acme/app@main';
  ciRepairTurn.appendChild(ciRepairHeader);
  const ciRepairBlock = ciRepairTurnEnv.document.createElement('ms-code-block');
  const ciRepairBlockHeader = ciRepairTurnEnv.document.createElement('div');
  ciRepairBlockHeader.className = 'code-header';
  const ciRepairPre = ciRepairTurnEnv.document.createElement('pre');
  const ciRepairCode = ciRepairTurnEnv.document.createElement('code');
  ciRepairCode.textContent = payloadJson({
    commitMessage: 'ci-repair: embedded snippet',
    pathName: 'src/fromCiRepair.ts',
  });
  ciRepairPre.appendChild(ciRepairCode);
  ciRepairBlock.appendChild(ciRepairBlockHeader);
  ciRepairBlock.appendChild(ciRepairPre);
  ciRepairTurn.appendChild(ciRepairBlock);
  ciRepairTurnEnv.document.body.appendChild(ciRepairTurn);

  const ciAssistantTurn = ciRepairTurnEnv.document.createElement('ms-chat-turn');
  ciAssistantTurn.setAttribute('data-turn-role', 'Model');
  const ciAssistantBlock = ciRepairTurnEnv.document.createElement('ms-code-block');
  const ciAssistantHeader = ciRepairTurnEnv.document.createElement('div');
  ciAssistantHeader.className = 'code-header';
  const ciAssistantPre = ciRepairTurnEnv.document.createElement('pre');
  const ciAssistantCode = ciRepairTurnEnv.document.createElement('code');
  ciAssistantCode.textContent = payloadJson({
    commitMessage: 'fix: handle #solve CI Workflow Failure Repair Prompt marker safely',
    pathName: 'src/realCiFix.ts',
  });
  ciAssistantPre.appendChild(ciAssistantCode);
  ciAssistantBlock.appendChild(ciAssistantHeader);
  ciAssistantBlock.appendChild(ciAssistantPre);
  ciAssistantTurn.appendChild(ciAssistantBlock);
  ciRepairTurnEnv.document.body.appendChild(ciAssistantTurn);

  ciRepairTurnEnv.observer.callback();
  assert.equal(
    ciRepairTurnEnv.harvested.length,
    1,
    'harvests only the assistant turn (even when its patch mentions the marker) and skips the CI repair prompt turn',
  );
  assert.equal(ciRepairTurnEnv.harvested[0].payload.patches[0].path, 'src/realCiFix.ts');
  assert.equal(
    ciRepairTurn.querySelectorAll('.ggb-inline-btn').length,
    0,
    'CI repair turn receives zero inline buttons',
  );
  assert.equal(
    ciAssistantTurn.querySelectorAll('.ggb-inline-btn').length,
    2,
    'assistant turn receives both apply and check buttons',
  );

  // 14. Canonical V2 example payload is rejected while a legitimate real edit to src/example.ts IS harvested
  const canonicalEnv = mountHarvester(startDomHarvester);
  addCodeBlock(
    canonicalEnv.document,
    JSON.stringify({
      commitMessage: 'feat: describe the change',
      patches: [
        {
          path: 'src/example.ts',
          action: 'modify',
          blocks: [
            {
              search: 'export const oldValue = 1;',
              replace: 'export const newValue = 2;',
            },
          ],
        },
        {
          path: 'src/new-file.ts',
          action: 'create',
          fullContent: 'export const helper = () => true;\n',
        },
        { path: 'src/obsolete.ts', action: 'delete' },
      ],
    }),
  );
  addCodeBlock(
    canonicalEnv.document,
    JSON.stringify({
      commitMessage: 'fix: update real src/example.ts logic',
      patches: [
        {
          path: 'src/example.ts',
          action: 'modify',
          blocks: [
            {
              search: 'export function realHandler() { return 1; }',
              replace: 'export function realHandler() { return 2; }',
            },
          ],
        },
      ],
    }),
  );
  canonicalEnv.observer.callback();
  assert.equal(
    canonicalEnv.harvested.length,
    1,
    'rejects canonical V2 example payload while harvesting real edit to src/example.ts',
  );
  assert.equal(canonicalEnv.harvested[0].commitMessage, 'fix: update real src/example.ts logic');

  // 15. SPA header re-render recovery: stripping .code-header buttons on a processed ms-code-block re-attaches both buttons with zero duplicate queue entries
  const reattachEnv = mountHarvester(startDomHarvester);
  const spaBlock = reattachEnv.document.createElement('ms-code-block');
  const spaHeader = reattachEnv.document.createElement('div');
  spaHeader.className = 'code-header';
  const spaPre = reattachEnv.document.createElement('pre');
  const spaCode = reattachEnv.document.createElement('code');
  spaCode.textContent = payloadJson({
    commitMessage: 'feat: spa recovery',
    pathName: 'src/spaRecovery.ts',
  });
  spaPre.appendChild(spaCode);
  spaBlock.appendChild(spaHeader);
  spaBlock.appendChild(spaPre);
  reattachEnv.document.body.appendChild(spaBlock);

  reattachEnv.observer.callback();
  assert.equal(reattachEnv.harvested.length, 1, 'initial SPA block harvests once');
  assert.equal(spaBlock.getAttribute('data-ggh-processed'), 'true');
  assert.equal(spaBlock.querySelectorAll('.ggb-inline-btn').length, 2, 'initial SPA block has apply + check buttons');

  // Simulate Angular/Material header re-render stripping inline buttons while keeping processed wrapper
  spaHeader.children = [];
  assert.equal(spaBlock.querySelectorAll('.ggb-inline-btn').length, 0, 'simulated SPA re-render stripped buttons');

  reattachEnv.observer.rescan();
  assert.equal(
    spaBlock.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    1,
    'rescan re-attaches apply button after SPA header re-render',
  );
  assert.equal(
    spaBlock.querySelectorAll('.ggb-inline-check-btn').length,
    1,
    'rescan re-attaches check button after SPA header re-render',
  );
  assert.equal(reattachEnv.harvested.length, 1, 're-attaching stripped buttons must NOT duplicate queue entries');

  // 16. Virtualized DOM recycle: replacing code.textContent inside a processed ms-code-block re-attaches buttons and harvests the new patch once
  spaHeader.children = [];
  spaCode.textContent = payloadJson({
    commitMessage: 'feat: recycled virtualized patch',
    pathName: 'src/recycled.ts',
  });
  reattachEnv.observer.rescan();
  assert.equal(reattachEnv.harvested.length, 2, 'recycled processed ms-code-block harvests new patch once');
  assert.equal(reattachEnv.harvested[1].payload.patches[0].path, 'src/recycled.ts');
  assert.equal(
    spaBlock.querySelectorAll('.ggb-inline-btn:not(.ggb-inline-check-btn)').length,
    1,
    'recycled block has exactly one apply button',
  );
  assert.equal(
    spaBlock.querySelectorAll('.ggb-inline-check-btn').length,
    1,
    'recycled block has exactly one check button',
  );
  reattachEnv.observer.rescan();
  assert.equal(reattachEnv.harvested.length, 2, 'repeated rescan after virtualized recycle does not duplicate harvest');

  // 17. Unified-diff (@@ -a,b +c,d @@) HUD parsing, multi-file splitting, streaming guard, and DOM harvesting
  const singleFileUnified = [
    '--- a/src/utils/math.ts',
    '+++ b/src/utils/math.ts',
    '@@ -1,3 +1,3 @@',
    ' export function add(a: number, b: number) {',
    '-  return a - b;',
    '+  return a + b;',
    ' }',
  ].join('\n');
  assert.equal(isUnifiedDiffBlock(singleFileUnified), true, 'detects complete single-file unified diff');
  const singleUnifiedConverted = convertLegacyBlocksToV2Payload(singleFileUnified);
  assert.ok(singleUnifiedConverted, 'converts single-file unified diff to V2 payload');
  assert.equal(singleUnifiedConverted.payload.patches.length, 1);
  assert.equal(singleUnifiedConverted.payload.patches[0].path, 'src/utils/math.ts');
  assert.equal(singleUnifiedConverted.payload.patches[0].action, 'modify');
  assert.ok(singleUnifiedConverted.payload.patches[0].unifiedDiff?.includes('@@ -1,3 +1,3 @@'));
  assert.equal(singleUnifiedConverted.legacyPayload.files[0].path, 'src/utils/math.ts');
  assert.ok(singleUnifiedConverted.legacyPayload.files[0].diff?.includes('+  return a + b;'));

  const multiFileUnified = [
    '```diff',
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-export const A = 1;',
    '+export const A = 2;',
    ' export const KEEP_A = true;',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,2 +1,2 @@',
    '-export const B = 1;',
    '+export const B = 2;',
    ' export const KEEP_B = true;',
    '```',
  ].join('\n');
  const multiUnifiedConverted = convertLegacyBlocksToV2Payload(multiFileUnified);
  assert.ok(multiUnifiedConverted, 'converts fenced multi-file git unified diff');
  assert.equal(multiUnifiedConverted.payload.patches.length, 2, 'splits multi-file git diff into 2 operations');
  assert.deepEqual(
    multiUnifiedConverted.payload.patches.map((p) => p.path),
    ['src/a.ts', 'src/b.ts'],
  );
  assert.ok(multiUnifiedConverted.payload.patches[0].unifiedDiff?.includes('+export const A = 2;'));
  assert.ok(!multiUnifiedConverted.payload.patches[0].unifiedDiff?.includes('KEEP_B'));
  assert.ok(multiUnifiedConverted.payload.patches[1].unifiedDiff?.includes('+export const B = 2;'));

  // Streaming guard: partial/incomplete hunk must NOT harvest or fall through to full-file create
  const partialUnified = [
    '--- a/src/streaming.ts',
    '+++ b/src/streaming.ts',
    '@@ -1,4 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
  ].join('\n');
  assert.equal(isUnifiedDiffBlock(partialUnified), false, 'incomplete streaming unified diff is not ready');
  assert.equal(
    convertLegacyBlocksToV2Payload(partialUnified, 'src/streaming.ts'),
    null,
    'incomplete streaming unified diff returns null instead of falling through to create',
  );

  // DOM harvester harvests complete unified-diff code block once with inline buttons
  const unifiedDomEnv = mountHarvester(startDomHarvester);
  addCodeBlock(unifiedDomEnv.document, singleFileUnified);
  unifiedDomEnv.observer.callback();
  assert.equal(unifiedDomEnv.harvested.length, 1, 'DOM harvester harvests complete unified diff block once');
  assert.equal(unifiedDomEnv.harvested[0].payload.patches[0].path, 'src/utils/math.ts');
  assert.ok(unifiedDomEnv.harvested[0].payload.patches[0].unifiedDiff?.includes('+  return a + b;'));
  assert.equal(
    unifiedDomEnv.document.querySelectorAll('.ggb-inline-btn').length,
    2,
    'attaches apply and check buttons to harvested unified diff block',
  );

  // Preserves leading/trailing single-space blank context lines and trailing spaces on + lines
  const trailingSpaceUnified = [
    '```diff',
    '--- a/src/ws.ts',
    '+++ b/src/ws.ts',
    '@@ -1,3 +1,3 @@',
    ' ',
    '-const x = 1;',
    '+const x = 1;  ',
    ' ',
    '```',
  ].join('\n');
  const wsConverted = convertLegacyBlocksToV2Payload(trailingSpaceUnified);
  assert.ok(wsConverted, 'parses fenced unified diff with trailing blank context line');
  const wsDiffLines = wsConverted.payload.patches[0].unifiedDiff.split('\n');
  assert.equal(wsDiffLines[wsDiffLines.length - 1], ' ', 'preserves trailing single-space blank context line');
  assert.equal(wsDiffLines[wsDiffLines.length - 2], '+const x = 1;  ', 'preserves trailing spaces on added line');

  // Unfenced DOM <pre><code> unified diff ending with trailing ' ' context line & trailing spaces must harvest intact
  const unfencedTrailingSpace = [
    '',
    '--- a/src/ws-dom.ts',
    '+++ b/src/ws-dom.ts',
    '@@ -1,3 +1,3 @@',
    ' ',
    '-const x = 1;',
    '+const x = 1;  ',
    ' ',
    '',
  ].join('\n');
  const wsDomEnv = mountHarvester(startDomHarvester);
  addCodeBlock(wsDomEnv.document, unfencedTrailingSpace);
  wsDomEnv.observer.callback();
  assert.equal(
    wsDomEnv.harvested.length,
    1,
    'DOM harvester harvests unfenced unified diff ending in blank context line',
  );
  const wsDomLines = wsDomEnv.harvested[0].payload.patches[0].unifiedDiff.split('\n');
  assert.equal(
    wsDomLines[wsDomLines.length - 1],
    ' ',
    'DOM harvester preserves trailing single-space blank context line',
  );
  assert.equal(
    wsDomLines[wsDomLines.length - 2],
    '+const x = 1;  ',
    'DOM harvester preserves trailing spaces on added line',
  );

  // Space-stripped trailing blank context line ('') inside a hunk normalizes to ' ' instead of being trimmed
  const strippedBlankContext = [
    '--- a/src/ws-stripped.ts',
    '+++ b/src/ws-stripped.ts',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const x = 1;',
    '+const x = 2;',
    '',
    '',
  ].join('\n');
  const strippedConverted = convertLegacyBlocksToV2Payload(strippedBlankContext);
  assert.ok(strippedConverted, 'parses unified diff with space-stripped trailing blank context line');
  const strippedLines = strippedConverted.payload.patches[0].unifiedDiff.split('\n');
  assert.equal(
    strippedLines[strippedLines.length - 1],
    ' ',
    'normalizes space-stripped trailing blank context line to single space',
  );
}

// 18. Batch 6 — Debounced harvesting, transcript-root scoping, HUD-root exclusion, SPA re-attach & streaming guard
{
  assert.equal(DEFAULT_HARVEST_DEBOUNCE_MS, 300, 'default harvest debounce is 300ms');

  // 18a. Observer attaches to chat transcript/main container instead of document.documentElement, and falls back to document.body
  const fallbackEnv = mountHarvester(startDomHarvester);
  assert.equal(
    fallbackEnv.observer.observedTargets[0]?.target,
    fallbackEnv.document.body,
    'falls back to document.body (never documentElement) when no transcript container exists',
  );

  let chatWin;
  let mainEl;
  const scopedEnv = mountHarvester(startDomHarvester, { debounceMs: 50 }, (doc) => {
    mainEl = doc.createElement('main');
    chatWin = doc.createElement('chat-window');
    mainEl.appendChild(chatWin);
    doc.body.appendChild(mainEl);
  });
  assert.equal(
    scopedEnv.observer.observedTargets[0]?.target,
    chatWin,
    'observes narrow chat-window transcript container instead of documentElement',
  );

  // Widens cleanly to <main> when Canvas panel is a sibling of <chat-window>
  const canvasSibling = scopedEnv.document.createElement('immersive-editor');
  mainEl.appendChild(canvasSibling);
  assert.equal(
    resolveHarvesterObserveTarget(scopedEnv.document),
    mainEl,
    'selects main container when Canvas panel sits beside chat-window',
  );
  mainEl.children = mainEl.children.filter((c) => c !== canvasSibling);
  canvasSibling.parentElement = null;

  // 18b. HUD-internal mutations (#gemini-edge-hud-root) are ignored completely
  const hudRoot = scopedEnv.document.createElement('div');
  hudRoot.setAttribute('id', 'gemini-edge-hud-root');
  const hudChild = scopedEnv.document.createElement('div');
  hudRoot.appendChild(hudChild);
  scopedEnv.document.documentElement.appendChild(hudRoot);
  assert.equal(
    isHudInternalMutation([{ type: 'childList', target: hudChild, addedNodes: [], removedNodes: [] }]),
    true,
    'detects mutations inside #gemini-edge-hud-root',
  );
  assert.equal(
    isHudInternalMutation([
      { type: 'childList', target: scopedEnv.document.body, addedNodes: [hudRoot], removedNodes: [] },
    ]),
    true,
    'detects mounting of #gemini-edge-hud-root itself as HUD-internal',
  );
  assert.equal(
    isHudInternalMutation([{ type: 'childList', target: chatWin, addedNodes: [], removedNodes: [] }]),
    false,
    'non-HUD chat mutations are not filtered',
  );

  // Add a code block inside chatWin, fire 20 rapid mutations + HUD mutations -> coalesces into 1 debounced scan
  const burstBlock = scopedEnv.document.createElement('code-block');
  const burstPre = scopedEnv.document.createElement('pre');
  const burstCode = scopedEnv.document.createElement('code');
  burstCode.textContent = payloadJson({ commitMessage: 'feat: burst', pathName: 'src/burst.ts' });
  burstPre.appendChild(burstCode);
  burstBlock.appendChild(burstPre);
  chatWin.appendChild(burstBlock);

  scopedEnv.observer.callback([{ type: 'childList', target: hudChild, addedNodes: [], removedNodes: [] }]);
  assert.equal(scopedEnv.harvested.length, 0, 'HUD-internal mutation does not harvest immediately');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(scopedEnv.harvested.length, 0, 'HUD-internal mutation never schedules a scan');

  for (let i = 0; i < 20; i += 1) {
    scopedEnv.observer.callback([{ type: 'characterData', target: burstCode, addedNodes: [], removedNodes: [] }]);
  }
  assert.equal(
    scopedEnv.harvested.length,
    0,
    '20 rapid mutations wait for trailing debounce instead of synchronous/rAF flood',
  );
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(scopedEnv.harvested.length, 1, '20 rapid mutations coalesce into a single debounced harvest');

  // 18c. SPA navigation container replacement re-attaches observer to the new transcript root
  mainEl.children = mainEl.children.filter((c) => c !== chatWin);
  chatWin.parentElement = null;
  chatWin.isConnected = false;
  const newChatWin = scopedEnv.document.createElement('chat-window');
  mainEl.appendChild(newChatWin);
  const spaBlock2 = scopedEnv.document.createElement('code-block');
  const spaPre2 = scopedEnv.document.createElement('pre');
  const spaCode2 = scopedEnv.document.createElement('code');
  spaCode2.textContent = payloadJson({ commitMessage: 'feat: spa new root', pathName: 'src/spaNew.ts' });
  spaPre2.appendChild(spaCode2);
  spaBlock2.appendChild(spaPre2);
  newChatWin.appendChild(spaBlock2);

  scopedEnv.observer.rescan();
  assert.equal(
    scopedEnv.observer.observedTargets[scopedEnv.observer.observedTargets.length - 1]?.target,
    newChatWin,
    're-attaches observer to newly mounted transcript container after SPA replacement',
  );
  assert.equal(scopedEnv.harvested.length, 2, 'rescan() flushes synchronously and harvests from the new container');

  // 18d. Active streaming (aria-busy="true" / data-is-streaming="true") skips parsing until streaming settles
  let streamTurn;
  const streamEnv = mountHarvester(startDomHarvester, { debounceMs: 40 }, (doc) => {
    streamTurn = doc.createElement('model-response');
    streamTurn.setAttribute('aria-busy', 'true');
    doc.body.appendChild(streamTurn);
  });
  const streamBlock = streamEnv.document.createElement('code-block');
  const streamPre = streamEnv.document.createElement('pre');
  const streamCode = streamEnv.document.createElement('code');
  streamCode.textContent = payloadJson({ commitMessage: 'feat: streamed', pathName: 'src/streamed.ts' });
  streamPre.appendChild(streamCode);
  streamBlock.appendChild(streamPre);
  streamTurn.appendChild(streamBlock);

  assert.equal(isElementActivelyStreaming(streamPre), true, 'detects active streaming from ancestor aria-busy="true"');
  streamEnv.observer.rescan();
  assert.equal(streamEnv.harvested.length, 0, 'skips harvesting while ancestor response has aria-busy="true"');

  streamTurn.setAttribute('aria-busy', 'false');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(streamEnv.harvested.length, 1, 'harvests once on trailing retry after streaming completes');

  // 18e. disconnect() cancels pending timers cleanly
  const cancelEnv = mountHarvester(startDomHarvester, { debounceMs: 60 });
  addCodeBlock(cancelEnv.document, payloadJson({ commitMessage: 'feat: canceled', pathName: 'src/canceled.ts' }));
  cancelEnv.observer.callback([
    { type: 'childList', target: cancelEnv.document.body, addedNodes: [], removedNodes: [] },
  ]);
  cancelEnv.observer.disconnect();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(cancelEnv.harvested.length, 0, 'disconnect() cancels pending debounced scan timers');

  // 18f. obsOptions includes attributes: true + attributeFilter with streaming markers
  const mainObsOpts = scopedEnv.observer.observedTargets[0]?.options;
  assert.equal(mainObsOpts?.attributes, true, 'observer watches attribute mutations');
  assert.ok(Array.isArray(mainObsOpts?.attributeFilter), 'observer configures attributeFilter');
  assert.ok(mainObsOpts.attributeFilter.includes('aria-busy'), 'attributeFilter includes aria-busy');
  assert.ok(mainObsOpts.attributeFilter.includes('data-is-streaming'), 'attributeFilter includes data-is-streaming');
  assert.ok(STREAMING_ATTRIBUTE_FILTER.includes('aria-busy'));

  // 18g. Permanently streaming block stops rescheduling after MAX_STREAMING_DEFER_POLLS and still harvests on attribute mutation
  let stuckTurn;
  let stuckAttrPolls = 0;
  const stuckEnv = mountHarvester(startDomHarvester, { debounceMs: 5 }, (doc) => {
    stuckTurn = doc.createElement('model-response');
    stuckTurn.setAttribute('aria-busy', 'true');
    const origGetAttr = stuckTurn.getAttribute.bind(stuckTurn);
    stuckTurn.getAttribute = (name) => {
      if (name === 'aria-busy') stuckAttrPolls += 1;
      return origGetAttr(name);
    };
    doc.body.appendChild(stuckTurn);
  });
  const stuckBlock = stuckEnv.document.createElement('code-block');
  const stuckPre = stuckEnv.document.createElement('pre');
  const stuckCode = stuckEnv.document.createElement('code');
  stuckCode.textContent = payloadJson({ commitMessage: 'feat: stuck stream', pathName: 'src/stuckStream.ts' });
  stuckPre.appendChild(stuckCode);
  stuckBlock.appendChild(stuckPre);
  stuckTurn.appendChild(stuckBlock);

  stuckEnv.observer.rescan();
  await new Promise((r) => setTimeout(r, (MAX_STREAMING_DEFER_POLLS + 6) * 8));
  assert.equal(stuckEnv.harvested.length, 0, 'stuck streaming block does not harvest prematurely');
  const pollsAfterCap = stuckAttrPolls;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    stuckAttrPolls,
    pollsAfterCap,
    `stops self-polling after MAX_STREAMING_DEFER_POLLS (${MAX_STREAMING_DEFER_POLLS})`,
  );

  stuckTurn.setAttribute('aria-busy', 'false');
  stuckEnv.observer.callback([
    { type: 'attributes', target: stuckTurn, attributeName: 'aria-busy', addedNodes: [], removedNodes: [] },
  ]);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(stuckEnv.harvested.length, 1, 'harvests immediately when attribute mutation clears aria-busy');
  stuckEnv.observer.disconnect();

  // 18h. rootWatcher re-targets on late sibling Canvas mount and same-route container swap, and disconnects cleanly
  let canvasMain;
  let canvasChat;
  const canvasWatchEnv = mountHarvester(startDomHarvester, { debounceMs: 5 }, (doc) => {
    canvasMain = doc.createElement('main');
    canvasChat = doc.createElement('chat-window');
    canvasMain.appendChild(canvasChat);
    doc.body.appendChild(canvasMain);
  });
  assert.equal(canvasWatchEnv.observer.observedTargets[0]?.target, canvasChat, 'initially observes chat-window');
  assert.ok(canvasWatchEnv.observers.length >= 2, 'attaches rootWatcher alongside main observer');
  const canvasRootWatcher = canvasWatchEnv.observers[1];
  assert.ok(
    canvasRootWatcher.observedTargets.some((t) => t.target === canvasMain && t.options?.subtree === false),
    'rootWatcher observes parent container with subtree: false',
  );

  // Late sibling <immersive-editor> mount triggers rootWatcher -> re-targets observer to <main>
  const lateCanvas = canvasWatchEnv.document.createElement('immersive-editor');
  canvasMain.appendChild(lateCanvas);
  canvasRootWatcher.callback([{ type: 'childList', target: canvasMain, addedNodes: [lateCanvas], removedNodes: [] }]);
  assert.equal(
    canvasWatchEnv.observer.observedTargets[canvasWatchEnv.observer.observedTargets.length - 1]?.target,
    canvasMain,
    'late sibling immersive-editor mount re-targets observer from chat-window to main',
  );
  const widenedRootWatcher = canvasWatchEnv.observers[canvasWatchEnv.observers.length - 1];
  canvasWatchEnv.observer.disconnect();
  assert.ok(canvasWatchEnv.observer.disconnectCount >= 1, 'disconnect() disconnects main observer');
  assert.ok(widenedRootWatcher.disconnectCount >= 1, 'disconnect() disconnects rootWatcher');

  // Same-route <chat-window> swap triggers rootWatcher -> re-targets observer to replaced <chat-window> without URL change
  let swapMain;
  let swapChat1;
  const swapEnv = mountHarvester(startDomHarvester, { debounceMs: 5 }, (doc) => {
    swapMain = doc.createElement('main');
    swapChat1 = doc.createElement('chat-window');
    swapMain.appendChild(swapChat1);
    doc.body.appendChild(swapMain);
  });
  const swapRootWatcher = swapEnv.observers[1];
  swapMain.children = swapMain.children.filter((c) => c !== swapChat1);
  swapChat1.parentElement = null;
  swapChat1.isConnected = false;
  const swapChat2 = swapEnv.document.createElement('chat-window');
  swapMain.appendChild(swapChat2);
  swapRootWatcher.callback([
    { type: 'childList', target: swapMain, addedNodes: [swapChat2], removedNodes: [swapChat1] },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    swapEnv.observer.observedTargets[swapEnv.observer.observedTargets.length - 1]?.target,
    swapChat2,
    'same-route chat-window swap re-targets observer to replaced chat-window',
  );
  swapEnv.observer.disconnect();
}

console.log(
  'Harvest dedupe: PASS (stable content ids, one emission per code block, re-renders and repeated scans produce no duplicate queue entries, FIFO queue dedupes by id and payload, atomic batch coalescing, holistic queue partitioning, unified-diff harvesting, debounced transcript-scoped harvesting, and importable self-healing prompt stay in contract)',
);
