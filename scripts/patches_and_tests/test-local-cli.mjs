import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { execSync, execFileSync } from 'child_process';
import { ensureBuiltBundle, resolveEsbuild } from './ts-loader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const CLI_PATH = ensureBuiltBundle(
  ROOT_DIR,
  'packages/local-cli/dist/cli.mjs',
  'packages/local-cli/scripts/build-cli.mjs',
);

console.log('=== Stufe II: Funktionaler Test des Local CLI (packages/local-cli) ===\n');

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

// 1. Test CLI Help output
try {
  const helpOut = execSync(`node "${CLI_PATH}" --help`, { encoding: 'utf-8' });
  assert(helpOut.includes('Gemini Bridge Local CLI'), 'CLI --help displays banner');
  assert(helpOut.includes('--prompt'), 'CLI --help displays --prompt option');
  assert(helpOut.includes('--skip-commit'), 'CLI --help displays --skip-commit option');
  assert(helpOut.includes('gemini-2.5-flash'), 'CLI --help displays default model gemini-2.5-flash');
  assert(!helpOut.includes('gemini-2.0-flash'), 'CLI --help no longer references deprecated gemini-2.0-flash');
} catch (e) {
  assert(false, `CLI --help failed: ${e.message}`);
}

// 2. Test CLI without arguments (exits 1 and prints usage)
try {
  execSync(`node "${CLI_PATH}"`, { encoding: 'utf-8', stdio: 'pipe' });
  assert(false, 'CLI without arguments should exit with code 1');
} catch (e) {
  assert(e.status === 1, 'CLI without arguments correctly exits with status code 1');
  assert(e.stdout.includes('Usage:'), 'CLI without arguments displays usage');
}

// 3. Test CLI with prompt but without GEMINI_API_KEY (exits 1 with clear error)
try {
  execSync(`node "${CLI_PATH}" -p "Test prompt"`, {
    encoding: 'utf-8',
    stdio: 'pipe',
    env: { ...process.env, GEMINI_API_KEY: '' },
  });
  assert(false, 'CLI without GEMINI_API_KEY should exit with code 1');
} catch (e) {
  assert(e.status === 1, 'CLI without API key exits with code 1');
  const errOutput = e.stderr || e.stdout;
  assert(errOutput.includes('GEMINI_API_KEY is not set'), 'Error message clearly indicates missing GEMINI_API_KEY');
}

// 4. Test programmatic helper functions: parseCliArgs, extractJsonFromResponse, applyPatchesInMemory, runLocalHybridTask & runCli
const { parseCliArgs, extractJsonFromResponse, applyPatchesInMemory, runLocalHybridTask, runCli } = await import(
  pathToFileURL(CLI_PATH).href
);

const parsed = parseCliArgs([
  'node',
  'cli.mjs',
  '--prompt',
  'Fix bug in auth',
  '--path',
  'src/auth.ts',
  '--path',
  'src/utils.ts',
  '--repo',
  'sikanda/bridge',
  '--branch',
  'feature/auth',
  '--model',
  'gemini-2.5-pro',
  '--skip-commit',
]);

assert(parsed.input.prompt === 'Fix bug in auth', 'parseCliArgs correctly parses --prompt');
assert(parsed.input.targetPaths?.length === 2, 'parseCliArgs collects multiple --path flags');
assert(parsed.input.repo === 'sikanda/bridge', 'parseCliArgs parses --repo');
assert(parsed.input.branch === 'feature/auth', 'parseCliArgs parses --branch');
assert(parsed.model === 'gemini-2.5-pro', 'parseCliArgs parses --model');
assert(parsed.skipCommit === true, 'parseCliArgs parses --skip-commit');

// 5. Test extractJsonFromResponse markdown stripping
const jsonRaw = '{"commitMessage":"test"}';
assert(extractJsonFromResponse(jsonRaw) === jsonRaw, 'extractJsonFromResponse passes plain JSON unchanged');

const jsonInFences = '```json\n{"commitMessage":"test in markdown"}\n```';
assert(
  extractJsonFromResponse(jsonInFences) === '{"commitMessage":"test in markdown"}',
  'extractJsonFromResponse strips ```json markdown fences',
);

const jsonInGenericFences = '```\n{"commitMessage":"generic markdown"}\n```';
assert(
  extractJsonFromResponse(jsonInGenericFences) === '{"commitMessage":"generic markdown"}',
  'extractJsonFromResponse strips generic ``` markdown fences',
);

// 6. Test In-Memory Preflight Integration in local runner (via applyPatchesInMemory)

// 6a. Hard Guardrail: Reject LLM Placeholders
const placeholderPatch = [
  {
    path: 'test.ts',
    action: 'modify',
    blocks: [
      {
        search: 'const a = 1;',
        replace: 'const a = 1;\n/' + '/ ... existing code ...\nconst b = 2;',
      },
    ],
  },
];
const placeholderResult = await applyPatchesInMemory(placeholderPatch, {
  'test.ts': 'const a = 1;',
});
assert(placeholderResult.errors.length > 0, 'In-Memory Preflight catches placeholder patterns');
assert(
  placeholderResult.errors[0].message.includes('LLM placeholder'),
  'Error specifically identifies LLM placeholder',
);

// 6b. Syntax Error Guardrail: Reject unmatched curly brackets
const syntaxErrorPatch = [
  {
    path: 'test.ts',
    action: 'modify',
    blocks: [
      {
        search: 'function test() {}',
        replace: 'function test() { const invalid = 123;',
      },
    ],
  },
];
const syntaxResult = await applyPatchesInMemory(syntaxErrorPatch, {
  'test.ts': 'function test() {}',
});
assert(syntaxResult.errors.length > 0, 'In-Memory Preflight catches unclosed syntax brackets');
assert(syntaxResult.errors[0].stage === 'OXC_SYNTAX', 'Error stage is correctly tagged as OXC_SYNTAX');

// 6c. Clean Patch Application: Valid Search/Replace with 0 errors
const validPatch = [
  {
    path: 'test.ts',
    action: 'modify',
    blocks: [
      {
        search: 'export const version = "1.0.0";',
        replace: 'export const version = "2.0.0";',
      },
    ],
  },
];
const validResult = await applyPatchesInMemory(validPatch, {
  'test.ts': 'export const version = "1.0.0";',
});
assert(validResult.errors.length === 0, 'Clean patch produces 0 preflight errors');
assert(
  validResult.additions[0].content === 'export const version = "2.0.0";',
  'Addition contains correctly patched content',
);

// 6d. Idempotency: re-applying an already-committed patch is a no-op, not a SEARCH_REPLACE failure
const alreadyAppliedPatch = [
  {
    path: 'test.ts',
    action: 'modify',
    blocks: [
      {
        search: 'export const version = "1.0.0";',
        replace: 'export const version = "2.0.0";',
      },
    ],
  },
];
const alreadyAppliedResult = await applyPatchesInMemory(alreadyAppliedPatch, {
  'test.ts': 'export const version = "2.0.0";',
});
assert(
  alreadyAppliedResult.errors.length === 0,
  'Re-applying an already-committed patch produces 0 errors (idempotent)',
);
assert(
  alreadyAppliedResult.hasEffectiveChanges === false,
  'Re-applying an already-committed patch has no effective changes',
);

// 7. Test runLocalHybridTask idempotent short-circuit & git commit failure exit fidelity
function makeGeminiFetchStub(patchPayload) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify(patchPayload) }],
          },
        },
      ],
    }),
    text: async () => JSON.stringify(patchPayload),
  });
}

function initTempGitRepo(prefix, initialContent) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
    stdio: 'pipe',
  });
  fs.writeFileSync(path.join(dir, 'sample.ts'), initialContent, 'utf-8');
  execFileSync('git', ['add', 'sample.ts'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

const origFetch = globalThis.fetch;
const prevCwd = process.cwd();
const prevApiKey = process.env.GEMINI_API_KEY;
let noopRepoDir;
let failCommitRepoDir;
try {
  // 7a. Idempotent no-op patch returns SUCCESS without invoking git commit
  noopRepoDir = initTempGitRepo('ggh-cli-noop-', 'export const version = "2.0.0";\n');
  globalThis.fetch = makeGeminiFetchStub({
    commitMessage: 'chore: idempotent version bump',
    patches: [
      {
        path: 'sample.ts',
        action: 'modify',
        blocks: [
          {
            search: 'export const version = "1.0.0";',
            replace: 'export const version = "2.0.0";',
          },
        ],
      },
    ],
  });

  const noopRes = await runLocalHybridTask(
    {
      prompt: 'Ensure version 2.0.0',
      repo: 'local/repo',
      branch: 'main',
      targetPaths: ['sample.ts'],
    },
    { cwd: noopRepoDir, apiKey: 'test-key-local-cli', skipCommit: false },
  );
  const noopCommitCount = Number(
    execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: noopRepoDir,
      stdio: 'pipe',
    })
      .toString()
      .trim(),
  );
  assert(noopRes.status === 'SUCCESS', 'Idempotent no-op patch returns status SUCCESS');
  assert(!noopRes.commitSha, 'Idempotent no-op patch does not return a new commitSha');
  assert(
    (noopRes.message || '').includes('No effective file changes needed'),
    'Idempotent no-op patch reports skipped git commit',
  );
  assert(noopCommitCount === 1, 'Idempotent no-op patch does not create an empty git commit');

  // 7b. Simulated git commit failure returns ERROR and causes runCli to exit with code 1
  failCommitRepoDir = initTempGitRepo('ggh-cli-commitfail-', 'export const version = "1.0.0";\n');
  const hookPath = path.join(failCommitRepoDir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hookPath, '#!/bin/sh\necho "simulated pre-commit failure" >&2\nexit 1\n', { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);

  globalThis.fetch = makeGeminiFetchStub({
    commitMessage: 'chore: bump to 2.0.0',
    patches: [
      {
        path: 'sample.ts',
        action: 'modify',
        blocks: [
          {
            search: 'export const version = "1.0.0";',
            replace: 'export const version = "2.0.0";',
          },
        ],
      },
    ],
  });

  const failRes = await runLocalHybridTask(
    {
      prompt: 'Bump version to 2.0.0',
      repo: 'local/repo',
      branch: 'main',
      targetPaths: ['sample.ts'],
    },
    { cwd: failCommitRepoDir, apiKey: 'test-key-local-cli', skipCommit: false },
  );
  assert(failRes.status === 'ERROR', 'Simulated git commit failure returns status ERROR (not SUCCESS)');
  assert(
    (failRes.message || '').includes('Files written to disk, but git commit failed'),
    'Simulated git commit failure preserves clear disk-written diagnostic message',
  );
  assert(
    fs.readFileSync(path.join(failCommitRepoDir, 'sample.ts'), 'utf-8').includes('"2.0.0"'),
    'Patched file remains written to disk when git commit fails',
  );

  // Reset file to 1.0.0 and verify runCli returns exit code 1 on git commit failure
  fs.writeFileSync(path.join(failCommitRepoDir, 'sample.ts'), 'export const version = "1.0.0";\n', 'utf-8');
  process.env.GEMINI_API_KEY = 'test-key-local-cli';
  process.chdir(failCommitRepoDir);
  const cliExitCode = await runCli(['node', 'cli.mjs', '-p', 'Bump version to 2.0.0', '-t', 'sample.ts']);
  assert(cliExitCode === 1, 'runCli exits with non-zero code 1 when git commit fails');
} finally {
  process.chdir(prevCwd);
  globalThis.fetch = origFetch;
  if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = prevApiKey;
  if (noopRepoDir) fs.rmSync(noopRepoDir, { recursive: true, force: true });
  if (failCommitRepoDir) fs.rmSync(failCommitRepoDir, { recursive: true, force: true });
}

// 8. Release pipeline contract: shared/version.ts SSOT & safe execFileSync git calls
{
  const buildUserscriptSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'packages/userscript-hud/scripts/build-userscript.mjs'),
    'utf-8',
  );
  assert(
    buildUserscriptSrc.includes('shared/version.ts'),
    'build-userscript.mjs reads single-source version from shared/version.ts',
  );

  const deployAllSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/deploy-all.mjs'), 'utf-8');
  assert(
    deployAllSrc.includes('execFileSync') && /\bexecFileSync\(\s*['"]git['"]/.test(deployAllSrc),
    'deploy-all.mjs executes git via execFileSync argument arrays',
  );
  assert(
    /\[\s*['"]push['"]\s*,\s*['"]origin['"]\s*,\s*currentBranch\s*,?\s*\]/.test(deployAllSrc),
    'deploy-all.mjs invokes git push with an explicit argument array',
  );
  assert(
    !/git\s+push\s+origin\s+\$\{/.test(deployAllSrc) && !/execSync\(\s*['"`]git\b/.test(deployAllSrc),
    'deploy-all.mjs does not shell-interpolate git commands via execSync',
  );
}

// 9. Narrow @google/genai SDK fallback & x-goog-api-key REST header
{
  const esbuild = resolveEsbuild(ROOT_DIR);
  const runnerBuild = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, 'packages/local-cli/src/localRunner.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    external: ['@google/genai'],
  });
  const runnerUrl = `data:text/javascript;base64,${Buffer.from(runnerBuild.outputFiles[0].text).toString('base64')}`;
  const { callGeminiForPatch } = await import(runnerUrl);

  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  let capturedUrl = '';
  let capturedInit = null;

  globalThis.fetch = async (url, init) => {
    fetchCalls++;
    capturedUrl = String(url);
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    commitMessage: 'chore: rest fallback',
                    patches: [
                      {
                        path: 'a.ts',
                        action: 'modify',
                        blocks: [{ search: 'a = 1', replace: 'a = 2' }],
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  try {
    // 9a. SDK runtime error propagates without REST fetch fallback
    fetchCalls = 0;
    let sdkErr = null;
    try {
      await callGeminiForPatch(
        'Fix bug',
        [{ path: 'a.ts', content: 'export const a = 1;' }],
        'secret-local-cli-key',
        'gemini-2.5-flash',
        async () => ({
          GoogleGenAI: class {
            constructor() {
              this.models = {
                generateContent: async () => {
                  throw new Error('SDK runtime quota exceeded');
                },
              };
            }
          },
        }),
      );
    } catch (err) {
      sdkErr = err;
    }
    assert(Boolean(sdkErr && /SDK runtime quota exceeded/.test(sdkErr.message)), 'SDK runtime error surfaces directly');
    assert(fetchCalls === 0, 'SDK runtime error triggers 0 REST fetch fallback calls');

    // 9b. SDK invalid payload parse error propagates without REST fetch fallback
    fetchCalls = 0;
    let parseErr = null;
    try {
      await callGeminiForPatch(
        'Fix bug',
        [{ path: 'a.ts', content: 'export const a = 1;' }],
        'secret-local-cli-key',
        'gemini-2.5-flash',
        async () => ({
          GoogleGenAI: class {
            constructor() {
              this.models = {
                generateContent: async () => ({
                  text: 'not valid json response',
                }),
              };
            }
          },
        }),
      );
    } catch (err) {
      parseErr = err;
    }
    assert(parseErr instanceof SyntaxError, 'SDK invalid JSON parse error surfaces directly');
    assert(fetchCalls === 0, 'SDK parse error triggers 0 REST fetch fallback calls');

    // 9c. Missing SDK module (null loader) falls back to REST with x-goog-api-key and no ?key=
    fetchCalls = 0;
    capturedUrl = '';
    capturedInit = null;
    const restPayload = await callGeminiForPatch(
      'Fix bug',
      [{ path: 'a.ts', content: 'export const a = 1;' }],
      'secret-local-cli-key',
      'gemini-2.5-flash',
      async () => null,
    );
    assert(fetchCalls === 1, 'Null SDK loader falls back cleanly to 1 REST fetch call');
    assert(
      capturedUrl === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      'REST fallback hits expected model endpoint',
    );
    assert(!capturedUrl.includes('?key='), 'REST fallback URL never embeds ?key= query parameter');
    assert(
      capturedInit?.headers?.['x-goog-api-key'] === 'secret-local-cli-key',
      'REST fallback sends x-goog-api-key header',
    );
    assert(restPayload.commitMessage === 'chore: rest fallback', 'REST fallback parses GeminiPatchPayload');

    // 9d. Malformed Gemini model names fail before SDK or fetch; valid trimmed models are URL-encoded
    for (const badModel of ['../evil?x=1', '   ', 'gemini 2.0', 'models/gemini-2.0-flash']) {
      fetchCalls = 0;
      let loaderCalls = 0;
      let modelErr = null;
      try {
        await callGeminiForPatch(
          'Fix bug',
          [{ path: 'a.ts', content: 'export const a = 1;' }],
          'secret-local-cli-key',
          badModel,
          async () => {
            loaderCalls++;
            return null;
          },
        );
      } catch (err) {
        modelErr = err;
      }
      assert(
        Boolean(modelErr && /Invalid Gemini model/i.test(modelErr.message)),
        `Malformed model "${badModel}" throws Invalid Gemini model error`,
      );
      assert(loaderCalls === 0 && fetchCalls === 0, `Malformed model "${badModel}" makes 0 SDK/fetch calls`);
    }

    fetchCalls = 0;
    capturedUrl = '';
    await callGeminiForPatch(
      'Fix bug',
      [{ path: 'a.ts', content: 'export const a = 1;' }],
      'secret-local-cli-key',
      undefined,
      async () => null,
    );
    assert(fetchCalls === 1, 'Omitted model dispatches 1 REST call');
    assert(
      capturedUrl === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      'Omitted model defaults to gemini-2.5-flash',
    );

    fetchCalls = 0;
    capturedUrl = '';
    await callGeminiForPatch(
      'Fix bug',
      [{ path: 'a.ts', content: 'export const a = 1;' }],
      'secret-local-cli-key',
      '  gemini-2.5-pro_exp.1  ',
      async () => null,
    );
    assert(fetchCalls === 1, 'Valid trimmed model dispatches 1 REST call');
    assert(
      capturedUrl === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro_exp.1:generateContent',
      'Valid trimmed model hits sanitized model endpoint',
    );
    const localRunnerSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/local-cli/src/localRunner.ts'), 'utf-8');
    assert(
      localRunnerSrc.includes('encodeURIComponent(safeModel)'),
      'localRunner.ts URL-encodes validated Gemini model in REST endpoint',
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
}

console.log(`\n🎉 Stufe II Test abgeschlossen: ${passCount}/${totalCount} Assertions bestanden!`);
