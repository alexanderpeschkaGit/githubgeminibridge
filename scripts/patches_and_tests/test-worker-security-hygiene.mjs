#!/usr/bin/env node
/**
 * Regression Suite: Edge-Worker Security & Correctness Hygiene (Plan 19)
 *
 * Verifies (fully offline):
 * 1. Preflight regex hardening: malformed requireExports symbols, ReDoS-like
 *    forbidPatterns (nested/repeated quantifiers), overlong patterns, and invalid
 *    regexes never throw out of applyPatchesInMemory / runBuiltinPreflightRules,
 *    emit deterministic CUSTOM_RULE errors, and never mask genuine syntax errors.
 * 2. XML attribute escaping in formatFileXml / buildPartXml and direct coveredPaths
 *    tracking in buildContinuationParts / buildChunkedMixXml so paths with &, ", <, >
 *    produce well-formed XML attributes and are never double-listed in <omitted_files>.
 * 3. Linear chunk-queue tar streaming parity in scanTarGzipStream across 1-byte,
 *    64-byte, and 4KB chunks, plus single-log deduplication for gemini-bridge.user.js.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

async function bundleModule(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const url = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`;
  return import(url);
}

// --- 1. Preflight regex hardening & ReDoS guard --------------------------------
{
  const { applyPatchesInMemory, runBuiltinPreflightRules } = await bundleModule(
    'packages/edge-worker/src/modules/patchInMemory.ts',
  );

  // Direct test: valid requireExports works (including $-prefixed identifiers)
  const validErrors = runBuiltinPreflightRules(
    [
      {
        path: 'src/a.ts',
        content: 'export const okVal = 1;\nexport const $store = 2;\nexport { helper };\n',
      },
    ],
    {
      forbidPatterns: ['console\\.log\\(', '[a-z]+_BAD'],
      requireExports: { 'src/a.ts': ['okVal', '$store', 'helper'] },
    },
  );
  assert.deepEqual(validErrors, [], 'valid forbidPatterns and requireExports produce zero errors');

  // Missing valid export is still caught
  const missingErrors = runBuiltinPreflightRules([{ path: 'src/a.ts', content: 'export const okVal = 1;\n' }], {
    requireExports: { 'src/a.ts': ['missingExport'] },
  });
  assert.equal(missingErrors.length, 1);
  assert.equal(missingErrors[0].stage, 'CUSTOM_RULE');
  assert.match(missingErrors[0].message, /Required export "missingExport" missing/);

  // Adversarial / malformed preflight rules + real syntax error in patched file
  const startMs = Date.now();
  const patchResult = await applyPatchesInMemory(
    [
      {
        path: 'src/a.ts',
        action: 'create',
        fullContent: `export const broken = (\n${'a'.repeat(80)}!;\n`,
      },
    ],
    {},
    {
      forbidPatterns: ['(a+)+$', '([a-z]+)+', '((a*)+)', 'a++', '[unclosed', 'x'.repeat(205)],
      requireExports: {
        'src/a.ts': ['bad(symbol', 'broken', 'foo.*bar'],
      },
    },
  );
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 1000, `ReDoS-like forbidPatterns did not hang (took ${elapsedMs} ms)`);
  assert.equal(
    patchResult.errors.some((e) => e.file === 'preflightHook'),
    false,
    'preflightHook must never throw on malformed requireExports or forbidPatterns',
  );
  assert.ok(
    patchResult.errors.some((e) => e.stage === 'OXC_SYNTAX' && e.file === 'src/a.ts'),
    'genuine syntax errors from runPreflightLinter are still surfaced',
  );
  assert.ok(
    patchResult.errors.some((e) => e.stage === 'CUSTOM_RULE' && /Unsafe forbidden pattern/.test(e.message)),
    'ReDoS nested/repeated quantifier patterns emit CUSTOM_RULE diagnostics',
  );
  assert.ok(
    patchResult.errors.some((e) => e.stage === 'CUSTOM_RULE' && /maximum length/.test(e.message)),
    'overlong forbidPatterns emit CUSTOM_RULE diagnostics',
  );
  assert.ok(
    patchResult.errors.some((e) => e.stage === 'CUSTOM_RULE' && /Invalid forbidden pattern regex/.test(e.message)),
    'invalid forbidPatterns regexes emit CUSTOM_RULE diagnostics',
  );
  assert.ok(
    patchResult.errors.some((e) => e.stage === 'CUSTOM_RULE' && /Invalid export symbol "bad\(symbol"/.test(e.message)),
    'invalid requireExports symbol emits CUSTOM_RULE diagnostic without throwing',
  );

  // Exceeding forbidPatterns (> 25) and requireExports (> 50) caps emits explicit CUSTOM_RULE diagnostics
  const capErrors = runBuiltinPreflightRules(
    [
      {
        path: 'src/a.ts',
        content: 'export const sym_0 = 1;\nconst BAD_HIT = 1;\n',
      },
    ],
    {
      forbidPatterns: ['BAD_HIT', ...Array.from({ length: 26 }, (_, idx) => `NEVER_MATCH_${idx}`)],
      requireExports: {
        'src/a.ts': Array.from({ length: 51 }, (_, idx) => `sym_${idx}`),
      },
    },
  );
  assert.ok(
    capErrors.some(
      (e) =>
        e.file === 'preflight.forbidPatterns' &&
        e.stage === 'CUSTOM_RULE' &&
        /Too many forbidPatterns \(27\); maximum is 25/.test(e.message),
    ),
    'exceeding MAX_FORBID_PATTERNS (25) emits explicit CUSTOM_RULE diagnostic',
  );
  assert.ok(
    capErrors.some((e) => e.file === 'src/a.ts' && e.stage === 'CUSTOM_RULE' && /BAD_HIT/.test(e.message)),
    'forbidPatterns within cap are still evaluated alongside the cap diagnostic',
  );
  assert.ok(
    capErrors.some(
      (e) =>
        e.file === 'src/a.ts' &&
        e.stage === 'CUSTOM_RULE' &&
        /Too many requireExports symbols for "src\/a\.ts" \(51\); maximum is 50/.test(e.message),
    ),
    'exceeding MAX_REQUIRE_EXPORTS_SYMBOLS (50) emits explicit CUSTOM_RULE diagnostic',
  );
  console.log(
    'PASS: preflight regex hardening blocks ReDoS, reports cap overruns, and validates symbols without masking syntax errors',
  );
}

// --- 2. XML attribute escaping & direct coveredPaths tracking ------------------
{
  const { formatFileXml, buildPartXml } = await bundleModule('packages/edge-worker/src/modules/mixSerializer.ts');
  const { buildChunkedMixXml } = await bundleModule('packages/edge-worker/src/modules/mixChunker.ts');

  const specialPath = 'src/z&b"c<d>\'e.ts';
  const fileXml = formatFileXml({
    path: specialPath,
    content: 'export const x = 1;',
  });
  assert.ok(
    fileXml.includes('path="src/z&amp;b&quot;c&lt;d&gt;&apos;e.ts"'),
    `formatFileXml escapes special XML attribute characters: ${fileXml}`,
  );

  const partXml = buildPartXml({
    owner: 'org&co',
    repo: 'repo"1',
    branch: 'feat/a&b<c>',
    headOid: '0123456789abcdef0123456789abcdef01234567',
    treeText: specialPath,
    fileXmlList: [fileXml],
  });
  assert.ok(
    partXml.includes('repo="org&amp;co/repo&quot;1" branch="feat/a&amp;b&lt;c&gt;"'),
    'buildPartXml escapes owner, repo, and branch attributes',
  );

  // Force continuation parts where a special-char path sorts last and lands in continuationParts.
  // With direct coveredPaths, it must NOT appear in Part 1's <omitted_files>.
  const bigBody = 'export const payload = "' + 'x'.repeat(2400) + '";\n';
  const files = [
    ...Array.from({ length: 14 }, (_, idx) => ({
      path: `src/module-${String(idx).padStart(2, '0')}.ts`,
      content: bigBody,
    })),
    { path: specialPath, content: bigBody },
  ];

  const mixRes = buildChunkedMixXml({
    owner: 'test-org',
    repo: 'test-repo',
    branch: 'feat/a&b',
    headOid: 'abcdef0123456789abcdef0123456789abcdef01',
    fileTreeEntries: files.map((f) => f.path),
    files,
    maxChunkChars: 4500,
    enableContinuation: true,
  });

  assert.ok(
    Array.isArray(mixRes.continuationParts) && mixRes.continuationParts.length > 0,
    'continuationParts generated',
  );
  const allContXml = mixRes.continuationParts.map((p) => p.xmlContent).join('\n');
  const allPrimaryXml = (mixRes.parts || []).map((p) => p.xmlContent).join('\n');
  const escapedSpecial = 'src/z&amp;b&quot;c&lt;d&gt;&apos;e.ts';
  assert.equal(
    allPrimaryXml.includes(`path="${escapedSpecial}"`),
    false,
    'special path sorts past primary parts so continuation coverage is genuinely exercised',
  );
  assert.ok(
    allContXml.includes(`path="${escapedSpecial}"`),
    'special path is emitted with XML-escaped attribute inside continuationParts',
  );
  // Every file fit across primary + continuation, so Part 1 must not emit <omitted_files>
  assert.equal(
    mixRes.xmlContent.includes('<omitted_files>'),
    false,
    'coveredPaths accurately excludes XML-escaped continuation paths from <omitted_files>',
  );
  assert.ok(mixRes.xmlContent.includes('branch="feat/a&amp;b"'), 'Part 1 repository branch attribute is XML-escaped');
  console.log('PASS: XML attribute escaping and direct coveredPaths tracking work accurately');
}

// --- 3. Multi-chunk tar stream parity & single bundle-skip log -----------------
{
  const { scanTarGzipStream } = await bundleModule('packages/edge-worker/src/modules/mixerTarScan.ts');

  const HEAD_OID = '1234567890abcdef1234567890abcdef12345678';

  function writeOctal(buffer, offset, length, value) {
    const text = value.toString(8).padStart(length - 1, '0');
    buffer.write(text, offset, length - 1, 'ascii');
    buffer[offset + length - 1] = 0;
  }

  function tarHeader({ name, size, typeflag }) {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, size);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header.write(typeflag, 156, 1, 'ascii');
    header.write('ustar', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;
    return header;
  }

  function buildSampleTarGz() {
    const blocks = [];
    const pax = Buffer.from(`52 comment=${HEAD_OID}\n`, 'utf8');
    blocks.push(tarHeader({ name: 'pax_global_header', size: pax.length, typeflag: 'g' }));
    blocks.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512, 0));

    const longContent = Array.from({ length: 200 }, (_, i) => `export const line_${i} = ${i};\r\n`).join('');
    const entries = [
      {
        path: 'gemini-bridge.user.js',
        content: '// generated userscript bundle\n',
      },
      { path: 'src/empty.ts', content: '' },
      { path: 'src/small.ts', content: 'export const ok = true;\n' },
      { path: 'src/large.ts', content: longContent },
      {
        path: 'node_modules/ignored/index.js',
        content: 'module.exports = 1;\n',
      },
    ];
    for (const entry of entries) {
      const content = Buffer.from(entry.content, 'utf8');
      blocks.push(
        tarHeader({
          name: `owner-repo-${HEAD_OID}/${entry.path}`,
          size: content.length,
          typeflag: '0',
        }),
      );
      blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
    }
    blocks.push(Buffer.alloc(1024, 0));
    return zlib.gzipSync(Buffer.concat(blocks));
  }

  function streamInChunks(buf, chunkSize) {
    return new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < buf.length; offset += chunkSize) {
          controller.enqueue(new Uint8Array(buf.subarray(offset, Math.min(offset + chunkSize, buf.length))));
        }
        controller.close();
      },
    });
  }

  const tarGz = buildSampleTarGz();
  const results = [];
  for (const chunkSize of [1, 64, 4096]) {
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    let res;
    try {
      res = await scanTarGzipStream(streamInChunks(tarGz, chunkSize));
    } finally {
      console.log = origLog;
    }

    const bundleLogs = logs.filter((line) => line.includes('gemini-bridge.user.js'));
    assert.equal(
      bundleLogs.length,
      1,
      `chunkSize=${chunkSize}: gemini-bridge.user.js skip is logged exactly once (got ${bundleLogs.length})`,
    );
    assert.equal(res.headOid, HEAD_OID, `chunkSize=${chunkSize}: headOid extracted from PAX header`);
    assert.deepEqual(
      res.files.map((f) => f.path),
      ['src/empty.ts', 'src/small.ts', 'src/large.ts'],
      `chunkSize=${chunkSize}: extracted file list matches`,
    );
    results.push(res);
  }

  assert.deepEqual(results[0].files, results[2].files, '1-byte and 4KB chunk streams produce identical files');
  assert.deepEqual(results[1].files, results[2].files, '64-byte and 4KB chunk streams produce identical files');
  assert.equal(results[0].files[2].content.includes('\r\n'), false, 'CRLF normalized to LF across chunked stream');
  console.log(
    'PASS: scanTarGzipStream produces identical results across 1B/64B/4KB chunks and logs skipped bundle once',
  );
}

// --- 4. Gemini REST API key header hardening (zero ?key= query string leaks) ---
{
  const fs = await import('node:fs');
  const webhookSrc = fs.readFileSync(path.join(ROOT, 'packages/edge-worker/src/modules/webhookHandler.ts'), 'utf8');
  const localRunnerSrc = fs.readFileSync(path.join(ROOT, 'packages/local-cli/src/localRunner.ts'), 'utf8');

  assert.equal(
    webhookSrc.includes(':generateContent?key='),
    false,
    'webhookHandler.ts must not pass Gemini API key in URL query string',
  );
  assert.ok(
    /['"]x-goog-api-key['"]\s*:\s*geminiApiKey/.test(webhookSrc),
    'webhookHandler.ts must pass Gemini API key via x-goog-api-key header',
  );
  assert.equal(
    localRunnerSrc.includes(':generateContent?key='),
    false,
    'localRunner.ts must not pass Gemini API key in URL query string',
  );
  assert.ok(
    /['"]x-goog-api-key['"]\s*:\s*apiKey/.test(localRunnerSrc),
    'localRunner.ts must pass Gemini API key via x-goog-api-key header',
  );
  console.log('PASS: webhookHandler.ts and localRunner.ts pass Gemini API keys via x-goog-api-key header');
}

// --- 5. Worker lockdown: /graphql removal, /api/branch-head, strict CORS -------
{
  const fs = await import('node:fs');
  const workerMod = await bundleModule('packages/edge-worker/src/index.ts');
  const worker = workerMod.default;
  const baseEnv = {
    WORKER_SECRET: 'test-worker-secret-123',
    BRIDGE_SECRET: '',
    GITHUB_PAT: 'ghp_test_token_value',
    GITHUB_TOKEN: '',
  };
  const SAMPLE_OID = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

  // 5a. Static scan: zero wildcard CORS in edge-worker/src and zero /graphql route
  const srcRoot = path.join(ROOT, 'packages/edge-worker/src');
  const collectTsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  };
  for (const filePath of collectTsFiles(srcRoot)) {
    const src = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /['"]Access-Control-Allow-Origin['"]\s*:\s*['"]\*['"]/.test(src),
      false,
      `wildcard Access-Control-Allow-Origin must not exist in ${path.relative(ROOT, filePath)}`,
    );
  }
  const indexSrc = fs.readFileSync(path.join(srcRoot, 'index.ts'), 'utf8');
  assert.equal(
    /\bexecuteGraphQL\b/.test(indexSrc),
    false,
    'index.ts must never import or invoke generic executeGraphQL proxy',
  );
  assert.ok(
    /handleLegacyBranchHeadGraphqlRequest/.test(indexSrc),
    'index.ts must delegate bounded POST /graphql compat shim strictly to handleLegacyBranchHeadGraphqlRequest',
  );

  // 5b. CORS allowlist, denylist, custom ALLOWED_ORIGINS, and no-origin behavior
  const allowedOrigins = [
    'https://gemini.google.com',
    'https://aistudio.google.com',
    'http://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:8787',
    'http://[::1]:3000',
  ];
  for (const origin of allowedOrigins) {
    const preflight = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      }),
      baseEnv,
    );
    assert.equal(preflight.status, 204, `OPTIONS allowed for ${origin}`);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin, `echoes exact origin ${origin}`);
    assert.equal(preflight.headers.get('Vary'), 'Origin', `sets Vary: Origin for ${origin}`);

    const healthRes = await worker.fetch(
      new Request('https://worker.example/health', {
        method: 'GET',
        headers: { Origin: origin },
      }),
      baseEnv,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(healthRes.headers.get('Vary'), 'Origin');
  }

  const disallowedOrigins = [
    'https://evil.example',
    'https://gemini.google.com.evil.com',
    'https://aistudio.google.com:8443',
    'https://localhost:3000',
    'http://localhost.evil.com:3000',
    'null',
  ];
  for (const origin of disallowedOrigins) {
    const preflight = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      }),
      baseEnv,
    );
    assert.equal(preflight.status, 403, `OPTIONS returns 403 for disallowed origin ${origin}`);
    assert.equal(
      preflight.headers.get('Access-Control-Allow-Origin'),
      null,
      `OPTIONS omits Access-Control-Allow-Origin for ${origin}`,
    );
    assert.equal(preflight.headers.get('Vary'), 'Origin');

    const healthRes = await worker.fetch(
      new Request('https://worker.example/health', {
        method: 'GET',
        headers: { Origin: origin },
      }),
      baseEnv,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(
      healthRes.headers.get('Access-Control-Allow-Origin'),
      null,
      `GET /health omits Access-Control-Allow-Origin for disallowed origin ${origin}`,
    );
    assert.equal(healthRes.headers.get('Vary'), 'Origin');
  }

  // Optional env.ALLOWED_ORIGINS allows explicit extra origins and ignores '*'
  const customEnv = { ...baseEnv, ALLOWED_ORIGINS: ' https://preview.example.com/ , * , invalid-origin ' };
  const customAllowed = await worker.fetch(
    new Request('https://worker.example/health', {
      method: 'GET',
      headers: { Origin: 'https://preview.example.com' },
    }),
    customEnv,
  );
  assert.equal(customAllowed.headers.get('Access-Control-Allow-Origin'), 'https://preview.example.com');
  const wildcardAttempt = await worker.fetch(
    new Request('https://worker.example/api/branch-head', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    }),
    customEnv,
  );
  assert.equal(wildcardAttempt.status, 403, 'wildcard entry in ALLOWED_ORIGINS is ignored');
  assert.equal(wildcardAttempt.headers.get('Access-Control-Allow-Origin'), null);

  // Requests without Origin header (GM_xmlhttpRequest, curl, CLI) omit ACAO and succeed
  const noOriginPreflight = await worker.fetch(
    new Request('https://worker.example/api/branch-head', { method: 'OPTIONS' }),
    baseEnv,
  );
  assert.equal(noOriginPreflight.status, 204);
  assert.equal(noOriginPreflight.headers.get('Access-Control-Allow-Origin'), null);
  const noOriginHealth = await worker.fetch(new Request('https://worker.example/health', { method: 'GET' }), baseEnv);
  assert.equal(noOriginHealth.status, 200);
  assert.equal(noOriginHealth.headers.get('Access-Control-Allow-Origin'), null);

  // 5c. POST /graphql removed -> 404 (with valid auth, zero upstream fetch calls)
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  let mockFetchHandler = async () => {
    throw new Error('Unexpected upstream fetch');
  };
  globalThis.fetch = async (input, init) => {
    fetchCalls += 1;
    return mockFetchHandler(input, init);
  };

  try {
    // 5c. POST /graphql rejects arbitrary queries, mutations, extra fields, malformed payloads with 404 + 0 upstream calls
    const rejectedGraphqlPayloads = [
      JSON.stringify({ query: 'query { viewer { login } }' }),
      JSON.stringify({
        query: 'mutation DeleteRef($id: ID!) { deleteRef(input: { refId: $id }) { clientMutationId } }',
        variables: { id: 'REF_1' },
      }),
      JSON.stringify({
        query:
          'query BranchHead($owner: String!, $repo: String!, $branch: String!) { repository(owner: $owner, name: $repo) { ref(qualifiedName: $branch) { target { oid } } } viewer { login } }',
        variables: { owner: 'acme', repo: 'demo-app', branch: 'refs/heads/main' },
      }),
      JSON.stringify({
        query:
          'query BranchHead($owner: String!, $repo: String!, $branch: String!) { repository(owner: $owner, name: $repo) { ref(qualifiedName: $branch) { target { oid } } } }',
        variables: { owner: '../evil', repo: 'demo-app', branch: 'main' },
      }),
      JSON.stringify({
        query:
          'query BranchHead($owner: String!, $repo: String!, $branch: String!) { repository(owner: $owner, name: $repo) { ref(qualifiedName: $branch) { target { oid } } } }',
        variables: { owner: 'acme', repo: 'demo-app', branch: 'main', extra: '1' },
      }),
      '{not-json',
    ];
    for (const rawPayload of rejectedGraphqlPayloads) {
      const graphqlRes = await worker.fetch(
        new Request('https://worker.example/graphql', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
            'Content-Type': 'application/json',
            Origin: 'https://gemini.google.com',
          },
          body: rawPayload,
        }),
        baseEnv,
      );
      assert.equal(graphqlRes.status, 404, `POST /graphql returns 404 for non-BranchHead payload: ${rawPayload}`);
      assert.equal(graphqlRes.headers.get('Access-Control-Allow-Origin'), 'https://gemini.google.com');
    }
    assert.equal(fetchCalls, 0, 'rejected POST /graphql payloads trigger zero upstream GitHub calls');

    // Unauthenticated legacy BranchHead query on POST /graphql returns 401 with zero upstream calls
    const legacyBranchHeadQuery = `
      query BranchHead($owner: String!, $repo: String!, $branch: String!) {
        repository(owner: $owner, name: $repo) {
          ref(qualifiedName: $branch) {
            target { oid }
          }
        }
      }
    `;
    const unauthGraphqlRes = await worker.fetch(
      new Request('https://worker.example/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://gemini.google.com' },
        body: JSON.stringify({
          query: legacyBranchHeadQuery,
          variables: { owner: 'acme', repo: 'demo-app', branch: 'refs/heads/main' },
        }),
      }),
      baseEnv,
    );
    assert.equal(unauthGraphqlRes.status, 401, 'POST /graphql shim still requires WORKER_SECRET auth');
    assert.equal(fetchCalls, 0);

    // 5c-2. Valid authenticated legacy BranchHead query delegates to handleBranchHeadRequest
    mockFetchHandler = async (input, init) => {
      assert.equal(String(input), 'https://api.github.com/graphql');
      const parsed = JSON.parse(String(init?.body || '{}'));
      assert.match(parsed.query, /query GetBranchHead/);
      assert.equal(parsed.variables.owner, 'acme');
      assert.equal(parsed.variables.repo, 'demo-app');
      assert.equal(parsed.variables.branch, 'refs/heads/main');
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              id: 'R_123',
              ref: { name: 'main', target: { oid: SAMPLE_OID.toUpperCase() } },
              defaultBranchRef: { name: 'main', target: { oid: SAMPLE_OID } },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const shimOkRes = await worker.fetch(
      new Request('https://worker.example/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
          Origin: 'https://gemini.google.com',
        },
        body: JSON.stringify({
          query: legacyBranchHeadQuery,
          variables: { owner: 'acme', repo: 'demo-app', branch: 'refs/heads/main' },
        }),
      }),
      baseEnv,
    );
    assert.equal(shimOkRes.status, 200, 'bounded BranchHead shim succeeds for exact legacy query');
    assert.equal(fetchCalls, 1, 'bounded BranchHead shim delegates cleanly with 1 upstream call');
    assert.deepEqual(await shimOkRes.json(), {
      data: { repository: { ref: { target: { oid: SAMPLE_OID } } } },
    });

    // Missing branch through bounded shim returns GraphQL ref: null
    mockFetchHandler = async () =>
      new Response(
        JSON.stringify({
          data: {
            repository: {
              id: 'R_123',
              ref: null,
              defaultBranchRef: { name: 'main', target: { oid: SAMPLE_OID } },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const shimMissingRes = await worker.fetch(
      new Request('https://worker.example/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: legacyBranchHeadQuery,
          variables: { owner: 'acme', repo: 'demo-app', branch: 'missing-branch' },
        }),
      }),
      baseEnv,
    );
    assert.equal(shimMissingRes.status, 200);
    assert.deepEqual(await shimMissingRes.json(), {
      data: { repository: { ref: null } },
    });
    fetchCalls = 0;
    mockFetchHandler = async () => {
      throw new Error('Unexpected upstream fetch');
    };

    // 5d. POST /api/branch-head authentication check
    const unauthRes = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://gemini.google.com' },
        body: JSON.stringify({ repo: 'owner/repo', branch: 'main' }),
      }),
      baseEnv,
    );
    assert.equal(unauthRes.status, 401, 'POST /api/branch-head requires WORKER_SECRET auth');
    assert.equal(unauthRes.headers.get('Access-Control-Allow-Origin'), 'https://gemini.google.com');
    assert.equal(fetchCalls, 0);

    // 5e. POST /api/branch-head validation errors (invalid repo, invalid branch, malformed JSON)
    const badInputs = [
      { repo: '', branch: 'main' },
      { repo: 'no-slash', branch: 'main' },
      { repo: 'owner/repo/extra', branch: 'main' },
      { repo: '../evil/repo', branch: 'main' },
      { repo: 'owner/repo', branch: '' },
      { repo: 'owner/repo', branch: 'feat..bad' },
      { repo: 'owner/repo', branch: 'bad branch' },
    ];
    for (const payload of badInputs) {
      const badRes = await worker.fetch(
        new Request('https://worker.example/api/branch-head', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        }),
        baseEnv,
      );
      assert.equal(badRes.status, 400, `rejects invalid input ${JSON.stringify(payload)}`);
      const body = await badRes.json();
      assert.equal(body.status, 'ERROR');
      assert.equal(body.errorCode, 'VALIDATION_FAILED');
      assert.equal(body.retryable, false);
    }
    const malformedRes = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: '{not-json',
      }),
      baseEnv,
    );
    assert.equal(malformedRes.status, 400, 'malformed JSON returns 400');
    assert.equal(fetchCalls, 0, 'invalid /api/branch-head inputs never hit GitHub');

    // 5f. POST /api/branch-head valid lookup (including refs/heads/ normalization & no-origin call)
    mockFetchHandler = async (input, init) => {
      assert.equal(String(input), 'https://api.github.com/graphql');
      const parsed = JSON.parse(String(init?.body || '{}'));
      assert.match(parsed.query, /query GetBranchHead/);
      assert.equal(parsed.variables.owner, 'acme');
      assert.equal(parsed.variables.repo, 'demo-app');
      assert.equal(parsed.variables.branch, 'refs/heads/feature/test');
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              id: 'R_123',
              ref: { name: 'feature/test', target: { oid: SAMPLE_OID.toUpperCase() } },
              defaultBranchRef: { name: 'main', target: { oid: SAMPLE_OID } },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const okRes = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ repo: 'acme/demo-app', branch: 'refs/heads/feature/test' }),
      }),
      baseEnv,
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('Access-Control-Allow-Origin'), null, 'no-origin request omits ACAO');
    const okBody = await okRes.json();
    assert.equal(okBody.status, 'OK');
    assert.equal(okBody.headOid, SAMPLE_OID);
    assert.equal(okBody.resolvedBranch, 'feature/test');

    // 5g. POST /api/branch-head branch not found -> BRANCH_NOT_FOUND
    mockFetchHandler = async () =>
      new Response(
        JSON.stringify({
          data: {
            repository: {
              id: 'R_123',
              ref: null,
              defaultBranchRef: { name: 'main', target: { oid: SAMPLE_OID } },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const notFoundRes = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
          Origin: 'https://aistudio.google.com',
        },
        body: JSON.stringify({ repo: 'acme/demo-app', branch: 'missing-branch' }),
      }),
      baseEnv,
    );
    assert.equal(notFoundRes.status, 400);
    assert.equal(notFoundRes.headers.get('Access-Control-Allow-Origin'), 'https://aistudio.google.com');
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.status, 'ERROR');
    assert.equal(notFoundBody.errorCode, 'BRANCH_NOT_FOUND');
    assert.equal(notFoundBody.retryable, false);

    // 5h. POST /api/branch-head upstream auth failure -> AUTH_FORBIDDEN
    mockFetchHandler = async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'Content-Type': 'application/json' },
      });
    const authErrRes = await worker.fetch(
      new Request('https://worker.example/api/branch-head', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${baseEnv.WORKER_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ repo: 'acme/demo-app', branch: 'main' }),
      }),
      baseEnv,
    );
    assert.equal(authErrRes.status, 400);
    const authErrBody = await authErrRes.json();
    assert.equal(authErrBody.status, 'ERROR');
    assert.equal(authErrBody.errorCode, 'AUTH_FORBIDDEN');
    assert.equal(authErrBody.retryable, false);
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log(
    'PASS: Worker restricts POST /graphql to strict BranchHead shim (404 for all else), serves validated POST /api/branch-head, and enforces strict CORS',
  );
}

// --- 6. Precompiled bridgeGlob parity & zero dynamic RegExp --------------------
{
  const fs = await import('node:fs');
  const bridgeGlobSrc = fs.readFileSync(path.join(ROOT, 'packages/edge-worker/src/utils/bridgeGlob.ts'), 'utf8');
  assert.equal(/\bnew\s+RegExp\b/.test(bridgeGlobSrc), false, 'bridgeGlob.ts must never construct dynamic RegExp');

  const { compileBridgePathPatterns, matchesCompiledBridgePathPatterns, matchesBridgePathPattern } = await bundleModule(
    'packages/edge-worker/src/utils/repoConfig.ts',
  );
  const patterns = ['# comment', '   ', '/package.json', 'dist/', 'scripts/dev-server*', '**/*.snap'];
  const compiled = compileBridgePathPatterns(patterns);
  assert.equal(compiled.length, 4, 'ignores comment and blank patterns during precompilation');

  const samplePaths = [
    'package.json',
    'packages/edge-worker/package.json',
    'dist/worker.mjs',
    'packages/edge-worker/dist/worker.mjs',
    'scripts/dev-server-ui.mjs',
    'src/__snapshots__/app.snap',
    'src/index.ts',
  ];
  for (const p of samplePaths) {
    const expected = patterns.some((pat) => matchesBridgePathPattern(p, pat));
    assert.equal(
      matchesCompiledBridgePathPatterns(p, compiled),
      expected,
      `compiled glob matcher matches uncompiled parity for "${p}"`,
    );
  }
  console.log('PASS: precompiled bridgeGlob matcher has exact parity and zero dynamic RegExp');
}

console.log('Worker security & correctness hygiene contract: PASS');
