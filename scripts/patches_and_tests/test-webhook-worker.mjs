import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const WORKER_DIST = path.join(ROOT_DIR, 'packages/edge-worker/dist/worker.mjs');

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
  GITHUB_TOKEN: 'fake-gh-token'
};
// Without a token executeWorkerWorkflow returns immediately instead of hitting GitHub/Gemini.
const TEST_ENV_NO_TOKEN = { ...TEST_ENV, GITHUB_TOKEN: '', GITHUB_PAT: '' };

// Helper to compute HMAC-SHA256 signature
async function computeSignature(payloadString, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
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
      'x-hub-signature-256': signature
    },
    body: payload
  });
  return worker.fetch(req, env, ctx);
}

function createDeferredCtx() {
  const scheduled = [];
  return {
    ctx: { waitUntil: (promise) => { scheduled.push(promise); } },
    settle: async () => { await Promise.allSettled(scheduled); }
  };
}

function associationPayload(authorAssociation) {
  const payload = {
    action: 'created',
    repository: { full_name: 'sikanda/test-repo', default_branch: 'main' },
    issue: { number: 202, comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/202/comments' },
    comment: { body: '@gemini please patch authentication handler to use bcrypt' }
  };
  if (authorAssociation !== undefined) {
    payload.comment.author_association = authorAssociation;
  }
  return payload;
}

// 2. Test HMAC computation helper
const testBody = JSON.stringify({ action: 'created', comment: { body: 'Hello world' } });
const validSignature = await computeSignature(testBody, TEST_SECRET);
assert(validSignature.startsWith('sha256=') && validSignature.length === 71, 'HMAC-SHA256 signature format matches GitHub specification (71 chars)');

// 3. Test CORS Preflight OPTIONS /api/webhook/github
{
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'OPTIONS',
    headers: { 'Origin': 'https://github.com' }
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 204, 'OPTIONS /api/webhook/github returns 204 No Content for CORS preflight');
  assert(res.headers.get('Access-Control-Allow-Origin') === '*', 'CORS Allow-Origin is *');
}

// 4. Test Invalid HTTP Method (GET instead of POST)
{
  const req = new Request('https://worker.local/api/webhook/github', { method: 'GET' });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 405, 'GET /api/webhook/github returns 405 Method Not Allowed');
}

// 5. Test Missing Signature Header (Security Guardrail)
{
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: testBody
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
      'x-hub-signature-256': wrongSignature
    },
    body: testBody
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
      'x-hub-signature-256': validSignature
    },
    body: testBody + 'tampered'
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
      'x-hub-signature-256': malformedSig
    },
    body: malformed
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert(res.status === 400, 'POST with malformed JSON body returns 400 Bad Request');
}

// 9. Test Valid Signature without @gemini Trigger
{
  const nonGeminiPayload = JSON.stringify({
    action: 'created',
    issue: { number: 42, comments_url: 'https://api.github.com/repos/owner/repo/issues/42/comments' },
    comment: { body: 'Just a regular developer comment without mentioning the bot' }
  });
  const sig = await computeSignature(nonGeminiPayload, TEST_SECRET);
  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': sig
    },
    body: nonGeminiPayload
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
    issue: { number: 101, comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/101/comments' },
    comment: { body: '@gemini please patch authentication handler to use bcrypt', author_association: 'OWNER' }
  });
  const sig = await computeSignature(geminiPayload, TEST_SECRET);

  let waitUntilInvoked = false;
  let scheduledPromise = null;
  const mockCtx = {
    waitUntil: (p) => {
      waitUntilInvoked = true;
      scheduledPromise = p;
    }
  };

  const req = new Request('https://worker.local/api/webhook/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-signature-256': sig
    },
    body: geminiPayload
  });

  const res = await worker.fetch(req, TEST_ENV, mockCtx);
  assert(res.status === 202, 'POST with valid @gemini webhook immediately returns HTTP 202 Accepted');
  const data = await res.json();
  assert(data.status === 'ACCEPTED', 'Response status is ACCEPTED');
  assert(data.message?.includes('execution scheduled'), 'Response message confirms execution scheduled');
  assert(waitUntilInvoked === true, 'P1 Invariant: Worker calls ctx.waitUntil() to decouple background execution from 10s webhook response');
  assert(scheduledPromise instanceof Promise, 'Background workflow task is a valid Promise');
}

// 11. Test Missing/Empty author_association (fail-closed when GitHub omits or blanks the field)
for (const [label, value] of [['missing', undefined], ['empty', '']]) {
  const { ctx, settle } = createDeferredCtx();
  const res = await postSignedWebhook(associationPayload(value), { env: TEST_ENV_NO_TOKEN, ctx });
  assert(res.status === 200, `POST with @gemini and ${label} author_association returns 200 OK`);
  const data = await res.json();
  assert(data.status === 'IGNORED', `${label} author_association fails closed (IGNORED)`);
  assert(
    typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
    `${label} author_association response message cites the association guard`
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
    `author_association "${association}" response message cites the association guard`
  );
}

// 15. Test allowed author_association (OWNER)
{
  const { ctx, settle } = createDeferredCtx();
  const res = await postSignedWebhook(associationPayload('OWNER'), { env: TEST_ENV_NO_TOKEN, ctx });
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
      author_association: 'NONE'
    }
  };
  const res = await postSignedWebhook(prPayload);
  assert(res.status === 200, 'POST pull_request with author_association "NONE" returns 200 OK');
  const data = await res.json();
  assert(data.status === 'IGNORED', 'pull_request with author_association "NONE" is ignored');
  assert(
    typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
    'pull_request author_association "NONE" response message cites the association guard'
  );
}

// 17. Test comments_url origin & path lock (SSRF / Bearer token exfiltration guard)
{
  const require = createRequire(import.meta.url);
  const esbuild = require(path.join(ROOT_DIR, 'packages/edge-worker/node_modules/esbuild'));
  const whBuild = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, 'packages/edge-worker/src/modules/webhookHandler.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node'
  });
  const whUrl = `data:text/javascript;base64,${Buffer.from(whBuild.outputFiles[0].text).toString('base64')}`;
  const { handleGithubWebhookRequest, postGithubComment, resolveSafeGithubCommentsUrl, executeWorkerWorkflow } = await import(whUrl);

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
      'https://api.github.com/repos/sikanda/test-repo/issues/1/comments?foo=bar'
    ];
    for (const badUrl of badUrls) {
      const ok = await postGithubComment(badUrl, 'hi', 'ghp_super_secret');
      assert(ok === false, `postGithubComment rejects disallowed URL: ${badUrl}`);
    }
    assert(fetchCalled === 0, 'postGithubComment never calls fetch for disallowed comments_url');

    const crossRepo = resolveSafeGithubCommentsUrl(
      { issue: { number: 1, comments_url: 'https://api.github.com/repos/other/repo/issues/1/comments' } },
      'sikanda/test-repo'
    );
    assert(crossRepo === null, 'resolveSafeGithubCommentsUrl rejects cross-repo comments_url');

    const validUrl = 'https://api.github.com/repos/sikanda/test-repo/issues/1/comments';
    const resolved = resolveSafeGithubCommentsUrl(
      { issue: { number: 1, comments_url: validUrl } },
      'sikanda/test-repo'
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
        'x-hub-signature-256': sig
      },
      body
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
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/301/comments'
        },
        comment: {
          body: '@gemini run arbitrary change'
          // author_association intentionally omitted
        }
      },
      { ctx: { waitUntil: () => { scheduled = true; } } }
    );
    assert(res.status === 200, 'issue_comment without comment.author_association on OWNER issue returns 200 OK');
    const data = await res.json();
    assert(data.status === 'IGNORED', 'unassociated comment on OWNER issue does not inherit OWNER (IGNORED)');
    assert(
      typeof data.message === 'string' && data.message.toLowerCase().includes('association'),
      'unassociated comment on OWNER issue cites sender association rejection'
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
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/302/comments'
        },
        comment: {
          body: '',
          author_association: 'OWNER'
        }
      },
      { ctx: { waitUntil: () => { scheduled = true; } } }
    );
    assert(res.status === 200, 'issue_comment with empty comment.body on @gemini issue returns 200 OK');
    const data = await res.json();
    assert(data.status === 'IGNORED', 'empty comment.body does not fall through to issue.body (IGNORED)');
    assert(
      typeof data.message === 'string' && data.message.includes('No @gemini trigger'),
      'empty comment.body reports absence of @gemini trigger'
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
          comments_url: 'https://api.github.com/repos/sikanda/test-repo/issues/303/comments'
        }
      },
      { env: TEST_ENV_NO_TOKEN, ctx }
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
        ])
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
        return new Response(tarGz, { status: 200, headers: { 'content-type': 'application/gzip' } });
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
          { status: 200, headers: { 'content-type': 'application/json' } }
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
                f0: { text: 'export const x = 1;\n', isTruncated: false, byteSize: 20 },
              },
              createCommitOnBranch: {
                commit: { oid: NEW_OID, url: 'https://github.com/sikanda/test-repo/commit/next', messageHeadline: 'feat: set x to 2' },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (target.endsWith('/comments')) {
        commentBodies.push(String(init?.body || ''));
        return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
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
      assert(invalidRes.message === 'Invalid GEMINI_MODEL configuration', 'Invalid GEMINI_MODEL reports explicit configuration error');
      assert(geminiUrls.length === 0 && tarballCalls === 0, 'Invalid GEMINI_MODEL never calls Gemini or GitHub tarball');
      assert(commentBodies.length === 1 && commentBodies[0].includes('Invalid GEMINI_MODEL configuration'), 'Invalid GEMINI_MODEL posts comment back to GitHub');

      // 19b. Custom env.GEMINI_MODEL override hits /models/<custom-model>:generateContent with x-goog-api-key header
      geminiUrls = [];
      geminiHeaders = [];
      tarballCalls = 0;
      const customRes = await executeWorkerWorkflow(webhookPayload, {
        ...TEST_ENV,
        GEMINI_API_KEY: 'gem-secret-key',
        GEMINI_MODEL: 'gemini-2.5-pro',
      });
      assert(customRes.status === 'SUCCESS', `Custom GEMINI_MODEL workflow succeeds (got ${customRes.status}: ${customRes.message || ''})`);
      assert(geminiUrls.length === 1, 'Custom GEMINI_MODEL calls Gemini once');
      assert(
        geminiUrls[0] === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        'Custom GEMINI_MODEL targets /models/gemini-2.5-pro:generateContent'
      );
      assert(!geminiUrls[0].includes('?key='), 'Custom GEMINI_MODEL URL never embeds ?key=');
      assert(geminiHeaders[0]['x-goog-api-key'] === 'gem-secret-key', 'Custom GEMINI_MODEL sends x-goog-api-key header');

      // 19c. Empty/unset GEMINI_MODEL defaults to gemini-2.0-flash with x-goog-api-key header
      geminiUrls = [];
      geminiHeaders = [];
      const defaultRes = await executeWorkerWorkflow(webhookPayload, {
        ...TEST_ENV,
        GEMINI_API_KEY: 'gem-secret-key',
        GEMINI_MODEL: '   ',
      });
      assert(defaultRes.status === 'SUCCESS', 'Whitespace/unset GEMINI_MODEL defaults cleanly and succeeds');
      assert(
        geminiUrls[0] === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
        'Default GEMINI_MODEL targets /models/gemini-2.0-flash:generateContent'
      );
      assert(!geminiUrls[0].includes('?key='), 'Default GEMINI_MODEL URL never embeds ?key=');
      assert(geminiHeaders[0]['x-goog-api-key'] === 'gem-secret-key', 'Default GEMINI_MODEL sends x-goog-api-key header');
    } finally {
      globalThis.fetch = savedFetch;
    }
  }
}

console.log(`\n🎉 Stufe III Test abgeschlossen: ${passCount}/${totalCount} Assertions bestanden!`);
