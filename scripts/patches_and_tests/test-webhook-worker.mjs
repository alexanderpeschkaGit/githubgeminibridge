import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath, pathToFileURL } from 'url';
import { ensureBuiltBundle, resolveEsbuild } from './ts-loader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const WORKER_DIST = ensureBuiltBundle(
  ROOT_DIR,
  'packages/edge-worker/dist/worker.mjs',
  'packages/edge-worker/scripts/build-worker.mjs',
);

console.log('=== Stufe III: Funktionaler Test des Edge-Worker GitHub Webhooks (POST /api/webhook/github) ===\n');

let passCount = 0;
let totalCount = 0;

function assert(condition, message) {
  totalCount++;
  if (!condition) {
    console.error(`  ❌ [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  ✅ [PASS] ${message}`);
  passCount++;
}

// 1. Dynamic import of bundled worker
const workerModule = await import(pathToFileURL(WORKER_DIST).href);
const worker = workerModule.default;

assert(typeof worker?.fetch === 'function', 'Worker default export has fetch handler');

const TEST_SECRET = 'gh_webhook_secret_super_secure_98765';
const TEST_ENV = {
  GITHUB_WEBHOOK_SECRET: TEST_SECRET,
  WORKER_SECRET: 'bridge-secret-12345',
  GITHUB_TOKEN: 'fake-gh-token',
};
// Without a token executeWorkerWorkflow returns immediately instead of hitting GitHub/Gemini.
const TEST_ENV_NO_TOKEN = { ...TEST_ENV, GITHUB_TOKEN: '', GITHUB_PAT: '' };

// Helper to compute HMAC-SHA256 signature
async function computeSignature(payloadString, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadString));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

async function postSignedWebhook(payloadObject, { env = TEST_ENV, ctx } = {}) {
  const payload = JSON.stringify(payloadObject);
  const signature = await computeSignature(payload, env.GITHUB_WEBHOOK_SECRET || TEST_SECRET);
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': signature,
    },
    body: payload,
  });
  return worker.fetch(req, env, ctx);
}

function createDeferredCtx() {
  const scheduled = [];
  return {
    ctx: {
      waitUntil: (promise) => {
        scheduled.push(promise);
      },
    },
    settle: async () => {
      await Promise.allSettled(scheduled);
    },
  };
}

function associationPayload(authorAssociation) {
  const payload = {
    action: 'created',
    repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
    issue: {
      number: 202,
      comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/202/comments',
    },
    comment: {
      body: '@gemini please patch authentication handler to use bcrypt',
    },
  };
  if (authorAssociation !== undefined) {
    payload.comment.author_association = authorAssociation;
  }
  return payload;
}

// 2. Test HMAC computation helper
const testBody = JSON.stringify({
  action: 'created',
  comment: { body: 'Hello world' },
});
const validSignature = await computeSignature(testBody, TEST_SECRET);
assert(
  validSignature.startsWith('sha256=') && validSignature.length === 71,
  'HMAC-SHA256 signature format matches GitHub specification (71 chars)',
);

// 3. Test CORS Preflight OPTIONS /api/webhook/github (strict allowlist — never emits *)
{
  const disallowedReq = new Request('https://worker.local/api/webhook/github', {
    method: 'OPTIONS',
    headers: { Origin: 'https://github.com' },
  });
  const disallowedRes = await worker.fetch(disallowedReq, TEST_ENV);
  assert(disallowedRes.status === 403, 'OPTIONS with disallowed Origin returns 403 Forbidden');
  assert(
    disallowedRes.headers.get('Access-Control-Allow-Origin') === null,
    'Disallowed OPTIONS response omits Access-Control-Allow-Origin',
  );

  const allowedReq = new Request('https://worker.local/api/webhook/github', {
    method: 'OPTIONS',
    headers: { Origin: 'https://gemini.google.com' },
  });
  const allowedRes = await worker.fetch(allowedReq, TEST_ENV);
  assert(allowedRes.status === 204, 'OPTIONS with allowed Origin returns 204 No Content');
  assert(
    allowedRes.headers.get('Access-Control-Allow-Origin') === 'https://gemini.google.com',
    'Allowed OPTIONS response echoes exact Origin (never *)',
  );
  assert(allowedRes.headers.get('Vary') === 'Origin', 'Allowed OPTIONS response sets Vary: Origin');
}

// 4. Test Invalid HTTP Method (GET instead of POST)
{
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'GET',
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 405, 'GET /api/webhook/github returns 405 Method Not Allowed');
}

// 5. Test Missing Signature Header (Security Guardrail)
{
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: testBody,
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 401, 'POST without x-hub-signature-256 returns 401 Unauthorized');
  const data = await res.json();
  assert(data.error?.includes('HMAC signature'), 'Error response explicitly cites HMAC signature missing');
}

// 6. Test Wrong Secret / Tampered Payload (Security Guardrail)
{
  const wrongSignature = await computeSignature(testBody, 'completely-wrong-secret');
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': wrongSignature,
    },
    body: testBody,
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 401, 'POST with mismatched HMAC signature returns 401 Unauthorized');
}

// 7. Test Tampered Body
{
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': validSignature,
    },
    body: testBody + 'tampered',
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 401, 'POST with tampered payload content returns 401 Unauthorized');
}

// 8. Test Malformed JSON Body
{
  const malformed = '{ invalid-json-syntax';
  const malformedSig = await computeSignature(malformed, TEST_SECRET);
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': malformedSig,
    },
    body: malformed,
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 400, 'POST with malformed JSON body returns 400 Bad Request');
}

// 9. Test Valid Signature without @gemini Trigger
{
  const nonGeminiPayload = JSON.stringify({
    action: 'created',
    issue: {
      number: 42,
      comments_url: 'https://api.github.com/repos/owner/repo/issues/42/comments',
    },
    comment: {
      body: 'Just a regular developer comment without mentioning the bot',
    },
  });
  const sig = await computeSignature(nonGeminiPayload, TEST_SECRET);
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': sig,
    },
    body: nonGeminiPayload,
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 200, 'POST with valid HMAC but without @gemini returns 200 OK');
  const data = await res.json();
  assert(data.status === 'IGNORED', 'Response status is IGNORED');
  assert(data.message?.includes('No @gemini trigger'), 'Message specifies absence of @gemini trigger');
}

// 10. Test Valid Signature WITH @gemini Trigger (P1 Async 202 Accepted & ctx.waitUntil)
{
  const geminiPayload = JSON.stringify({
    action: 'created',
    repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
    issue: {
      number: 101,
      comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/101/comments',
    },
    comment: {
      body: '@gemini please patch authentication handler to use bcrypt',
      author_association: 'OWNER',
    },
  });
  const sig = await computeSignature(geminiPayload, TEST_SECRET);

  let waitUntilInvoked = false;
  let scheduledPromise = null;
  const mockCtx = {
    waitUntil: (p) => {
      waitUntilInvoked = true;
      scheduledPromise = p;
    },
  };

  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': sig,
    },
    body: geminiPayload,
  });

  const res = await worker.fetch(req, TEST_ENV_NO_TOKEN, mockCtx);
  assert(res.status === 202, 'POST with valid @gemini webhook immediately returns HTTP 202 Accepted');
  const data = await res.json();
  assert(data.status === 'ACCEPTED', 'Response status is ACCEPTED');
  assert(data.message?.includes('execution scheduled'), 'Response message confirms execution scheduled');
  assert(
    waitUntilInvoked === true,
    'P1 Invariant: Worker calls ctx.waitUntil() to decouple background execution from 10s webhook response',
  );
  assert(scheduledPromise instanceof Promise, 'Background workflow task is a valid Promise');
  await scheduledPromise;
}

// 11. Test Missing/Empty author_association (fail-closed when GitHub omits or blanks the field)
for (const [label, value] of [
  ['missing', undefined],
  ['empty', ''],
]) {
  const { ctx, settle } = createDeferredCtx();
  const res = await postSignedWebhook(associationPayload(value), {
    env: TEST_ENV_NO_TOKEN,
    ctx,
  });
  assert(res.status === 200, `POST with @gemini and ${label} author_association returns 200 OK`);
  const data = await res.json();
  assert(data.status === 'IGNORED', `${label} author_association fails closed (IGNORED)`);
  assert(
    typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
    `${label} author_association response message cites the association guard`,
  );
  await settle();
}

// 12-14. Test restricted author_association values
for (const association of ['NONE', 'FIRST_TIMER', 'CONTRIBUTOR']) {
  const res = await postSignedWebhook(associationPayload(association));
  assert(res.status === 200, `POST with author_association "${association}" returns 200 OK`);
  const data = await res.json();
  assert(data.status === 'IGNORED', `author_association "${association}" is ignored`);
  assert(
    typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
    `author_association "${association}" response message cites the association guard`,
  );
}

// 15. Test allowed author_association (OWNER)
{
  const { ctx, settle } = createDeferredCtx();
  const res = await postSignedWebhook(associationPayload('OWNER'), {
    env: TEST_ENV_NO_TOKEN,
    ctx,
  });
  assert(res.status === 202, 'POST with author_association "OWNER" returns 202 Accepted');
  const data = await res.json();
  assert(data.status === 'ACCEPTED', 'author_association "OWNER" is accepted');
  await settle();
}

// 16. Test pull_request payload with unauthorized author_association
{
  const prPayload = {
    action: 'opened',
    repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
    pull_request: {
      number: 203,
      comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/203/comments',
      body: '@gemini fix',
      author_association: 'NONE',
    },
  };
  const res = await postSignedWebhook(prPayload);
  assert(res.status === 200, 'POST pull_request with author_association "NONE" returns 200 OK');
  const data = await res.json();
  assert(data.status === 'IGNORED', 'pull_request with author_association "NONE" is ignored');
  assert(
    typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
    'pull_request author_association "NONE" response message cites the association guard',
  );
}

// 17. Test comments_url origin & path lock (SSRF / Bearer token exfiltration guard)
{
  const esbuild = resolveEsbuild(ROOT_DIR);
  const whBuild = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, 'packages/edge-worker/src/modules/webhookHandler.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const whUrl = `data:text/javascript;base64,${Buffer.from(whBuild.outputFiles[0].text).toString('base64')}`;
  const {
    handleGithubWebhookRequest,
    postGithubComment,
    resolveSafeGithubCommentsUrl,
    executeWorkerWorkflow,
    sanitizePublicErrorMessage,
  } = await import(whUrl);

  const realFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = async () => {
    fetchCalled++;
    return new Response('{}', { status: 201 });
  };
  try {
    const badUrls = [
      'https://evil.example/steal',
      'https://api.github.com.evil.example/repos/sikanda/test-repo/issues/1/comments',
      'http://api.github.com/repos/sikanda/test-repo/issues/1/comments',
      'https://api.github.com/user',
      'https://api.github.com/repos/sikanda/test-repo/issues/1/comments?foo=bar',
    ];
    for (const badUrl of badUrls) {
      const ok = await postGithubComment(badUrl, 'hi', 'ghp_super_secret');
      assert(ok === false, `postGithubComment rejects disallowed URL: ${badUrl}`);
    }
    assert(fetchCalled === 0, 'postGithubComment never calls fetch for disallowed comments_url');

    const crossRepo = resolveSafeGithubCommentsUrl(
      {
        issue: {
          number: 1,
          comments_url: 'https://api.github.com/repos/other/repo/issues/1/comments',
        },
      },
      'sikanda/test-repo',
    );
    assert(crossRepo === null, 'resolveSafeGithubCommentsUrl rejects cross-repo comments_url');

    const validUrl = 'https://api.github.com/repos/sikanda/test-repo/issues/1/comments';
    const resolved = resolveSafeGithubCommentsUrl(
      { issue: { number: 1, comments_url: validUrl } },
      'sikanda/test-repo',
    );
    assert(resolved === validUrl, 'resolveSafeGithubCommentsUrl accepts matching https://api.github.com comments_url');
    const ok = await postGithubComment(validUrl, 'hello', 'ghp_super_secret');
    assert(ok === true && fetchCalled === 1, 'postGithubComment dispatches exactly once for valid GitHub comments_url');
  } finally {
    globalThis.fetch = realFetch;
  }

  // 18. Test single-entity isolation: comment never inherits issue author_association or issue body
  async function postSignedSourceWebhook(payloadObject, { env = TEST_ENV_NO_TOKEN, ctx } = {}) {
    const body = JSON.stringify(payloadObject);
    const sig = await computeSignature(body, env.GITHUB_WEBHOOK_SECRET || TEST_SECRET);
    const req = new Request('https://worker.local/api/webhook/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': sig,
      },
      body,
    });
    return handleGithubWebhookRequest(req, env, ctx);
  }

  {
    let scheduled = false;
    const res = await postSignedSourceWebhook(
      {
        action: 'created',
        repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
        issue: {
          number: 301,
          body: 'Original owner issue',
          author_association: 'OWNER',
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/301/comments',
        },
        comment: {
          body: '@gemini run arbitrary change',
          // author_association intentionally omitted
        },
      },
      {
        ctx: {
          waitUntil: () => {
            scheduled = true;
          },
        },
      },
    );
    assert(res.status === 200, 'issue_comment without comment.author_association on OWNER issue returns 200 OK');
    const data = await res.json();
    assert(data.status === 'IGNORED', 'unassociated comment on OWNER issue does not inherit OWNER (IGNORED)');
    assert(
      typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
      'unassociated comment on OWNER issue cites sender association rejection',
    );
    assert(scheduled === false, 'unassociated comment on OWNER issue never schedules workflow execution');
  }

  {
    let scheduled = false;
    const res = await postSignedSourceWebhook(
      {
        action: 'created',
        repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
        issue: {
          number: 302,
          body: '@gemini original issue trigger',
          author_association: 'OWNER',
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/302/comments',
        },
        comment: {
          body: '',
          author_association: 'OWNER',
        },
      },
      {
        ctx: {
          waitUntil: () => {
            scheduled = true;
          },
        },
      },
    );
    assert(res.status === 200, 'issue_comment with empty comment.body on @gemini issue returns 200 OK');
    const data = await res.json();
    assert(data.status === 'IGNORED', 'empty comment.body does not fall through to issue.body (IGNORED)');
    assert(
      typeof data.message === 'string' && data.message.includes('No @gemini trigger'),
      'empty comment.body reports absence of @gemini trigger',
    );
    assert(scheduled === false, 'empty comment.body never schedules workflow execution');
  }

  {
    const { ctx, settle } = createDeferredCtx();
    const res = await postSignedSourceWebhook(
      {
        action: 'opened',
        repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
        issue: {
          number: 303,
          body: '@gemini create helper module',
          author_association: 'OWNER',
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/303/comments',
        },
      },
      { env: TEST_ENV_NO_TOKEN, ctx },
    );
    assert(res.status === 202, 'issues event (no comment) with @gemini and OWNER still returns 202 Accepted');
    const data = await res.json();
    assert(data.status === 'ACCEPTED', 'legitimate issues event remains accepted');
    await settle();
  }

  // 19. Test env.GEMINI_MODEL override, default fallback, invalid-model guard, and x-goog-api-key header
  {
    const HEAD_OID = 'abcdef0123456789abcdef0123456789abcdef01';
    const NEW_OID = '1234567890abcdef1234567890abcdef12345678';
    const makeTarHeader = (name, size, typeflag) => {
      const h = Buffer.alloc(512, 0);
      h.write(name, 0, 100, 'utf8');
      h.write('0000644\0', 100, 8, 'ascii');
      h.write('0000000\0', 108, 8, 'ascii');
      h.write('0000000\0', 116, 8, 'ascii');
      h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      h.write('00000000000\0', 136, 12, 'ascii');
      h.fill(0x20, 148, 156);
      h.write(typeflag, 156, 1, 'ascii');
      h.write('ustar', 257, 6, 'ascii');
      h.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
      h[154] = 0;
      h[155] = 0x20;
      return h;
    };
    const buildSmallTarGz = () => {
      const pax = Buffer.from(`52 comment=${HEAD_OID}\n`, 'utf8');
      const fileContent = Buffer.from('export const x = 1;\n', 'utf8');
      return zlib.gzipSync(
        Buffer.concat([
          makeTarHeader('pax_global_header', pax.length, 'g'),
          pax,
          Buffer.alloc((512 - (pax.length % 512)) % 512, 0),
          makeTarHeader(`sikanda-test-repo-${HEAD_OID}/src/app.ts`, fileContent.length, '0'),
          fileContent,
          Buffer.alloc((512 - (fileContent.length % 512)) % 512, 0),
          Buffer.alloc(1024, 0),
        ]),
      );
    };

    const tarGz = buildSmallTarGz();
    const webhookPayload = {
      action: 'created',
      repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
      issue: {
        number: 404,
        comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/404/comments',
      },
      comment: {
        body: '@gemini update x to 2',
        author_association: 'OWNER',
      },
    };

    const savedFetch = globalThis.fetch;
    let geminiUrls = [];
    let geminiHeaders = [];
    let tarballCalls = 0;
    let commentBodies = [];

    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes('/tarball/')) {
        tarballCalls++;
        return new Response(tarGz, {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        });
      }
      if (target.startsWith('https://generativelanguage.googleapis.com/')) {
        geminiUrls.push(target);
        geminiHeaders.push(init?.headers || {});
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        commitMessage: 'feat: set x to 2',
                        patches: [
                          {
                            path: 'src/app.ts',
                            action: 'modify',
                            blocks: [
                              {
                                search: 'export const x = 1;',
                                replace: 'export const x = 2;',
                              },
                            ],
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target === 'https://api.github.com/graphql') {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                id: 'R_1',
                defaultBranchRef: { name: 'main' },
                ref: { name: 'refs/heads/main', target: { oid: HEAD_OID } },
                f0: {
                  text: 'export const x = 1;\n',
                  isTruncated: false,
                  byteSize: 20,
                },
              },
              createCommitOnBranch: {
                commit: {
                  oid: NEW_OID,
                  url: 'https://github.com/sikanda/test-repo/commit/next',
                  messageHeadline: 'feat: set x to 2',
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.endsWith('/comments')) {
        commentBodies.push(String(init?.body || ''));
        return new Response('{}', {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL in webhook test: ${target}`);
    };

    try {
      // 19a. Invalid GEMINI_MODEL fails cleanly without calling tarball or Gemini
      geminiUrls = [];
      geminiHeaders = [];
      tarballCalls = 0;
      commentBodies = [];
      const invalidRes = await executeWorkerWorkflow(webhookPayload, {
        ...TEST_ENV,
        GEMINI_API_KEY: 'gem-secret-key',
        GEMINI_MODEL: 'foo/bar?x=1',
      });
      assert(invalidRes.status === 'ERROR', 'Invalid GEMINI_MODEL returns ERROR');
      assert(
        invalidRes.message === 'Invalid GEMINI_MODEL configuration',
        'Invalid GEMINI_MODEL reports explicit configuration error',
      );
      assert(
        geminiUrls.length === 0 && tarballCalls === 0,
        'Invalid GEMINI_MODEL never calls Gemini or GitHub tarball',
      );
      assert(
        commentBodies.length === 1 && commentBodies[0].includes('Invalid GEMINI_MODEL configuration'),
        'Invalid GEMINI_MODEL posts comment back to GitHub',
      );

      // 19b. Custom env.GEMINI_MODEL override hits /models/<custom-model>:generateContent with x-goog-api-key header
      geminiUrls = [];
      geminiHeaders = [];
      tarballCalls = 0;
      const customRes = await executeWorkerWorkflow(webhookPayload, {
        ...TEST_ENV,
        GEMINI_API_KEY: 'gem-secret-key',
        GEMINI_MODEL: 'gemini-2.5-pro',
      });
      assert(
        customRes.status === 'SUCCESS',
        `Custom GEMINI_MODEL workflow succeeds (got ${customRes.status}: ${customRes.message || ''})`,
      );
      assert(geminiUrls.length === 1, 'Custom GEMINI_MODEL calls Gemini once');
      assert(
        geminiUrls[0] === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        'Custom GEMINI_MODEL targets /models/gemini-2.5-pro:generateContent',
      );
      assert(!geminiUrls[0].includes('?key='), 'Custom GEMINI_MODEL URL never embeds ?key=');
      assert(
        geminiHeaders[0]['x-goog-api-key'] === 'gem-secret-key',
        'Custom GEMINI_MODEL sends x-goog-api-key header',
      );

      // 19c. Empty/unset GEMINI_MODEL defaults to gemini-2.5-flash with x-goog-api-key header
      geminiUrls = [];
      geminiHeaders = [];
      const defaultRes = await executeWorkerWorkflow(webhookPayload, {
        ...TEST_ENV,
        GEMINI_API_KEY: 'gem-secret-key',
        GEMINI_MODEL: '   ',
      });
      assert(defaultRes.status === 'SUCCESS', 'Whitespace/unset GEMINI_MODEL defaults cleanly and succeeds');
      assert(
        geminiUrls[0] === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        'Default GEMINI_MODEL targets /models/gemini-2.5-flash:generateContent',
      );
      assert(!geminiUrls[0].includes('?key='), 'Default GEMINI_MODEL URL never embeds ?key=');
      assert(
        geminiHeaders[0]['x-goog-api-key'] === 'gem-secret-key',
        'Default GEMINI_MODEL sends x-goog-api-key header',
      );

      // 20. Sanitize, redact, and cap upstream Gemini errors & exceptions in GitHub comments
      const sanitizedSample = sanitizePublicErrorMessage(
        'Line1\nBearer tok_abc.123\r\nAIzaSySecretKey1234567890\tghp_secretToken1234567890\n' + 'Z'.repeat(400),
        120,
      );
      assert(
        sanitizedSample.length <= 120,
        `sanitizePublicErrorMessage caps output <= 120 chars (got ${sanitizedSample.length})`,
      );
      assert(sanitizedSample.endsWith('…'), 'sanitizePublicErrorMessage appends ellipsis on truncation');
      assert(!/[\r\n\t]/.test(sanitizedSample), 'sanitizePublicErrorMessage collapses control chars and newlines');
      assert(!sanitizedSample.includes('tok_abc.123'), 'sanitizePublicErrorMessage redacts Bearer tokens');
      assert(!sanitizedSample.includes('AIzaSySecretKey1234567890'), 'sanitizePublicErrorMessage redacts AIza keys');
      assert(!sanitizedSample.includes('ghp_secretToken1234567890'), 'sanitizePublicErrorMessage redacts ghp_ tokens');
      assert(sanitizedSample.includes('[REDACTED]'), 'sanitizePublicErrorMessage inserts [REDACTED] marker');

      const rawUpstreamBody =
        'Upstream failure:\nAuthorization: Bearer super_secret_bearer_token_999\n' +
        'Key: AIzaSyLeakedGeminiKey9876543210\n' +
        'PAT: ghp_LeakedGithubPat1234567890abcdef\n' +
        'Trace: ' +
        'X'.repeat(600);

      const prevConsoleError = console.error;
      const loggedErrors = [];
      console.error = (...args) => loggedErrors.push(args.map(String).join(' '));
      commentBodies = [];
      const prevErrorFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const target = String(url);
        if (target.startsWith('https://generativelanguage.googleapis.com/')) {
          return new Response(rawUpstreamBody, {
            status: 502,
            headers: { 'content-type': 'text/plain' },
          });
        }
        return prevErrorFetch(url, init);
      };
      try {
        const failRes = await executeWorkerWorkflow(webhookPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
          GEMINI_MODEL: 'gemini-2.5-flash',
        });
        assert(failRes.status === 'ERROR', 'Upstream 502 Gemini error returns ERROR');
        assert(commentBodies.length === 1, 'Upstream 502 posts 1 sanitized GitHub comment');
        const postedBody = JSON.parse(commentBodies[0]).body;
        assert(postedBody.includes('Gemini API call failed (502):'), 'Posted comment preserves HTTP 502 status code');
        assert(postedBody.includes('[REDACTED]'), 'Posted comment redacts sensitive tokens');
        assert(postedBody.endsWith('…'), 'Posted comment truncates oversized upstream error body');
        assert(postedBody.length < 320, `Posted comment stays compact (got ${postedBody.length} chars)`);
        assert(!postedBody.includes('super_secret_bearer_token_999'), 'Posted comment never leaks Bearer token');
        assert(!postedBody.includes('AIzaSyLeakedGeminiKey9876543210'), 'Posted comment never leaks AIza key');
        assert(!postedBody.includes('ghp_LeakedGithubPat1234567890abcdef'), 'Posted comment never leaks ghp_ token');
        assert(
          !postedBody.includes('X'.repeat(300)),
          'Posted comment never dumps full multi-hundred-char upstream body',
        );
        assert(
          loggedErrors.some((entry) => entry.includes('super_secret_bearer_token_999') && entry.includes('(502)')),
          'Full upstream error details are logged server-side via console.error',
        );

        // Exception catch branch also sanitizes tokens & newlines
        commentBodies = [];
        globalThis.fetch = async (url, init) => {
          const target = String(url);
          if (target.startsWith('https://generativelanguage.googleapis.com/')) {
            throw new Error('Network crash\nwith github_pat_1234567890abcdef1234567890\n' + 'Y'.repeat(400));
          }
          return prevErrorFetch(url, init);
        };
        const catchRes = await executeWorkerWorkflow(webhookPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
          GEMINI_MODEL: 'gemini-2.5-flash',
        });
        assert(catchRes.status === 'ERROR', 'Thrown Gemini fetch exception returns ERROR');
        assert(commentBodies.length === 1, 'Thrown exception posts 1 sanitized GitHub comment');
        const catchBody = JSON.parse(commentBodies[0]).body;
        assert(catchBody.includes('Gemini Bridge Execution Exception:'), 'Exception comment keeps heading');
        assert(catchBody.includes('[REDACTED]'), 'Exception comment redacts github_pat_ token');
        assert(
          !catchBody.includes('github_pat_1234567890abcdef1234567890'),
          'Exception comment never leaks github_pat_',
        );
        assert(!catchBody.includes('\n'), 'Exception comment collapses raw newlines');
        assert(catchBody.endsWith('…'), 'Exception comment caps oversized error messages');

        // mixResult.errorMessage (non-401/403 tarball failure) sanitizes tokens, newlines, and length
        commentBodies = [];
        loggedErrors.length = 0;
        const rawTarballErrorBody =
          'Tarball proxy error\nAuthorization: Bearer mix_secret_bearer_token_555\n' +
          'PAT: ghp_MixLeakedGithubPat1234567890abcd\n' +
          'Detail: ' +
          'M'.repeat(400);
        globalThis.fetch = async (url, init) => {
          const target = String(url);
          if (target.includes('/tarball/')) {
            return new Response(rawTarballErrorBody, {
              status: 500,
              statusText: 'Internal Server Error',
            });
          }
          return prevErrorFetch(url, init);
        };
        const mixFailRes = await executeWorkerWorkflow(webhookPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
          GEMINI_MODEL: 'gemini-2.5-flash',
        });
        assert(mixFailRes.status === 'ERROR', 'Tarball 500 failure returns ERROR');
        assert(commentBodies.length === 1, 'Tarball 500 failure posts 1 sanitized GitHub comment');
        const mixFailBody = JSON.parse(commentBodies[0]).body;
        assert(mixFailBody.includes('Failed to mix repository context:'), 'Mix error comment keeps prefix');
        assert(mixFailBody.includes('[REDACTED]'), 'Mix error comment redacts sensitive tokens');
        assert(!mixFailBody.includes('mix_secret_bearer_token_555'), 'Mix error comment never leaks Bearer token');
        assert(
          !mixFailBody.includes('ghp_MixLeakedGithubPat1234567890abcd'),
          'Mix error comment never leaks ghp_ token',
        );
        assert(!mixFailBody.includes('\n'), 'Mix error comment collapses raw newlines');
        assert(mixFailBody.endsWith('…'), 'Mix error comment caps oversized error messages');
        assert(mixFailBody.length < 340, `Mix error comment stays compact (got ${mixFailBody.length} chars)`);
        assert(
          loggedErrors.some((entry) => entry.includes('mix_secret_bearer_token_555')),
          'Raw mix failure details are retained in server-side console.error',
        );

        // Non-committed patchResponse.errorMessage sanitizes tokens, newlines, and length
        commentBodies = [];
        loggedErrors.length = 0;
        const rawCommitErrorBody =
          'GraphQL commit failure\nAuthorization: Bearer patch_secret_bearer_token_777\n' +
          'PAT: ghp_PatchLeakedGithubPat1234567890ab\n' +
          'Trace: ' +
          'P'.repeat(400);
        globalThis.fetch = async (url, init) => {
          const target = String(url);
          if (
            target === 'https://api.github.com/graphql' &&
            String(init?.body || '').includes('createCommitOnBranch')
          ) {
            return new Response(rawCommitErrorBody, {
              status: 500,
              statusText: 'Internal Server Error',
            });
          }
          return prevErrorFetch(url, init);
        };
        const patchFailRes = await executeWorkerWorkflow(webhookPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
          GEMINI_MODEL: 'gemini-2.5-flash',
        });
        assert(patchFailRes.status === 'ERROR', 'Non-committed patch failure returns ERROR');
        assert(commentBodies.length === 1, 'Non-committed patch failure posts 1 sanitized GitHub comment');
        const patchFailBody = JSON.parse(commentBodies[0]).body;
        const patchFailLines = patchFailBody.split('\n');
        assert(
          patchFailLines[0] === '⚠️ **Gemini Bridge Patch Result:** ERROR',
          'Patch error comment keeps status header',
        );
        assert(patchFailLines.length === 2, 'Patch error detail collapses raw newlines into a single line');
        assert(patchFailLines[1].includes('[REDACTED]'), 'Patch error comment redacts sensitive tokens');
        assert(
          !patchFailBody.includes('patch_secret_bearer_token_777'),
          'Patch error comment never leaks Bearer token',
        );
        assert(
          !patchFailBody.includes('ghp_PatchLeakedGithubPat1234567890ab'),
          'Patch error comment never leaks ghp_ token',
        );
        assert(patchFailLines[1].endsWith('…'), 'Patch error comment caps oversized error messages');
        assert(
          patchFailLines[1].length <= 240,
          `Patch error detail stays <= 240 chars (got ${patchFailLines[1].length})`,
        );
        assert(
          loggedErrors.some((entry) => entry.includes('patch_secret_bearer_token_777')),
          'Raw patch failure details are retained in server-side console.error',
        );
      } finally {
        globalThis.fetch = prevErrorFetch;
        console.error = prevConsoleError;
      }

      // 21. PR issue_comment branch resolution (SSRF-safe /pulls/{number}, fork-PR & closed-PR guards)
      {
        const prCommentPayload = {
          action: 'created',
          repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
          issue: {
            number: 77,
            comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/77/comments',
            pull_request: {
              url: 'https://evil.example/ssrf-trap/pulls/77',
              html_url: 'https://github.com/sikanda/test-repo/pull/77',
            },
          },
          comment: {
            body: '@gemini update x to 2',
            author_association: 'OWNER',
          },
        };

        let prLookupUrls = [];
        let tarballUrls = [];
        let graphqlBodies = [];
        let prGeminiCalls = 0;
        let prComments = [];

        const installPrFetchMock = (prResponseFactory) => {
          prLookupUrls = [];
          tarballUrls = [];
          graphqlBodies = [];
          prGeminiCalls = 0;
          prComments = [];
          globalThis.fetch = async (url, init) => {
            const target = String(url);
            if (target.includes('evil.example')) {
              throw new Error(`SSRF regression: attempted fetch to untrusted payload URL ${target}`);
            }
            if (target === 'https://api.github.com/repos/sikanda/test-repo/pulls/77') {
              prLookupUrls.push(target);
              return prResponseFactory();
            }
            if (target.includes('/tarball/')) {
              tarballUrls.push(target);
              return new Response(tarGz, {
                status: 200,
                headers: { 'content-type': 'application/gzip' },
              });
            }
            if (target.startsWith('https://generativelanguage.googleapis.com/')) {
              prGeminiCalls++;
              return new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            text: JSON.stringify({
                              commitMessage: 'feat: update x on pr branch',
                              patches: [
                                {
                                  path: 'src/app.ts',
                                  action: 'modify',
                                  blocks: [{ search: 'export const x = 1;', replace: 'export const x = 2;' }],
                                },
                              ],
                            }),
                          },
                        ],
                      },
                    },
                  ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            if (target === 'https://api.github.com/graphql') {
              const bodyStr = String(init?.body || '');
              graphqlBodies.push(bodyStr);
              return new Response(
                JSON.stringify({
                  data: {
                    repository: {
                      id: 'R_1',
                      defaultBranchRef: { name: 'main' },
                      ref: { name: 'refs/heads/feature/pr-branch', target: { oid: HEAD_OID } },
                      f0: { text: 'export const x = 1;\n', isTruncated: false, byteSize: 20 },
                    },
                    createCommitOnBranch: {
                      commit: {
                        oid: NEW_OID,
                        url: 'https://github.com/sikanda/test-repo/commit/next',
                        messageHeadline: 'feat: update x on pr branch',
                      },
                    },
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            if (target.endsWith('/comments')) {
              prComments.push(String(init?.body || ''));
              return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
            }
            throw new Error(`Unexpected fetch URL in PR test: ${target}`);
          };
        };

        // 21a. Open same-repo PR routes mix & commit to PR head.ref (not main) and ignores payload.issue.pull_request.url
        installPrFetchMock(
          () =>
            new Response(
              JSON.stringify({
                state: 'open',
                head: { ref: 'feature/pr-branch', repo: { full_name: 'sikanda/test-repo' } },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const openPrRes = await executeWorkerWorkflow(prCommentPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
        });
        assert(
          openPrRes.status === 'SUCCESS',
          `issue_comment on open same-repo PR succeeds (${openPrRes.message || ''})`,
        );
        assert(
          prLookupUrls.length === 1 && prLookupUrls[0] === 'https://api.github.com/repos/sikanda/test-repo/pulls/77',
          'PR lookup calls strictly constructed https://api.github.com/repos/{owner}/{repo}/pulls/{number}',
        );
        assert(
          tarballUrls.length === 1 && tarballUrls[0].endsWith('/tarball/feature%2Fpr-branch'),
          'Open PR issue_comment mixes PR head.ref (feature/pr-branch), not main',
        );
        assert(
          graphqlBodies.some((b) => b.includes('feature/pr-branch')) &&
            !graphqlBodies.some((b) => b.includes('"branchName":"main"')),
          'Open PR issue_comment commits to PR head.ref (feature/pr-branch), not main',
        );

        // 21b. Fork PR refuses cleanly without touching main or calling Gemini
        installPrFetchMock(
          () =>
            new Response(
              JSON.stringify({
                state: 'open',
                head: { ref: 'patch-1', repo: { full_name: 'forker/test-repo' } },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const forkPrRes = await executeWorkerWorkflow(prCommentPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
        });
        assert(forkPrRes.status === 'ERROR', 'Fork PR issue_comment returns ERROR');
        assert(/fork pr/i.test(forkPrRes.message || ''), 'Fork PR issue_comment clearly reports fork PR restriction');
        assert(
          tarballUrls.length === 0 && prGeminiCalls === 0 && graphqlBodies.length === 0,
          'Fork PR makes 0 tarball, Gemini, or GraphQL commit calls',
        );
        assert(
          prComments.length === 1 && /fork pr/i.test(prComments[0]),
          'Fork PR posts refusal comment back to GitHub',
        );

        // 21c. Closed PR refuses cleanly without committing
        installPrFetchMock(
          () =>
            new Response(
              JSON.stringify({
                state: 'closed',
                head: { ref: 'feature/pr-branch', repo: { full_name: 'sikanda/test-repo' } },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const closedPrRes = await executeWorkerWorkflow(prCommentPayload, {
          ...TEST_ENV,
          GEMINI_API_KEY: 'gem-secret-key',
        });
        assert(closedPrRes.status === 'ERROR', 'Closed PR issue_comment returns ERROR');
        assert(/not open/i.test(closedPrRes.message || ''), 'Closed PR issue_comment reports PR is not open');
        assert(
          tarballUrls.length === 0 && prGeminiCalls === 0 && graphqlBodies.length === 0,
          'Closed PR makes 0 tarball, Gemini, or GraphQL commit calls',
        );
        assert(
          prComments.length === 1 && /not open/i.test(prComments[0]),
          'Closed PR posts refusal comment back to GitHub',
        );

        // 21d. PR lookup 404/500 fails cleanly without falling back to main
        for (const errStatus of [404, 500]) {
          installPrFetchMock(
            () =>
              new Response(JSON.stringify({ message: `HTTP ${errStatus} failure` }), {
                status: errStatus,
                headers: { 'content-type': 'application/json' },
              }),
          );
          const lookupFailRes = await executeWorkerWorkflow(prCommentPayload, {
            ...TEST_ENV,
            GEMINI_API_KEY: 'gem-secret-key',
          });
          assert(lookupFailRes.status === 'ERROR', `PR lookup HTTP ${errStatus} returns ERROR`);
          assert(
            (lookupFailRes.message || '').includes(`HTTP ${errStatus}`),
            `PR lookup HTTP ${errStatus} preserves HTTP status in error message`,
          );
          assert(
            tarballUrls.length === 0 && prGeminiCalls === 0 && graphqlBodies.length === 0,
            `PR lookup HTTP ${errStatus} never falls back to main or calls Gemini`,
          );
          assert(prComments.length === 1, `PR lookup HTTP ${errStatus} posts error comment back to GitHub`);
        }
      }
    } finally {
      globalThis.fetch = savedFetch;
    }
  }
}

console.log(`\n🎉 Stufe III Test abgeschlossen: ${passCount}/${totalCount} Assertions bestanden!`);
