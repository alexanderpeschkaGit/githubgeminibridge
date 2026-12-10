import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

const build = await esbuild.build({
  entryPoints: [
    path.join(ROOT, "packages/edge-worker/src/modules/patchInMemory.ts"),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-and-linter",
      setup(b) {
        b.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        b.onLoad({ filter: /^github-mocks$/, namespace: "test-mock" }, () => ({
          contents: `
          export class BranchNotFoundError extends Error {}
          const unused = () => { throw new Error('github mock not expected in this suite'); };
          export const parseRepoOwner = unused;
          export const getBranchHeadOid = unused;
          export const createBranchRef = unused;
          export const fetchMultipleFilesViaGraphQL = unused;
          export const createCommitOnBranch = unused;
        `,
          loader: "js",
        }));
        b.onResolve({ filter: /(^|\/)linter$/ }, () => ({
          path: "linter-mock",
          namespace: "test-mock",
        }));
        b.onLoad({ filter: /^linter-mock$/, namespace: "test-mock" }, () => ({
          contents: "export async function runPreflightLinter() { return []; }",
          loader: "js",
        }));
      },
    },
  ],
});

const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
const {
  applyPatchesInMemory,
  isInsertStyleBlockApplied,
  isAlreadyAppliedReplacement,
  MIN_ALREADY_APPLIED_REPLACE_CHARS,
} = await import(moduleUrl);

const FILE = "src/store/example.ts";
const noLint = () => [];

async function apply(content, blocks) {
  return applyPatchesInMemory(
    [{ path: FILE, action: "modify", blocks }],
    { [FILE]: content },
    undefined,
    noLint,
  );
}

const count = (haystack, needle) => haystack.split(needle).length - 1;

const ANCHOR = [
  "    if (data.theme) {",
  "      baseSettings = data.theme;",
  "    }",
].join("\n");
const SOCIAL_LINE = "      set({ socialLinks: data.socialLinks });";
const INSERT_STYLE = {
  search: ANCHOR,
  replace: [
    ANCHOR,
    "    if (data.socialLinks && data.socialLinks.length > 0) {",
    SOCIAL_LINE,
    "    }",
  ].join("\n"),
};
const BASE = ["function run(data) {", ANCHOR, "}", ""].join("\n");

// 1. Insert-style block: applying it twice must not duplicate the inserted lines.
assert.equal(
  isInsertStyleBlockApplied(BASE, INSERT_STYLE),
  false,
  "fresh content must not be treated as already patched",
);

const first = await apply(BASE, [INSERT_STYLE]);
assert.equal(
  first.errors.length,
  0,
  "first application must not report errors",
);
assert.equal(
  first.hasEffectiveChanges,
  true,
  "first application must change the file",
);
const patched = first.additions[0].content;
assert.equal(
  count(patched, SOCIAL_LINE),
  1,
  "first application inserts the block exactly once",
);

const second = await apply(patched, [INSERT_STYLE]);
assert.equal(second.errors.length, 0, "re-application must not report errors");
assert.equal(
  second.hasEffectiveChanges,
  false,
  "re-applying an insert-style patch must be a no-op (NO_CHANGES_NEEDED)",
);
assert.equal(
  second.additions.length,
  0,
  "re-application must not produce an addition",
);
assert.equal(
  count(patched, SOCIAL_LINE),
  1,
  "committed content stays deduplicated",
);

// 2. Replace-style blocks keep their previous idempotency behaviour.
const REPLACE_STYLE = {
  search: ANCHOR,
  replace: ANCHOR.replace("= data.theme;", "= { ...data.theme };"),
};
const replaceFirst = await apply(BASE, [REPLACE_STYLE]);
assert.equal(
  replaceFirst.hasEffectiveChanges,
  true,
  "replace-style applies on fresh content",
);
const replaceSecond = await apply(replaceFirst.additions[0].content, [
  REPLACE_STYLE,
]);
assert.equal(
  replaceSecond.errors.length,
  0,
  "replace-style re-application stays error-free",
);
assert.equal(
  replaceSecond.hasEffectiveChanges,
  false,
  "replace-style re-application is a no-op",
);

// 3. A replace-style block whose replacement text already exists elsewhere in the
//    file must still be applied (no false-positive skip).
const coincidence = ["const a = 1;", "// const a = 2;", ""].join("\n");
const coincidencePatch = { search: "const a = 1;", replace: "const a = 2;" };
const coincidenceRun = await apply(coincidence, [coincidencePatch]);
assert.equal(
  coincidenceRun.hasEffectiveChanges,
  true,
  "replace-style blocks are not skipped because of an unrelated identical string",
);
assert.ok(
  coincidenceRun.additions[0].content.startsWith("const a = 2;"),
  "replace-style block is applied at its anchor",
);

// 4. Mixed queue: an already applied block plus a new one applies only the new one.
const SECOND_BLOCK = {
  search: "    }",
  replace: ["    }", "    runSideEffect(data);"].join("\n"),
};
const mixed = await apply(patched, [INSERT_STYLE, SECOND_BLOCK]);
assert.equal(mixed.errors.length, 0, "mixed queue stays error-free");
assert.equal(
  mixed.hasEffectiveChanges,
  true,
  "mixed queue still applies the pending block",
);
const mixedContent = mixed.additions[0].content;
assert.equal(
  count(mixedContent, SOCIAL_LINE),
  1,
  "already applied block is not duplicated",
);
assert.equal(
  count(mixedContent, "runSideEffect(data);"),
  1,
  "pending block is applied once",
);

// 5. A failed search whose replacement text merely coincides with existing content
//    must be reported instead of being silently treated as "already applied".
const ambiguous = ["const flag = true;", "const marker = 'x';", ""].join("\n");
const ambiguousRun = await apply(ambiguous, [
  { search: "const missing = 1;", replace: "x" },
]);
assert.equal(
  ambiguousRun.errors.length,
  1,
  "a generic replacement is not proof of an applied patch",
);
assert.match(ambiguousRun.errors[0].message, /could not be resolved/i);
assert.equal(ambiguousRun.hasEffectiveChanges, false);

// 6. A specific replacement keeps the legitimate replay idempotent.
const specificContent = ["if (ready) {", "  run();", "}", ""].join("\n");
const specificReplay = await apply(specificContent, [
  {
    search: ["if (ready) {", "  start();", "}"].join("\n"),
    replace: ["if (ready) {", "  run();", "}"].join("\n"),
  },
]);
assert.equal(
  specificReplay.errors.length,
  0,
  "a committed replacement stays error-free",
);
assert.equal(
  specificReplay.hasEffectiveChanges,
  false,
  "a committed replacement stays a no-op",
);

// 7. Boundary of the marker heuristic.
assert.equal(MIN_ALREADY_APPLIED_REPLACE_CHARS, 8);
assert.equal(
  isAlreadyAppliedReplacement("const x = 1;", "x"),
  false,
  "a one-character marker is not trusted",
);
assert.equal(
  isAlreadyAppliedReplacement("const x = 1;", "const x = 1;"),
  true,
  "a full statement is trusted",
);
assert.equal(
  isAlreadyAppliedReplacement("const x = 1;", "  con st  "),
  false,
  "whitespace does not inflate the marker",
);

// 8. Two modify operations on the same file chain sequentially inside one call.
const chained = await applyPatchesInMemory(
  [
    { path: FILE, action: "modify", blocks: [INSERT_STYLE] },
    {
      path: FILE,
      action: "modify",
      blocks: [
        {
          search: SOCIAL_LINE,
          replace: [SOCIAL_LINE, "      set({ chained: true });"].join("\n"),
        },
      ],
    },
  ],
  { [FILE]: BASE },
  undefined,
  noLint,
);
assert.equal(
  chained.errors.length,
  0,
  "chained modify operations must not report errors",
);
assert.equal(
  chained.hasEffectiveChanges,
  true,
  "chained modify operations change the file",
);
assert.equal(
  chained.additions.length,
  1,
  "chained modify operations produce exactly one addition",
);
assert.equal(
  count(chained.additions[0].content, SOCIAL_LINE),
  1,
  "chained insert-style block is not duplicated",
);
assert.ok(
  chained.additions[0].content.includes("set({ chained: true });"),
  "second operation anchors on first operation output",
);

// 9. An empty search string is rejected before any patching happens.
const emptySearch = await apply(BASE, [
  { search: "", replace: "const invalid = true;" },
]);
assert.ok(
  emptySearch.errors.length > 0,
  "empty search string produces a SEARCH_REPLACE error",
);
assert.match(emptySearch.errors[0].message, /non-empty string/i);
assert.equal(
  emptySearch.hasEffectiveChanges,
  false,
  "empty search does not report effective changes",
);
assert.equal(
  emptySearch.additions.length,
  0,
  "empty search does not produce an addition",
);

// 10. Three modify operations on the same file collapse into one addition with all changes.
const threeOps = await applyPatchesInMemory(
  [
    { path: FILE, action: "modify", blocks: [INSERT_STYLE] },
    {
      path: FILE,
      action: "modify",
      blocks: [
        {
          search: SOCIAL_LINE,
          replace: [SOCIAL_LINE, "      set({ second: true });"].join("\n"),
        },
      ],
    },
    {
      path: FILE,
      action: "modify",
      blocks: [
        {
          search: "function run(data) {",
          replace: ["function run(data) {", "  const prepared = true;"].join(
            "\n",
          ),
        },
      ],
    },
  ],
  { [FILE]: BASE },
  undefined,
  noLint,
);
assert.equal(
  threeOps.errors.length,
  0,
  "three chained modify operations stay error-free",
);
assert.equal(
  threeOps.additions.length,
  1,
  "three chained operations produce exactly one addition",
);
const threeOpsContent = threeOps.additions[0].content;
assert.equal(
  count(threeOpsContent, SOCIAL_LINE),
  1,
  "social line is inserted exactly once",
);
assert.ok(
  threeOpsContent.includes("set({ second: true });"),
  "second operation is present",
);
assert.ok(
  threeOpsContent.includes("const prepared = true;"),
  "third operation is present",
);

// 11. CRLF repository content remains idempotent when Gemini emits LF blocks.
const toCrlf = (s) => s.replace(/\r?\n/g, "\r\n");
const crlfReplacePatched = toCrlf(replaceFirst.additions[0].content);
assert.equal(
  isAlreadyAppliedReplacement(crlfReplacePatched, REPLACE_STYLE.replace),
  true,
  "isAlreadyAppliedReplacement matches LF replace against CRLF content",
);
const crlfReplaceReplay = await apply(crlfReplacePatched, [REPLACE_STYLE]);
assert.equal(
  crlfReplaceReplay.errors.length,
  0,
  "CRLF replace-style replay stays error-free",
);
assert.equal(
  crlfReplaceReplay.hasEffectiveChanges,
  false,
  "CRLF replace-style replay is a no-op",
);

const crlfPatched = toCrlf(patched);
assert.equal(
  isInsertStyleBlockApplied(crlfPatched, INSERT_STYLE),
  true,
  "isInsertStyleBlockApplied matches LF insert block against CRLF content",
);
const crlfInsertReplay = await apply(crlfPatched, [INSERT_STYLE]);
assert.equal(
  crlfInsertReplay.errors.length,
  0,
  "CRLF insert-style replay stays error-free",
);
assert.equal(
  crlfInsertReplay.hasEffectiveChanges,
  false,
  "CRLF insert-style replay is a no-op",
);
assert.equal(
  count(crlfPatched, SOCIAL_LINE),
  1,
  "CRLF insert-style replay does not duplicate lines",
);

console.log(
  "PASS: insert-style patches are idempotent, replace-style idempotency needs a specific marker",
);
