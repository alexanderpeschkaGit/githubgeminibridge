import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ESBUILD_PACKAGE_ANCHORS = [
  'package.json',
  'packages/edge-worker/package.json',
  'packages/local-cli/package.json',
];

const STUB_NAMESPACE = 'ts-loader-stub';

/**
 * Resolves `esbuild` from root `package.json` first, then `packages/edge-worker/package.json`,
 * then `packages/local-cli/package.json`.
 */
export function resolveEsbuild(rootDir) {
  for (const relativeAnchor of ESBUILD_PACKAGE_ANCHORS) {
    const anchorPath = path.join(rootDir, relativeAnchor);
    if (!fs.existsSync(anchorPath)) continue;
    try {
      const req = createRequire(anchorPath);
      return req('esbuild');
    } catch {
      // Try next anchor
    }
  }
  throw new Error(`esbuild is required to load TypeScript test modules; checked ${ESBUILD_PACKAGE_ANCHORS.join(', ')}`);
}

function createStubPlugin(rootDir, stubs) {
  const entries = Object.entries(stubs || {});
  if (entries.length === 0) return null;
  const stubMap = new Map(entries);

  return {
    name: 'ts-loader-stubs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (!stubMap.has(args.path)) return null;
        return {
          path: args.path,
          namespace: STUB_NAMESPACE,
          pluginData: { resolveDir: args.resolveDir || rootDir },
        };
      });

      build.onLoad({ filter: /.*/, namespace: STUB_NAMESPACE }, (args) => {
        const contents = stubMap.get(args.path);
        return {
          contents,
          loader: 'ts',
          resolveDir: args.pluginData?.resolveDir || rootDir,
        };
      });
    },
  };
}

/**
 * Bundles a TypeScript entry file in memory with `esbuild` and returns an ESM `data:` URL.
 */
export async function bundleTsToDataUrl(rootDir, entryRelativePath, options = {}) {
  const esbuild = resolveEsbuild(rootDir);
  const entryPoint = path.isAbsolute(entryRelativePath) ? entryRelativePath : path.join(rootDir, entryRelativePath);
  const stubPlugin = createStubPlugin(rootDir, options.stubs);

  const buildOptions = {
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: options.format || 'esm',
    platform: options.platform || 'node',
  };

  if (Array.isArray(options.external) && options.external.length > 0) {
    buildOptions.external = options.external;
  }
  if (stubPlugin) {
    buildOptions.plugins = [stubPlugin];
  }

  const result = await esbuild.build(buildOptions);
  const code = result.outputFiles[0].text;
  return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

/**
 * Bundles and dynamically imports a TypeScript module for Node test execution.
 */
export async function loadTsModule(rootDir, entryRelativePath, options = {}) {
  const url = await bundleTsToDataUrl(rootDir, entryRelativePath, options);
  return import(url);
}

const SKIP_MTIME_DIRS = new Set(['node_modules', 'dist', '.git']);

function getNewestSourceMtimeMs(paths) {
  let newest = 0;
  const visit = (entryPath) => {
    let stat;
    try {
      stat = fs.statSync(entryPath);
    } catch {
      return;
    }
    if (stat.isFile()) {
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
      return;
    }
    if (!stat.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(entryPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_MTIME_DIRS.has(entry.name)) continue;
      visit(path.join(entryPath, entry.name));
    }
  };
  for (const p of paths) {
    visit(p);
  }
  return newest;
}

function resolveDefaultSourceDirs(rootDir, buildScriptPath) {
  const scriptDir = path.dirname(buildScriptPath);
  const packageDir = path.basename(scriptDir) === 'scripts' ? path.dirname(scriptDir) : scriptDir;
  const dirs = [
    path.join(packageDir, 'src'),
    path.join(packageDir, 'scripts'),
    path.join(rootDir, 'shared'),
  ];
  if (path.dirname(buildScriptPath) !== path.join(packageDir, 'scripts')) {
    dirs.push(buildScriptPath);
  }
  return dirs;
}

/**
 * Ensures a gitignored build artifact exists and is up to date on disk before a test
 * reads or executes it. Rebuilds via the corresponding package build script when the
 * target artifact is missing or older than any source file in the owning package's
 * `src/`, `scripts/`, or root `shared/` (or `options.sourceDirs` when provided).
 */
export function ensureBuiltBundle(rootDir, targetRelPath, buildScriptRelPath, options = {}) {
  const targetPath = path.isAbsolute(targetRelPath) ? targetRelPath : path.join(rootDir, targetRelPath);
  const buildScript = path.isAbsolute(buildScriptRelPath)
    ? buildScriptRelPath
    : path.join(rootDir, buildScriptRelPath);

  if (fs.existsSync(targetPath)) {
    const sourceDirs = Array.isArray(options?.sourceDirs)
      ? options.sourceDirs.map((dir) => (path.isAbsolute(dir) ? dir : path.join(rootDir, dir)))
      : resolveDefaultSourceDirs(rootDir, buildScript);
    const targetMtimeMs = fs.statSync(targetPath).mtimeMs;
    const newestSourceMtimeMs = getNewestSourceMtimeMs(sourceDirs);
    if (newestSourceMtimeMs <= targetMtimeMs) {
      return targetPath;
    }
  }

  const result = spawnSync(process.execPath, [buildScript], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    throw new Error(`Failed to build ${targetRelPath} via ${buildScriptRelPath}: ${result.error.message}`);
  }
  if (result.status !== 0 || !fs.existsSync(targetPath)) {
    const details = (result.stderr || result.stdout || '').trim();
    throw new Error(
      `Failed to build ${targetRelPath} via ${buildScriptRelPath} (exit ${result.status ?? 'null'}): ${details || 'output missing'}`,
    );
  }
  return targetPath;
}
