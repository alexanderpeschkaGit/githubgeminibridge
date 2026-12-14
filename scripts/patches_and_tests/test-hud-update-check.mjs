/**
 * Regression: the HUD must be able to detect a published userscript update via
 * GitHub Release assets without cache-busting query strings or no-cache headers,
 * using ETag / If-None-Match (304 Not Modified) conditional checks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureBuiltBundle, resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

const entry = path.join(ROOT, 'packages/userscript-hud/src/services/updateChecker.ts');
const build = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`;
const {
  parseUserscriptVersion,
  compareVersions,
  buildUpdateUrl,
  evaluateUpdateState,
  fetchLatestScriptVersion,
  getCachedLatestVersion,
  getCachedUpdateEtag,
  SCRIPT_RELEASE_BASE_URL,
  SCRIPT_SOURCE_URL,
} = await import(moduleUrl);

// ---------------------------------------------------------------------------
// 1. Metadata parsing
// ---------------------------------------------------------------------------
const sample = `// ==UserScript==
// @name         Gemini Git Bridge & Shadow-DOM HUD
// @version      0.80.1
// @updateURL    https://example.test/gemini-bridge.user.js
// ==/UserScript==
console.log('body');`;

assert.equal(parseUserscriptVersion(sample), '0.80.1');
assert.equal(parseUserscriptVersion(sample.replace(/\r?\n/g, '\r\n')), '0.80.1');
assert.equal(parseUserscriptVersion('// ==UserScript==\n// @name x\n// ==/UserScript=='), '');
assert.equal(parseUserscriptVersion('plain text mentioning @version 9.9.9'), '');
assert.equal(parseUserscriptVersion(''), '');

// ---------------------------------------------------------------------------
// 2. Numeric ordering (string comparison would order 0.80.0 > 0.80.1 incorrectly)
// ---------------------------------------------------------------------------
assert.equal(compareVersions('0.80.1', '0.80.0'), 1);
assert.equal(compareVersions('0.80.0', '0.80.1'), -1);
assert.equal(compareVersions('0.80.1', '0.80.1'), 0);
assert.equal(compareVersions('0.81.0', '0.80.99'), 1);
assert.equal(compareVersions('0.80', '0.80.0'), 0);
assert.equal(compareVersions('  0.80.1 ', '0.80.1'), 0);

// ---------------------------------------------------------------------------
// 2b. An unknown running version must never fake an update
// ---------------------------------------------------------------------------
assert.deepEqual(evaluateUpdateState('0.80.0', '0.80.1'), {
  currentVersion: '0.80.0',
  latestVersion: '0.80.1',
  hasUpdate: true,
});
assert.equal(evaluateUpdateState('0.80.1', '0.80.1').hasUpdate, false);
assert.equal(evaluateUpdateState('0.80.2', '0.80.1').hasUpdate, false);
assert.equal(evaluateUpdateState('', '0.80.1').hasUpdate, false, 'unknown version is not an update');
assert.deepEqual(evaluateUpdateState(' 0.80.0 ', ' 0.80.1 '), {
  currentVersion: '0.80.0',
  latestVersion: '0.80.1',
  hasUpdate: true,
});

// Legacy v2.x to v0.80.x / v1.x canonical release transition must trigger an update
assert.deepEqual(evaluateUpdateState('2.0.26', '0.80.1'), {
  currentVersion: '2.0.26',
  latestVersion: '0.80.1',
  hasUpdate: true,
});
assert.deepEqual(evaluateUpdateState('2.0.0', '0.80.1'), {
  currentVersion: '2.0.0',
  latestVersion: '0.80.1',
  hasUpdate: true,
});
assert.deepEqual(evaluateUpdateState('2.0.26', '1.0.0'), {
  currentVersion: '2.0.26',
  latestVersion: '1.0.0',
  hasUpdate: true,
});
assert.deepEqual(evaluateUpdateState('0.80.49', '1.0.0'), {
  currentVersion: '0.80.49',
  latestVersion: '1.0.0',
  hasUpdate: true,
});
assert.equal(evaluateUpdateState('2.0.26', '2.0.26').hasUpdate, false);

// ---------------------------------------------------------------------------
// 3. Update URL targets GitHub Release assets (never raw.githubusercontent.com)
// ---------------------------------------------------------------------------
ensureBuiltBundle(ROOT, 'gemini-bridge.user.js', 'packages/userscript-hud/scripts/build-userscript.mjs');
const rootBundle = fs.readFileSync(path.join(ROOT, 'gemini-bridge.user.js'), 'utf8');
const { readSharedVersion } = await import(pathToFileURL(path.join(ROOT, 'scripts/bump-version.mjs')).href);
const sharedVersion = readSharedVersion(ROOT);
const bannerUpdateUrl = (rootBundle.match(/^\/\/ @updateURL\s+(\S+)$/m) || [])[1];
const bannerDownloadUrl = (rootBundle.match(/^\/\/ @downloadURL\s+(\S+)$/m) || [])[1];

assert.equal(
  SCRIPT_RELEASE_BASE_URL,
  'https://github.com/alexanderpeschkaGit/githubgeminibridge/releases',
);
assert.equal(
  SCRIPT_SOURCE_URL,
  'https://github.com/alexanderpeschkaGit/githubgeminibridge/releases/latest/download/gemini-bridge.user.js',
);
assert.equal(bannerUpdateUrl, SCRIPT_SOURCE_URL);
assert.equal(bannerDownloadUrl, SCRIPT_SOURCE_URL);
assert.equal(
  buildUpdateUrl('0.80.1'),
  `${SCRIPT_RELEASE_BASE_URL}/download/v0.80.1/gemini-bridge.user.js`,
);
assert.equal(
  buildUpdateUrl('v3.5.6'),
  `${SCRIPT_RELEASE_BASE_URL}/download/v3.5.6/gemini-bridge.user.js`,
);
assert.equal(buildUpdateUrl(''), SCRIPT_SOURCE_URL);
assert.equal(buildUpdateUrl('not-a-semver'), SCRIPT_SOURCE_URL);
const TEST_SHA = '0123456789abcdef0123456789abcdef01234567';
assert.equal(
  buildUpdateUrl('3.2.0', TEST_SHA),
  `${SCRIPT_RELEASE_BASE_URL}/download/v3.2.0/gemini-bridge.user.js`,
);

// ---------------------------------------------------------------------------
// 4. The shipped bundle is a valid GitHub Release update source
// ---------------------------------------------------------------------------
assert.equal(parseUserscriptVersion(rootBundle), sharedVersion);
assert.match(
  rootBundle,
  /^\/\/ @downloadURL\s+https:\/\/github\.com\/alexanderpeschkaGit\/githubgeminibridge\/releases\/latest\/download\/gemini-bridge\.user\.js$/m,
);
assert.match(rootBundle, /^\/\/ @connect\s+github\.com$/m);
assert.match(rootBundle, /^\/\/ @connect\s+objects\.githubusercontent\.com$/m);
assert.match(rootBundle, /^\/\/ @connect\s+release-assets\.githubusercontent\.com$/m);
assert.doesNotMatch(rootBundle, /^\/\/ @connect\s+raw\.githubusercontent\.com$/m);
assert.ok(compareVersions(sharedVersion, '0.80.0') > 0, 'release version must advance beyond 0.80.0');

// ---------------------------------------------------------------------------
// 5. ETag / If-None-Match (304) conditional requests with zero ?t= or no-cache busting
// ---------------------------------------------------------------------------
{
  const backing = new Map();
  const prevGmGet = globalThis.GM_getValue;
  const prevGmSet = globalThis.GM_setValue;
  const prevGmXhr = globalThis.GM_xmlhttpRequest;
  const prevFetch = globalThis.fetch;

  globalThis.GM_getValue = (key, def) => (backing.has(key) ? backing.get(key) : def);
  globalThis.GM_setValue = (key, val) => {
    backing.set(key, val);
  };

  try {
    // 5a. GM_xmlhttpRequest path: 200 stores ETag, subsequent poll sends If-None-Match and handles 304
    const gmRequests = [];
    globalThis.GM_xmlhttpRequest = (opts) => {
      gmRequests.push(opts);
      const inm = opts.headers?.['If-None-Match'];
      if (!inm) {
        opts.onload({
          status: 200,
          statusText: 'OK',
          responseText: '// ==UserScript==\n// @version 3.6.0\n// ==/UserScript==\n',
          responseHeaders: 'Content-Type: text/javascript\r\nETag: "rel-360"\r\n',
        });
        return;
      }
      if (inm === '"rel-360"') {
        opts.onload({
          status: 304,
          statusText: 'Not Modified',
          responseText: '',
          responseHeaders: 'ETag: "rel-360"\r\n',
        });
        return;
      }
      opts.onload({
        status: 200,
        statusText: 'OK',
        responseText: '// ==UserScript==\n// @version 3.6.1\n// ==/UserScript==\n',
        responseHeaders: 'ETag: "rel-361"\r\n',
      });
    };

    const v1 = await fetchLatestScriptVersion();
    assert.equal(v1, '3.6.0');
    assert.equal(getCachedLatestVersion(), '3.6.0');
    assert.equal(getCachedUpdateEtag(), '"rel-360"');
    assert.equal(gmRequests[0].url, SCRIPT_SOURCE_URL, 'must never append ?t= cache-buster');
    assert.equal(gmRequests[0].headers?.['Cache-Control'], undefined, 'must not send Cache-Control: no-cache');
    assert.equal(gmRequests[0].headers?.Pragma, undefined, 'must not send Pragma: no-cache');
    assert.equal(gmRequests[0].headers?.['If-None-Match'], undefined);

    const v2 = await fetchLatestScriptVersion();
    assert.equal(v2, '3.6.0', '304 Not Modified must return cached version');
    assert.equal(gmRequests[1].url, SCRIPT_SOURCE_URL);
    assert.equal(gmRequests[1].headers?.['If-None-Match'], '"rel-360"');
    assert.equal(gmRequests[1].headers?.['Cache-Control'], undefined);

    // 5b. fetch fallback path: 200 with new ETag updates both cached version and ETag, zero cache: 'no-store'
    delete globalThis.GM_xmlhttpRequest;
    const fetchCalls = [];
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      if (init?.headers?.['If-None-Match'] === '"rel-361"') {
        return new Response(null, { status: 304, headers: { ETag: '"rel-361"' } });
      }
      return new Response('// ==UserScript==\n// @version 3.6.1\n// ==/UserScript==\n', {
        status: 200,
        headers: { ETag: '"rel-361"' },
      });
    };

    const v3 = await fetchLatestScriptVersion();
    assert.equal(v3, '3.6.1');
    assert.equal(getCachedLatestVersion(), '3.6.1');
    assert.equal(getCachedUpdateEtag(), '"rel-361"');
    assert.equal(fetchCalls[0].url, SCRIPT_SOURCE_URL);
    assert.equal(fetchCalls[0].init?.cache, undefined, 'must not pass cache: no-store');
    assert.equal(fetchCalls[0].init?.headers?.['If-None-Match'], '"rel-360"');

    const v4 = await fetchLatestScriptVersion();
    assert.equal(v4, '3.6.1', 'fetch 304 Not Modified must return updated cached version');
    assert.equal(fetchCalls[1].init?.headers?.['If-None-Match'], '"rel-361"');
  } finally {
    if (prevGmGet === undefined) delete globalThis.GM_getValue;
    else globalThis.GM_getValue = prevGmGet;
    if (prevGmSet === undefined) delete globalThis.GM_setValue;
    else globalThis.GM_setValue = prevGmSet;
    if (prevGmXhr === undefined) delete globalThis.GM_xmlhttpRequest;
    else globalThis.GM_xmlhttpRequest = prevGmXhr;
    globalThis.fetch = prevFetch;
  }
}

console.log('✅ hud-update-check: release asset URLs, ETag/304 conditional checks, metadata parsing, and semver ordering passed.');
