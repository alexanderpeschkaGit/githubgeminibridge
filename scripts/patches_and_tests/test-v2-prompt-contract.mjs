import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadBatchFormulaModule,
  loadHarvesterModules,
  loadSelfHealingModule,
} from "./harvester-modules.mjs";
import { loadTsModule } from "./ts-loader.mjs";

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

function extractXmlInstructionsBody(xml, label) {
  assert.match(
    xml,
    /^<instructions>\n[\s\S]*\n<\/instructions>$/,
    `${label} has its XML wrapper`,
  );
  return xml.slice("<instructions>\n".length, -"\n</instructions>".length);
}

function assertStrictXmlSafeBody(body, label) {
  assert.ok(
    !body.includes("<") && !body.includes("&") && !body.includes("]]>"),
    `${label} body must contain zero raw '<', '&', or ']]>' characters`,
  );
}

function extractJsonExamples(prompt) {
  return [
    ...prompt.matchAll(/^[ \t]*```json[ \t]*\r?\n([\s\S]*?)^[ \t]*```/gim),
  ].map((match) => match[1].trim());
}

function validateCanonicalPayload(example, parseV2PatchPayloadFromCode, label) {
  const exampleObject = JSON.parse(example);
  const payload = parseV2PatchPayloadFromCode(example);
  assert.ok(payload, `${label}: harvester accepts the V2 JSON example`);
  assert.deepEqual(
    Object.keys(exampleObject).sort(),
    ["commitMessage", "patches"],
    `${label}: canonical top-level fields`,
  );
  assert.deepEqual(
    payload,
    exampleObject,
    `${label}: harvester parses the example without changing it`,
  );
  assert.ok(
    payload.commitMessage.trim().length > 0,
    `${label}: commitMessage is present`,
  );

  const actions = new Set();
  for (const patch of payload.patches) {
    assert.equal(
      typeof patch.path,
      "string",
      `${label}: patch path is a string`,
    );
    actions.add(patch.action);
    if (patch.action === "modify") {
      assert.deepEqual(Object.keys(patch).sort(), ["action", "blocks", "path"]);
      assert.ok(
        Array.isArray(patch.blocks) && patch.blocks.length > 0,
        `${label}: modify has blocks`,
      );
      for (const block of patch.blocks) {
        assert.deepEqual(Object.keys(block).sort(), ["replace", "search"]);
        assert.equal(typeof block.search, "string");
        assert.equal(typeof block.replace, "string");
        assert.ok(
          block.search.length > 0,
          `${label}: search snippet is not empty`,
        );
      }
    } else if (patch.action === "create") {
      assert.deepEqual(Object.keys(patch).sort(), [
        "action",
        "fullContent",
        "path",
      ]);
      assert.equal(typeof patch.fullContent, "string");
    } else if (patch.action === "delete") {
      assert.deepEqual(Object.keys(patch).sort(), ["action", "path"]);
    } else {
      assert.fail(`${label}: unsupported V2 action ${patch.action}`);
    }
  }
  assert.deepEqual(
    [...actions].sort(),
    ["create", "delete", "modify"],
    `${label}: all operations are represented`,
  );
  return payload;
}

const [
  harvester,
  promptContracts,
  mixChunker,
  mixSerializer,
  batchFormulaMod,
  selfHealingMod,
] = await Promise.all([
  loadHarvesterModules(ROOT_DIR),
  loadTsModule(ROOT_DIR, "shared/promptContracts.ts"),
  loadTsModule(ROOT_DIR, "packages/edge-worker/src/modules/mixChunker.ts"),
  loadTsModule(ROOT_DIR, "packages/edge-worker/src/modules/mixSerializer.ts"),
  loadBatchFormulaModule(ROOT_DIR),
  loadSelfHealingModule(ROOT_DIR),
]);

const { parseV2PatchPayloadFromCode, convertLegacyBlocksToV2Payload } =
  harvester;
const {
  ANCHOR_CONTEXT_RULE_SELF_HEALING,
  CANONICAL_V2_PATCH_EXAMPLE,
  PLACEHOLDER_BAN_EXAMPLES,
  PLACEHOLDER_BAN_EXAMPLES_EXTENDED,
  PLACEHOLDER_BAN_RULE_STRICT,
  TRUNCATION_GUARD_RULE,
  VERBATIM_ANCHOR_RULE,
} = promptContracts;
const { DEFAULT_MIX_INSTRUCTIONS: embedded } = mixChunker;
const { CONTINUATION_MIX_INSTRUCTIONS } = mixSerializer;
const { buildBatchFormulaPrompt } = batchFormulaMod;
const { buildSelfHealingPrompt } = selfHealingMod;

const standalone = fs.readFileSync(
  path.join(ROOT_DIR, "gemini_prompt_instructions.txt"),
  "utf8",
);
const repomixDoc = fs.readFileSync(
  path.join(ROOT_DIR, "REPOMIX_INSTRUCTIONS.md"),
  "utf8",
);

// 1. Strict XML-safety checks on DEFAULT_MIX_INSTRUCTIONS and CONTINUATION_MIX_INSTRUCTIONS
const embeddedBody = extractXmlInstructionsBody(
  embedded,
  "embedded DEFAULT_MIX_INSTRUCTIONS",
);
assertStrictXmlSafeBody(embeddedBody, "embedded DEFAULT_MIX_INSTRUCTIONS");

assert.ok(
  TRUNCATION_GUARD_RULE.includes("truncation_notice") &&
    !TRUNCATION_GUARD_RULE.includes("<") &&
    !TRUNCATION_GUARD_RULE.includes(">"),
  "TRUNCATION_GUARD_RULE references bare truncation_notice without raw angle brackets",
);
assert.ok(
  embedded.includes(TRUNCATION_GUARD_RULE),
  "DEFAULT_MIX_INSTRUCTIONS includes shared TRUNCATION_GUARD_RULE",
);

const continuationXml = CONTINUATION_MIX_INSTRUCTIONS(2, 5);
const continuationBody = extractXmlInstructionsBody(
  continuationXml,
  "CONTINUATION_MIX_INSTRUCTIONS(2, 5)",
);
assertStrictXmlSafeBody(
  continuationBody,
  "CONTINUATION_MIX_INSTRUCTIONS(2, 5)",
);

// 2. Batch formula prompt parity
{
  const formula = buildBatchFormulaPrompt(
    { repo: "owner/repo", branch: "main", targetBranch: "", includePaths: [] },
    { headOid: "1234567890abcdef1234567890abcdef12345678" },
  );
  assert.ok(
    formula.includes(VERBATIM_ANCHOR_RULE) &&
      formula.includes(
        "You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.",
      ),
    "batchFormula includes shared extractive anchoring rule",
  );
  assert.ok(
    formula.includes(PLACEHOLDER_BAN_RULE_STRICT) &&
      formula.includes(PLACEHOLDER_BAN_EXAMPLES),
    "batchFormula includes shared placeholder ban",
  );
}

// 3. Self-healing prompt parity (anti-self-scraping inline schema)
{
  const selfHealingPrompt = buildSelfHealingPrompt(
    [
      {
        file: "src/example.ts",
        stage: "SEARCH_REPLACE",
        message: "Search snippet not found",
      },
    ],
    "owner/repo",
    "main",
    "1234567890abcdef1234567890abcdef12345678",
    1,
    { targetFiles: ["src/example.ts"] },
  );
  const examples = extractJsonExamples(selfHealingPrompt);
  assert.equal(
    examples.length,
    0,
    "selfHealing: must emit zero harvestable ```json example blocks",
  );
  assert.equal(
    parseV2PatchPayloadFromCode(selfHealingPrompt),
    null,
    "selfHealing: harvester must not be able to scrape the repair prompt",
  );
  assert.ok(
    selfHealingPrompt.includes(ANCHOR_CONTEXT_RULE_SELF_HEALING),
    "selfHealing: includes shared anchor context rule",
  );
  assert.ok(
    selfHealingPrompt.includes(PLACEHOLDER_BAN_EXAMPLES_EXTENDED),
    "selfHealing: includes shared placeholder ban examples",
  );
  assert.ok(
    selfHealingPrompt.includes('"action": "modify"'),
    "selfHealing: documents modify action inline",
  );
  assert.ok(
    selfHealingPrompt.includes('"action": "create"'),
    "selfHealing: documents create action inline",
  );
  assert.ok(
    selfHealingPrompt.includes('"fullContent"'),
    "selfHealing: documents fullContent field inline",
  );
  assert.ok(
    selfHealingPrompt.includes('"action": "delete"'),
    "selfHealing: documents delete action inline",
  );
  for (const canonicalFakePath of CANONICAL_V2_PATCH_EXAMPLE.patches
    .slice(1)
    .map((p) => p.path)) {
    assert.ok(
      !selfHealingPrompt.includes(canonicalFakePath),
      `selfHealing: must not leak canonical fake example path ${canonicalFakePath}`,
    );
  }
}

// 4. Embedded, standalone (DE + EN), and REPOMIX_INSTRUCTIONS.md parity
for (const [label, prompt, expectedExamples] of [
  ["embedded", embedded, 1],
  ["standalone", standalone, 2],
  ["repomix-doc", repomixDoc, 1],
]) {
  const examples = extractJsonExamples(prompt);
  assert.equal(
    examples.length,
    expectedExamples,
    `${label}: expected V2 examples are present`,
  );
  for (const example of examples) {
    validateCanonicalPayload(example, parseV2PatchPayloadFromCode, label);
  }
  assert.match(
    prompt,
    /V1[\s\S]{0,200}SEARCH\/REPLACE[\s\S]{0,250}(?:separate|fallback|separater|Fallback)/i,
    `${label}: V1 is a separate fallback`,
  );
  assert.match(
    prompt,
    /placeholder|Platzhalter|Auslassungen/i,
    `${label}: placeholder prohibition is preserved`,
  );
  assert.ok(
    prompt.includes("truncation_notice"),
    `${label}: truncation_notice guard is referenced`,
  );
}

// 5. V1 fallback conversion regression
{
  const legacyText = [
    "// filepath: src/legacy.ts",
    "<<<<<<< SEARCH",
    "export const value = 1;",
    "=======",
    "export const value = 2;",
    ">>>>>>> REPLACE",
  ].join("\n");
  const converted = convertLegacyBlocksToV2Payload(legacyText);
  assert.ok(
    converted,
    "V1 SEARCH/REPLACE blocks are converted instead of being rejected",
  );
  assert.deepEqual(
    converted.payload.patches.map((patch) => patch.action),
    ["modify"],
    "V1 blocks become a single modify operation",
  );
  assert.equal(
    converted.payload.patches[0].path,
    "src/legacy.ts",
    "V1 filepath header selects the target file",
  );
  assert.deepEqual(
    converted.payload.patches[0].blocks,
    [{ search: "export const value = 1;", replace: "export const value = 2;" }],
    "V1 search/replace content is preserved verbatim in the V2 payload",
  );
  assert.ok(
    converted.payload.commitMessage.includes("src/legacy.ts"),
    "V1 path hint is retained for the commit message",
  );
  assert.equal(
    converted.legacyPayload.files[0].diff,
    legacyText,
    "V1 legacy payload still carries the raw diff",
  );
  console.log("V1 fallback conversion executes: PASS");
}

console.log(
  "V2 prompt contract: PASS (runtime-loaded contracts, strict XML body, self-healing, and standalone docs verified)",
);
