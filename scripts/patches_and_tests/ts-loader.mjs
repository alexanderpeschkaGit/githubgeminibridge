import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const ESBUILD_PACKAGE_ANCHORS = [
  "package.json",
  "packages/edge-worker/package.json",
  "packages/local-cli/package.json",
];

const STUB_NAMESPACE = "ts-loader-stub";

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
      return req("esbuild");
    } catch {
      // Try next anchor
    }
  }
  throw new Error(
    `esbuild is required to load TypeScript test modules; checked ${ESBUILD_PACKAGE_ANCHORS.join(", ")}`,
  );
}

function createStubPlugin(rootDir, stubs) {
  const entries = Object.entries(stubs || {});
  if (entries.length === 0) return null;
  const stubMap = new Map(entries);

  return {
    name: "ts-loader-stubs",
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
          loader: "ts",
          resolveDir: args.pluginData?.resolveDir || rootDir,
        };
      });
    },
  };
}

/**
 * Bundles a TypeScript entry file in memory with `esbuild` and returns an ESM `data:` URL.
 */
export async function bundleTsToDataUrl(
  rootDir,
  entryRelativePath,
  options = {},
) {
  const esbuild = resolveEsbuild(rootDir);
  const entryPoint = path.isAbsolute(entryRelativePath)
    ? entryRelativePath
    : path.join(rootDir, entryRelativePath);
  const stubPlugin = createStubPlugin(rootDir, options.stubs);

  const buildOptions = {
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: options.format || "esm",
    platform: options.platform || "node",
  };

  if (Array.isArray(options.external) && options.external.length > 0) {
    buildOptions.external = options.external;
  }
  if (stubPlugin) {
    buildOptions.plugins = [stubPlugin];
  }

  const result = await esbuild.build(buildOptions);
  const code = result.outputFiles[0].text;
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
}

/**
 * Bundles and dynamically imports a TypeScript module for Node test execution.
 */
export async function loadTsModule(rootDir, entryRelativePath, options = {}) {
  const url = await bundleTsToDataUrl(rootDir, entryRelativePath, options);
  return import(url);
}
