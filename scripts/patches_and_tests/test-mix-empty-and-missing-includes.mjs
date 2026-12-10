#!/usr/bin/env node
/**
 * Regression Suite: RepoMix zero-file guard & missing include-path warnings
 *
 * Asserts (fully offline):
 * 1. scanTarGzipStream reports positive Include Paths that match no tarball file
 *    entry, ignores `!`-negations, skips nothing when all prefixes match and does
 *    not falsely report existing-but-default-ignored directories.
 * 2. handleMixRequest returns OK with missingIncludePaths for a valid+missing mix,
 *    ERROR when only missing includes match, and ERROR (empty xmlContent, fileCount 0)
 *    when the repository has no includable files.
 * 3. HUD source wiring: missingIncludePaths notice, 0-file injection guard, and
 *    injector calls only after that guard.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = "abcdef0123456789abcdef0123456789abcdef01";

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function tarHeader({ name, size, typeflag }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarGz(entries) {
  const blocks = [];
  const pax = Buffer.from(`52 comment=${HEAD_OID}\n`, "utf8");
  blocks.push(
    tarHeader({ name: "pax_global_header", size: pax.length, typeflag: "g" }),
  );
  blocks.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512, 0));

  for (const entry of entries) {
    const content = Buffer.from(entry.content, "utf8");
    blocks.push(
      tarHeader({
        name: `owner-repo-${HEAD_OID}/${entry.path}`,
        size: content.length,
        typeflag: "0",
      }),
    );
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function buildTarStream(entries) {
  const gzBytes = buildTarGz(entries);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(gzBytes));
      controller.close();
    },
  });
}

async function bundleUrl(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
}

// --- 1. Scan-level missing include detection -----------------------------------
const tarScanUrl = await bundleUrl(
  "packages/edge-worker/src/modules/mixerTarScan.ts",
);
const { scanTarGzipStream } = await import(tarScanUrl);

const scanEntries = [
  { path: "src/valid.ts", content: "export const valid = 1;\n" },
  { path: "README.md", content: "# readme\n" },
];

{
  const scan = await scanTarGzipStream(buildTarStream(scanEntries), [
    "src/",
    "missing/",
  ]);
  assert.deepEqual(
    scan.missingIncludePaths,
    ["missing/"],
    "unmatched include prefix is reported",
  );
  assert.ok(
    scan.files.some((file) => file.path === "src/valid.ts"),
    "matching include prefix still includes files",
  );
  console.log("PASS: scan reports only the non-existing include path");
}

{
  const scan = await scanTarGzipStream(buildTarStream(scanEntries), ["src/"]);
  assert.equal(
    scan.missingIncludePaths,
    undefined,
    "no warning when every include prefix matches",
  );
  console.log("PASS: scan omits missingIncludePaths when all includes exist");
}

{
  const scan = await scanTarGzipStream(buildTarStream(scanEntries), [
    "src/",
    "!src/skip.ts",
  ]);
  assert.equal(
    scan.missingIncludePaths,
    undefined,
    "negation patterns are not treated as positive includes",
  );
  const negationOnly = await scanTarGzipStream(buildTarStream(scanEntries), [
    "!src/skip.ts",
  ]);
  assert.equal(
    negationOnly.missingIncludePaths,
    undefined,
    "negation-only filters never report missing paths",
  );
  console.log("PASS: scan ignores !-negations in the existence check");
}

{
  const scan = await scanTarGzipStream(
    buildTarStream([
      { path: "node_modules/pkg/index.js", content: "module.exports = {};\n" },
    ]),
    ["node_modules/"],
  );
  assert.equal(
    scan.missingIncludePaths,
    undefined,
    "existing but default-ignored directories are not falsely reported missing",
  );
  assert.equal(
    scan.files.length,
    0,
    "default-ignored files stay filtered out of the mix",
  );
  console.log(
    "PASS: scan does not report existing-but-ignored include paths as missing",
  );
}

// --- 2. Mixer zero-file guard & missing include propagation ---------------------
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-mix-empty-test",
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^github-mocks$/, namespace: "test-mock" },
          () => ({
            contents: `
          export const parseRepoOwner = (...args) => globalThis.__mixEmptyMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__mixEmptyMocks.getBranchHeadOid(...args);
          export const commitSingleFileViaGraphQL = (...args) => globalThis.__mixEmptyMocks.commitSingleFileViaGraphQL(...args);
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
            loader: "js",
          }),
        );
      },
    },
  ],
});

globalThis.__mixEmptyMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split("/");
    return { owner, repo };
  },
  async getBranchHeadOid() {
    return {
      headOid: HEAD_OID,
      resolvedBranch: "main",
      repositoryId: "repo-id",
    };
  },
  async commitSingleFileViaGraphQL() {
    return { oid: HEAD_OID, url: "https://github.com/test/repo/commit/next" };
  },
};

const mixerUrl = `data:text/javascript;base64,${Buffer.from(mixerBuild.outputFiles[0].text).toString("base64")}`;
const { handleMixRequest } = await import(mixerUrl);

let activeTarGz = buildTarGz(scanEntries);
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/tarball/")) {
    return new Response(activeTarGz, {
      status: 200,
      headers: { "content-type": "application/gzip" },
    });
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

async function runMix(entries, overrides = {}) {
  activeTarGz = buildTarGz(entries);
  return handleMixRequest(
    { repo: "test/repo", branch: "main", ...overrides },
    "token",
  );
}

{
  const result = await runMix(scanEntries, {
    includePaths: ["src/", "missing/"],
  });
  assert.equal(
    result.status,
    "OK",
    `valid+missing mix succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(result.headOid, HEAD_OID);
  assert.deepEqual(
    result.missingIncludePaths,
    ["missing/"],
    "OK response propagates missing include paths",
  );
  assert.ok(
    result.stats.fileCount > 0,
    "valid include path still produces files",
  );
  assert.ok(
    result.xmlContent.includes("src/valid.ts"),
    "valid include path file is emitted",
  );
  console.log(
    "PASS: mixer returns OK with missingIncludePaths when one include path matches",
  );
}

{
  const result = await runMix(scanEntries, { includePaths: ["missing/"] });
  assert.equal(result.status, "ERROR", "missing-only mix is a hard error");
  assert.equal(
    result.xmlContent,
    "",
    "missing-only mix never returns a payload",
  );
  assert.equal(
    result.stats.fileCount,
    0,
    "missing-only error reports zero files",
  );
  assert.deepEqual(
    result.missingIncludePaths,
    ["missing/"],
    "missing-only error lists the unmatched path",
  );
  assert.match(
    result.errorMessage,
    /0 includable files/,
    "error names the zero-file condition",
  );
  assert.match(
    result.errorMessage,
    /missing\//,
    "error names the missing include path",
  );
  console.log("PASS: mixer returns ERROR when only missing includes match");
}

{
  const result = await runMix([
    { path: ".repomixignore", content: "# no ignore rules\n" },
  ]);
  assert.equal(result.status, "ERROR", "zero includable files is a hard error");
  assert.equal(
    result.xmlContent,
    "",
    "zero-file error never returns a payload",
  );
  assert.equal(
    result.stats.fileCount,
    0,
    "zero-file error reports fileCount 0",
  );
  assert.match(
    result.errorMessage,
    /0 includable files/,
    "error explains the zero-file result",
  );
  assert.match(
    result.errorMessage,
    /Adjust Include Paths/,
    "error suggests checking the include paths",
  );
  assert.equal(
    result.missingIncludePaths,
    undefined,
    "no missing-include field when no include paths were requested",
  );
  console.log(
    "PASS: mixer returns ERROR for a repository with zero includable files",
  );
}

globalThis.fetch = realFetch;

// --- 3. HUD source wiring --------------------------------------------------------
{
  const mixActionSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudMixAction.ts"),
    "utf8",
  );
  const guardIndex = mixActionSource.indexOf(
    "includedFileCount > 0 && hasInjectablePayload",
  );
  assert.ok(
    guardIndex !== -1,
    "success branch requires includedFileCount > 0 and a payload",
  );
  assert.ok(
    mixActionSource.includes("res.missingIncludePaths"),
    "HUD reads missingIncludePaths",
  );
  assert.ok(
    mixActionSource.includes("hasInjectablePayload"),
    "HUD computes an injectable-payload flag",
  );
  assert.ok(
    mixActionSource.includes("nothing was injected"),
    'HUD shows the 0-file "nothing was injected" warning',
  );
  assert.ok(
    mixActionSource.includes("Include path(s) not found"),
    "HUD shows the missing include-path notice",
  );
  const injectPartIndex = mixActionSource.indexOf("await injectRepoMixParts(");
  const injectFileIndex = mixActionSource.indexOf("await injectRepoMixFile(");
  assert.ok(
    injectPartIndex > guardIndex,
    "multi-part injection happens only after the 0-file guard",
  );
  assert.ok(
    injectFileIndex > guardIndex,
    "single-file injection happens only after the 0-file guard",
  );
  console.log(
    "PASS: HUD wiring guards injection and surfaces missing include paths",
  );
}

console.log("Mix empty & missing includes contract: PASS");
