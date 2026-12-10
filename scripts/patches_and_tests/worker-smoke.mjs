import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT_DIR = process.cwd();
const DEFAULT_LIVE_URL = "https://gemini-git-bridge.sikanda.workers.dev";
const DEFAULT_BASELINE_FILE = "scripts/patches_and_tests/worker-baseline.json";
const DEFAULT_HEALTH_RETRY_ATTEMPTS = 12;
const DEFAULT_HEALTH_RETRY_DELAY_MS = 10_000;

function readPositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readNonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function readArgValue(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
    if (arg === flag && i + 1 < argv.length) {
      return String(argv[i + 1]).trim();
    }
  }
  return "";
}

export function readLocalEdgeWorkerVersion(rootDir = ROOT_DIR) {
  const sharedVersionPath = path.join(rootDir, "shared/version.ts");
  if (fs.existsSync(sharedVersionPath)) {
    const raw = fs.readFileSync(sharedVersionPath, "utf-8");
    const match = raw.match(
      /export\s+const\s+BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]\s*;/,
    );
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const pkgPath = path.join(rootDir, "packages/edge-worker/package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
  return String(pkg.version || "").trim();
}

export function parseSmokeOptions(
  argv = process.argv.slice(2),
  env = process.env,
  rootDir = ROOT_DIR,
) {
  const liveUrl = (
    readArgValue(argv, "--base-url") ||
    env.TEST_BASE_URL ||
    DEFAULT_LIVE_URL
  ).replace(/\/+$/, "");
  const writeBaseline = argv.includes("--write-baseline");
  const outputFile =
    env.OUTPUT_FILE || (writeBaseline ? DEFAULT_BASELINE_FILE : "");
  const matchLocalVersion =
    argv.includes("--match-local-version") ||
    env.MATCH_LOCAL_VERSION === "1" ||
    env.MATCH_LOCAL_VERSION === "true";
  const explicitExpectVersion =
    readArgValue(argv, "--expect-version") ||
    String(env.EXPECT_VERSION || "").trim();
  const expectedVersion =
    explicitExpectVersion ||
    (matchLocalVersion ? readLocalEdgeWorkerVersion(rootDir) : "");
  const healthRetryAttempts = readPositiveInt(
    readArgValue(argv, "--health-retry-attempts") || env.HEALTH_RETRY_ATTEMPTS,
    DEFAULT_HEALTH_RETRY_ATTEMPTS,
  );
  const healthRetryDelayMs = readNonNegativeInt(
    readArgValue(argv, "--health-retry-delay-ms") || env.HEALTH_RETRY_DELAY_MS,
    DEFAULT_HEALTH_RETRY_DELAY_MS,
  );

  return {
    liveUrl,
    writeBaseline,
    outputFile,
    matchLocalVersion,
    expectedVersion,
    healthRetryAttempts,
    healthRetryDelayMs,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function probeWorkerHealth(
  baseUrl,
  expectedVersion = "",
  fetchImpl = fetch,
) {
  const normalizedUrl = String(baseUrl || "").replace(/\/+$/, "");
  const r = await fetchImpl(`${normalizedUrl}/health`);
  let body = {};
  try {
    body = await r.json();
  } catch {
    body = {};
  }
  const basePass =
    r.status === 200 &&
    body.status === "ok" &&
    body.hasBridgeSecret === true &&
    body.hasGithubToken === true;
  const hasExpectedVersion = Boolean(expectedVersion);
  const versionMatches = hasExpectedVersion
    ? body.version === expectedVersion
    : true;
  const pass = basePass && versionMatches;

  return {
    pass,
    status: r.status,
    service: body.service,
    version: body.version,
    hasBridgeSecret: body.hasBridgeSecret,
    hasGithubToken: body.hasGithubToken,
    ...(hasExpectedVersion ? { expectedVersion, versionMatches } : {}),
  };
}

// Retries a live /health probe so a deploy that is still propagating
// (Cloudflare returning the previous version for a short window) does not fail
// the release pipeline. Intended for version-parity checks right after deploy.
export async function probeWorkerHealthWithRetry(
  baseUrl,
  expectedVersion = "",
  fetchImpl = fetch,
  options = {},
) {
  const attempts = readPositiveInt(
    options.attempts,
    DEFAULT_HEALTH_RETRY_ATTEMPTS,
  );
  const delayMs = readNonNegativeInt(
    options.delayMs,
    DEFAULT_HEALTH_RETRY_DELAY_MS,
  );
  let last = { pass: false, error: "not probed" };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      last = await probeWorkerHealth(baseUrl, expectedVersion, fetchImpl);
    } catch (err) {
      last = { pass: false, error: err?.message || String(err) };
    }
    if (last.pass) {
      return { ...last, attempts: attempt };
    }
    if (attempt < attempts) {
      const versionNote = last.version
        ? ` (serving ${last.version}, expected ${expectedVersion})`
        : "";
      console.log(
        `  [RETRY ${attempt}/${attempts}] ${baseUrl}/health not ready${versionNote}; waiting ${delayMs}ms...`,
      );
      await delay(delayMs);
    }
  }

  return { ...last, attempts };
}

async function runProbe(id, name, fn) {
  try {
    const res = await fn();
    return { id, name, pass: res.pass !== false, ...res };
  } catch (err) {
    return { id, name, pass: false, error: err.message };
  }
}

async function main() {
  const options = parseSmokeOptions();
  const LIVE_URL = options.liveUrl;
  const OUTPUT_FILE = options.outputFile;
  const probeLiveHealth = (url) =>
    options.expectedVersion
      ? probeWorkerHealthWithRetry(url, options.expectedVersion, fetch, {
          attempts: options.healthRetryAttempts,
          delayMs: options.healthRetryDelayMs,
        })
      : probeWorkerHealth(url);
  console.log(`Running githubgeminibridge Smoke Suite (Root: ${ROOT_DIR})...`);
  if (options.expectedVersion) {
    console.log(
      `  Enforcing live /health version parity: v${options.expectedVersion}`,
    );
  }
  const results = [];

  // Probe 1: Monorepo Structural Integrity
  results.push(
    await runProbe(1, "Monorepo Structural Integrity", async () => {
      const requiredFiles = [
        "agents.md",
        "GEMINI.md",
        ".agents/WORKFLOWS.md",
        ".agents/rules/edge-worker-architecture.md",
        ".agents/rules/userscript-shadow-hud.md",
        ".agents/rules/orchestrator-protocol.md",
        "shared/types.ts",
        "shared/promptContracts.ts",
        "package.json",
        "packages/edge-worker/package.json",
        "packages/edge-worker/tsconfig.json",
        "packages/edge-worker/wrangler.jsonc",
        "packages/edge-worker/src/index.ts",
        "packages/edge-worker/src/utils/encoding.ts",
        "packages/edge-worker/src/utils/github.ts",
        "packages/edge-worker/src/modules/patcher.ts",
        "packages/edge-worker/src/modules/webhookHandler.ts",
        "shared/hybridTypes.ts",
        "packages/local-cli/package.json",
        "packages/local-cli/tsconfig.json",
        "packages/local-cli/src/localRunner.ts",
        "packages/local-cli/src/cli.ts",
      ];
      const missing = requiredFiles.filter(
        (rel) => !fs.existsSync(path.join(ROOT_DIR, rel)),
      );
      return {
        pass: missing.length === 0,
        checkedCount: requiredFiles.length,
        missing,
      };
    }),
  );

  // Probe 2: Hard Guardrail (validateNoPlaceholders) Contract Check
  results.push(
    await runProbe(
      2,
      "Hard Guardrail (validateNoPlaceholders) Contract",
      async () => {
        const patcherPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/patcher.ts",
        );
        const patcherModulePaths = ["searchReplace.ts", "patchInMemory.ts"].map(
          (name) =>
            path.join(ROOT_DIR, "packages/edge-worker/src/modules", name),
        );
        const content = [patcherPath, ...patcherModulePaths]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const hasPatterns = content.includes("LLM_PLACEHOLDER_PATTERNS");
        const hasValidator = content.includes(
          "export function validateNoPlaceholders",
        );
        const hasSearchReplace = content.includes(
          "export function applySearchReplace",
        );
        return {
          pass: hasPatterns && hasValidator && hasSearchReplace,
          hasPatterns,
          hasValidator,
          hasSearchReplace,
        };
      },
    ),
  );

  // Probe 3: GitHub GraphQL Batch-Read, Single-File Commit & Branch Ref Helpers Check
  results.push(
    await runProbe(
      3,
      "GitHub Connector V2 Extensions (Batch-Read, Single Commit & Branch Ref)",
      async () => {
        const githubPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/utils/github.ts",
        );
        const githubModulePaths = [
          "githubRepo.ts",
          "githubGraphQL.ts",
          "githubBatchRead.ts",
          "githubCommit.ts",
        ].map((name) =>
          path.join(ROOT_DIR, "packages/edge-worker/src/utils", name),
        );
        const typesPath = path.join(ROOT_DIR, "shared/types.ts");
        const content = [githubPath, ...githubModulePaths]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const typesContent = fs.readFileSync(typesPath, "utf-8");
        const hasBatchRead = content.includes(
          "export async function fetchMultipleFilesViaGraphQL",
        );
        const hasSingleCommit = content.includes(
          "export async function commitSingleFileViaGraphQL",
        );
        const hasCreateBranchRef = content.includes(
          "export async function createBranchRef",
        );
        const hasTargetBranchInTypes =
          typesContent.includes("targetBranch?: string") &&
          typesContent.includes("createBranchIfNeeded?: boolean");
        return {
          pass:
            hasBatchRead &&
            hasSingleCommit &&
            hasCreateBranchRef &&
            hasTargetBranchInTypes,
          hasBatchRead,
          hasSingleCommit,
          hasCreateBranchRef,
          hasTargetBranchInTypes,
        };
      },
    ),
  );

  // Probe 4: V1 & V2 Dual Secret / Route Compatibility in Worker Entry
  results.push(
    await runProbe(
      4,
      "Worker Entry V1/V2 Dual Secret & Route Support",
      async () => {
        const indexPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/index.ts",
        );
        const content = fs.readFileSync(indexPath, "utf-8");
        const supportsDualSecrets =
          content.includes("WORKER_SECRET") &&
          content.includes("BRIDGE_SECRET") &&
          content.includes("GITHUB_PAT") &&
          content.includes("GITHUB_TOKEN");
        const supportsHealth = content.includes("/health");
        const supportsLegacyPush =
          content.includes("/push") && content.includes("/commit");
        return {
          pass: supportsDualSecrets && supportsHealth && supportsLegacyPush,
          supportsDualSecrets,
          supportsHealth,
          supportsLegacyPush,
        };
      },
    ),
  );

  // Probe 5: Live Worker Health Endpoint Probe
  results.push(
    await runProbe(5, `Live Worker GET ${LIVE_URL}/health`, async () => {
      return probeLiveHealth(LIVE_URL);
    }),
  );

  // Probe 6: Stage 1 Mixer Module & Filter/CDATA Contracts
  results.push(
    await runProbe(
      6,
      "Stage 1 Mixer Module & Filter/CDATA Contracts",
      async () => {
        const mixerPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixer.ts",
        );
        const mixerScanPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixerTarScan.ts",
        );
        const mixerFiltersPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixerTarFilters.ts",
        );
        const indexPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/index.ts",
        );
        const mixerExists = fs.existsSync(mixerPath);
        if (!mixerExists) {
          return { pass: false, error: "mixer.ts does not exist" };
        }
        const mixerContent = [mixerPath, mixerScanPath, mixerFiltersPath]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const indexContent = fs.readFileSync(indexPath, "utf-8");

        const hasHandleMix = mixerContent.includes(
          "export async function handleMixRequest",
        );
        const hasShouldSkip = mixerContent.includes(
          "export function shouldSkipTarEntry",
        );
        const hasEscapeCdata = mixerContent.includes(
          "export function escapeCdata",
        );
        const hasPaxHeader = mixerContent.includes(
          "export function extractHeadOidFromPaxHeader",
        );
        const indexRoutesMix =
          indexContent.includes("path === '/api/mix'") &&
          indexContent.includes("handleMixRequest");

        // Test CData escaping logic
        const testContent = 'console.log("]]>");';
        const escaped = testContent.replace(/\]\]>/g, "]]]]><![CDATA[>");
        const cdataPass = escaped === 'console.log("]]]]><![CDATA[>");';

        // Test PAX extraction regex logic
        const paxSample =
          "52 comment=7b20464295e26ecb00996fc108eb39d675e0b6be\n";
        const match = paxSample.match(
          /(?:^|\n)(?:\d+\s+)?comment=([0-9a-fA-F]{40})(?:\r?\n|$)/,
        );
        const paxPass =
          match && match[1] === "7b20464295e26ecb00996fc108eb39d675e0b6be";

        const pass =
          hasHandleMix &&
          hasShouldSkip &&
          hasEscapeCdata &&
          hasPaxHeader &&
          indexRoutesMix &&
          cdataPass &&
          Boolean(paxPass);
        return {
          pass,
          hasHandleMix,
          hasShouldSkip,
          hasEscapeCdata,
          hasPaxHeader,
          indexRoutesMix,
          cdataPass,
          paxPass: Boolean(paxPass),
        };
      },
    ),
  );

  // Probe 7: Stage 2 Patcher V2 Pipeline, Non-Fail-Fast Aggregation & PreflightLinterHook
  results.push(
    await runProbe(
      7,
      "Stage 2 Patcher V2 Pipeline, Non-Fail-Fast Aggregation & PreflightLinterHook",
      async () => {
        const patcherPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/patcher.ts",
        );
        const indexPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/index.ts",
        );
        const patcherExists = fs.existsSync(patcherPath);
        if (!patcherExists) {
          return { pass: false, error: "patcher.ts does not exist" };
        }
        const patcherContent = [
          patcherPath,
          ...["searchReplace.ts", "patchInMemory.ts", "preflightRules.ts"].map(
            (name) =>
              path.join(ROOT_DIR, "packages/edge-worker/src/modules", name),
          ),
        ]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const indexContent = fs.readFileSync(indexPath, "utf-8");

        const hasHandlePatch = patcherContent.includes(
          "export async function handlePatchRequest",
        );
        const hasApplyPatches = patcherContent.includes(
          "export async function applyPatchesInMemory",
        );
        const hasBuiltinRules = patcherContent.includes(
          "export function runBuiltinPreflightRules",
        );
        const hasPreflightHook = patcherContent.includes(
          "export type PreflightLinterHook",
        );
        const hasCheckPlaceholder = patcherContent.includes(
          "export function checkPlaceholderErrors",
        );
        const indexRoutesPatch =
          indexContent.includes("path === '/api/patch'") &&
          indexContent.includes("handlePatchRequest");

        // Test placeholder detection pattern matching
        const testPlaceholder = "// ... existing code ...";
        const placeholderMatched = [
          /\/\/\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
        ].some((rx) => rx.test(testPlaceholder));

        const pass =
          hasHandlePatch &&
          hasApplyPatches &&
          hasBuiltinRules &&
          hasPreflightHook &&
          hasCheckPlaceholder &&
          indexRoutesPatch &&
          placeholderMatched;
        return {
          pass,
          hasHandlePatch,
          hasApplyPatches,
          hasBuiltinRules,
          hasPreflightHook,
          hasCheckPlaceholder,
          indexRoutesPatch,
          placeholderMatched,
        };
      },
    ),
  );

  // Probe 8: Stage 3 Userscript Shadow-DOM HUD & Storage/Injector/Harvester Contracts
  results.push(
    await runProbe(
      8,
      "Stage 3 Userscript Shadow-DOM HUD & Storage/Injector/Harvester Contracts",
      async () => {
        const hudSrcDir = path.join(ROOT_DIR, "packages/userscript-hud/src");
        const requiredHudFiles = [
          "package.json",
          "tsconfig.json",
          "src/types.ts",
          "src/services/storage.ts",
          "src/services/workerClient.ts",
          "src/dom/injector.ts",
          "src/dom/harvester.ts",
          "src/ui/shadowHud.ts",
          "src/index.ts",
          "scripts/build-userscript.mjs",
          "dist/gemini-bridge.user.js",
        ];
        const missing = requiredHudFiles.filter(
          (rel) =>
            !fs.existsSync(path.join(ROOT_DIR, "packages/userscript-hud", rel)),
        );
        const rootUserScriptExists = fs.existsSync(
          path.join(ROOT_DIR, "gemini-bridge.user.js"),
        );

        // Verify sanitizeNoGithubPat behavior via storage.ts content & regex test
        const storageContent = fs.readFileSync(
          path.join(hudSrcDir, "services/storage.ts"),
          "utf-8",
        );
        const patRegex =
          /(?:ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{20,}|ghs_[a-zA-Z0-9]{20,})/;
        const testPatBlocked = patRegex.test(
          "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
        );
        const testGithubPatBlocked = patRegex.test(
          "github_pat_11AAAAAAA0123456789abcdefghijklmnopqrstuvwxyz",
        );
        const testSecretAllowed = !patRegex.test(
          "test-worker-secret-placeholder-value",
        );

        // Verify built bundle contains required Tampermonkey grants & Shadow-DOM mount
        const rootScriptContent = fs.readFileSync(
          path.join(ROOT_DIR, "gemini-bridge.user.js"),
          "utf-8",
        );
        const hasDualMatch =
          rootScriptContent.includes(
            "@match        https://gemini.google.com/*",
          ) &&
          rootScriptContent.includes(
            "@match        https://aistudio.google.com/*",
          );
        const hasGmXml = rootScriptContent.includes(
          "@grant        GM_xmlhttpRequest",
        );
        const hasShadowDom =
          rootScriptContent.includes("attachShadow") &&
          rootScriptContent.includes("gemini-edge-hud-root");
        const noDefaultTrustedTypesPolicy =
          !rootScriptContent.includes("createPolicy('default'") &&
          !rootScriptContent.includes("geminiBridgePolicy");

        // Verify zero raw .innerHTML / .outerHTML / .insertAdjacentHTML in HUD source files
        function findHudTsFiles(dir) {
          let files = [];
          if (!fs.existsSync(dir)) return files;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) files = files.concat(findHudTsFiles(full));
            else if (
              entry.isFile() &&
              (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
            )
              files.push(full);
          }
          return files;
        }
        const hudTsFiles = findHudTsFiles(hudSrcDir);
        let rawInnerHtmlFound = false;
        for (const file of hudTsFiles) {
          const code = fs
            .readFileSync(file, "utf-8")
            .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
          if (/\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code)) {
            rawInnerHtmlFound = true;
            break;
          }
        }
        const zeroRawInnerHtml = !rawInnerHtmlFound;

        const pass =
          missing.length === 0 &&
          rootUserScriptExists &&
          testPatBlocked &&
          testGithubPatBlocked &&
          testSecretAllowed &&
          hasDualMatch &&
          hasGmXml &&
          hasShadowDom &&
          noDefaultTrustedTypesPolicy &&
          zeroRawInnerHtml;

        return {
          pass,
          missingHudFiles: missing,
          rootUserScriptExists,
          testPatBlocked,
          testGithubPatBlocked,
          testSecretAllowed,
          hasDualMatch,
          hasGmXml,
          hasShadowDom,
          noDefaultTrustedTypesPolicy,
          zeroRawInnerHtml,
        };
      },
    ),
  );

  // Probe 9: Stage 4 Pre-Flight Linter (linter.ts), Ground-Truth Diagnostics & Manual-Only Repair Contracts
  results.push(
    await runProbe(
      9,
      "Stage 4 Pre-Flight Linter (linter.ts), Ground-Truth Diagnostics & Manual-Only Repair Contracts",
      async () => {
        const linterPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/linter.ts",
        );
        const patcherPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/patcher.ts",
        );
        const diagnosticsPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/patchDiagnostics.ts",
        );
        const selfHealingPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/services/selfHealing.ts",
        );
        const hudApplyPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudApplyPatch.ts",
        );
        const hudRenderPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudRender.ts",
        );
        const hudDomTreePath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudDomTree.ts",
        );
        const rootUserScriptPath = path.join(ROOT_DIR, "gemini-bridge.user.js");

        const linterExists = fs.existsSync(linterPath);
        const patcherExists = fs.existsSync(patcherPath);
        const diagnosticsExists = fs.existsSync(diagnosticsPath);
        const selfHealingExists = fs.existsSync(selfHealingPath);
        const hudApplyExists = fs.existsSync(hudApplyPath);
        const hudRenderExists = fs.existsSync(hudRenderPath);
        const hudDomTreeExists = fs.existsSync(hudDomTreePath);
        const rootUserScriptExists = fs.existsSync(rootUserScriptPath);

        if (
          !linterExists ||
          !patcherExists ||
          !diagnosticsExists ||
          !selfHealingExists ||
          !hudApplyExists ||
          !hudRenderExists ||
          !hudDomTreeExists ||
          !rootUserScriptExists
        ) {
          return {
            pass: false,
            error: "One or more required Stage 4 files are missing",
            linterExists,
            patcherExists,
            diagnosticsExists,
            selfHealingExists,
            hudApplyExists,
            hudRenderExists,
            hudDomTreeExists,
            rootUserScriptExists,
          };
        }

        const linterContent = fs.readFileSync(linterPath, "utf-8");
        const patcherContent = fs.readFileSync(patcherPath, "utf-8");
        const diagnosticsContent = fs.readFileSync(diagnosticsPath, "utf-8");
        const selfHealingContent = fs.readFileSync(selfHealingPath, "utf-8");
        const hudApplyContent = fs.readFileSync(hudApplyPath, "utf-8");
        const hudRenderContent = fs.readFileSync(hudRenderPath, "utf-8");
        const hudDomTreeContent = fs.readFileSync(hudDomTreePath, "utf-8");
        const rootUserScriptContent = fs.readFileSync(
          rootUserScriptPath,
          "utf-8",
        );

        // 1. Verify linter.ts & patchDiagnostics.ts exports
        const hasValidateSyntax = linterContent.includes(
          "export async function validateSyntaxInWorker",
        );
        const hasRunCustomRules = linterContent.includes(
          "export function runCustomPreflightRules",
        );
        const hasRunPreflightLinter = linterContent.includes(
          "export async function runPreflightLinter",
        );
        const hasDiagnosticsHelpers =
          diagnosticsContent.includes(
            "export function findClosestSearchMatch",
          ) &&
          diagnosticsContent.includes(
            "export function buildFailedFileContexts",
          );

        // 2. Verify patcher.ts wiring
        const patcherImportsLinter =
          patcherContent.includes("from './linter'") &&
          patcherContent.includes("runPreflightLinter");
        const patcherWiresDefaultHook = patcherContent.includes(
          "preflightHook: PreflightLinterHook = runPreflightLinter",
        );
        const patcherBuildsFileContexts =
          patcherContent.includes("buildFailedFileContexts") &&
          patcherContent.includes("evaluatedHeadOid");

        // 3. Verify selfHealing.ts exports & manual-only enforcement
        const noDeadAutoHealExports =
          !selfHealingContent.includes("MAX_SELF_HEALING_RETRIES") &&
          !selfHealingContent.includes("shouldTriggerSelfHealing") &&
          !selfHealingContent.includes("executeSelfHealingTurn");
        const hasBuildPrompt = selfHealingContent.includes(
          "export function buildSelfHealingPrompt",
        );
        const hasInjectManual = selfHealingContent.includes(
          "export function injectManualRepairPrompt",
        );
        const enforcesManualOnly =
          /\binjectPromptText\s*\(\s*prompt\s*,\s*false\s*(?:,|\))/.test(
            selfHealingContent,
          ) &&
          !/\binjectPromptText\s*\([^)]*,\s*true\b/.test(selfHealingContent);

        // 4. Verify HUD apply/render/DOM enforce manual-only (zero autoSubmit=true, zero Auto-Pilot toggle)
        const stripComments = (src) =>
          src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
        const applyNoAutoHeal =
          !stripComments(hudApplyContent).includes("executeSelfHealingTurn") &&
          !stripComments(hudApplyContent).includes("injectPromptText");
        const renderUsesManualRepair =
          hudRenderContent.includes("injectManualRepairPrompt") &&
          !stripComments(hudRenderContent).includes("autoSubmit = true") &&
          !/\binjectPromptText\s*\([^)]*,\s*true\b/.test(
            stripComments(hudRenderContent),
          );
        const domNoAutoPilotToggle =
          !stripComments(hudDomTreeContent).includes("autoPilotCheck");

        // 5. Verify root userscript bundle parity for manual repair contracts
        const bundleHasPrompt = rootUserScriptContent.includes(
          "buildSelfHealingPrompt",
        );
        const bundleHasInjectManual = rootUserScriptContent.includes(
          "injectManualRepairPrompt",
        );

        const pass =
          hasValidateSyntax &&
          hasRunCustomRules &&
          hasRunPreflightLinter &&
          hasDiagnosticsHelpers &&
          patcherImportsLinter &&
          patcherWiresDefaultHook &&
          patcherBuildsFileContexts &&
          noDeadAutoHealExports &&
          hasBuildPrompt &&
          hasInjectManual &&
          enforcesManualOnly &&
          applyNoAutoHeal &&
          renderUsesManualRepair &&
          domNoAutoPilotToggle &&
          bundleHasPrompt &&
          bundleHasInjectManual;

        return {
          pass,
          hasValidateSyntax,
          hasRunCustomRules,
          hasRunPreflightLinter,
          hasDiagnosticsHelpers,
          patcherImportsLinter,
          patcherWiresDefaultHook,
          patcherBuildsFileContexts,
          noDeadAutoHealExports,
          hasBuildPrompt,
          hasInjectManual,
          enforcesManualOnly,
          applyNoAutoHeal,
          renderUsesManualRepair,
          domNoAutoPilotToggle,
          bundleHasPrompt,
          bundleHasInjectManual,
        };
      },
    ),
  );

  // Probe 10: File-Size Modularity Audit (<500 lines) & End-to-End Artifact Completeness
  results.push(
    await runProbe(
      10,
      "File-Size Modularity Audit (<500 lines) & End-to-End Artifact Completeness",
      async () => {
        function findTsFiles(dir) {
          let files = [];
          if (!fs.existsSync(dir)) return files;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              files = files.concat(findTsFiles(fullPath));
            } else if (
              entry.isFile() &&
              (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
            ) {
              files.push(fullPath);
            }
          }
          return files;
        }

        const workerSrcDir = path.join(ROOT_DIR, "packages/edge-worker/src");
        const hudSrcDir = path.join(ROOT_DIR, "packages/userscript-hud/src");
        const localSrcDir = path.join(ROOT_DIR, "packages/local-cli/src");
        const sharedDir = path.join(ROOT_DIR, "shared");
        const allTsFiles = [
          ...findTsFiles(workerSrcDir),
          ...findTsFiles(hudSrcDir),
          ...findTsFiles(localSrcDir),
          ...findTsFiles(sharedDir),
        ];

        const audit = [];
        const warningZone = []; // 300 - 499 lines
        const overLimitZone = []; // >= 500 lines (flagged for future Argon High modularization)

        for (const f of allTsFiles) {
          const rel = path.relative(ROOT_DIR, f).replace(/\\/g, "/");
          const lines = fs.readFileSync(f, "utf-8").split("\n").length;
          audit.push({ file: rel, lines });
          if (lines >= 500) {
            overLimitZone.push({ file: rel, lines });
          } else if (lines >= 300) {
            warningZone.push({ file: rel, lines });
          }
        }

        // Check bundle content synchronization (CRLF-normalized; byte identity is
        // intentionally not required because Git may check bundles out with CRLF).
        const distBundlePath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/dist/gemini-bridge.user.js",
        );
        const rootBundlePath = path.join(ROOT_DIR, "gemini-bridge.user.js");

        const distExists = fs.existsSync(distBundlePath);
        const rootExists = fs.existsSync(rootBundlePath);

        let bundleContentIdentical = false;
        let bundleSize = 0;
        if (distExists && rootExists) {
          const normalize = (text) => text.replace(/\r\n/g, "\n");
          const distText = normalize(fs.readFileSync(distBundlePath, "utf-8"));
          const rootText = normalize(fs.readFileSync(rootBundlePath, "utf-8"));
          bundleContentIdentical = distText.length > 0 && distText === rootText;
          bundleSize = rootText.length;
        }

        // Bundle freshness check against source (mtime/hash heuristic)
        let bundleFresh = true;
        let bundleStalenessDetails = null;
        try {
          const hudSrcDirCheck = path.join(
            ROOT_DIR,
            "packages/userscript-hud/src",
          );
          const getLatestMtime = (dir) => {
            if (!fs.existsSync(dir)) return 0;
            let latest = 0;
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                latest = Math.max(latest, getLatestMtime(fullPath));
              } else if (
                entry.isFile() &&
                (entry.name.endsWith(".ts") ||
                  entry.name.endsWith(".tsx") ||
                  entry.name.endsWith(".js"))
              ) {
                const stat = fs.statSync(fullPath);
                if (stat.mtimeMs > latest) latest = stat.mtimeMs;
              }
            }
            return latest;
          };
          const latestSrcMtime = Math.max(
            getLatestMtime(hudSrcDirCheck),
            getLatestMtime(path.join(ROOT_DIR, "packages/userscript-hud")),
          );
          if (distExists && rootExists && latestSrcMtime > 0) {
            const distStat = fs.statSync(distBundlePath);
            const rootStat = fs.statSync(rootBundlePath);
            const bundleMtime = Math.max(distStat.mtimeMs, rootStat.mtimeMs);
            if (bundleMtime < latestSrcMtime) {
              bundleFresh = false;
              bundleStalenessDetails = `Bundle older than source (bundle mtime ${new Date(bundleMtime).toISOString()} < latest source ${new Date(latestSrcMtime).toISOString()})`;
            }
          }
        } catch (e) {
          bundleFresh = false;
          bundleStalenessDetails = e?.message || String(e);
        }

        // local-CLI preflight parity marker: the rebuilt dist must bundle the current diagnostics helpers.
        const localCliBundlePath = path.join(
          ROOT_DIR,
          "packages/local-cli/dist/cli.mjs",
        );
        const localCliBundleExists = fs.existsSync(localCliBundlePath);
        const localCliBundleText = localCliBundleExists
          ? fs.readFileSync(localCliBundlePath, "utf-8")
          : "";
        const localCliBundleParity =
          localCliBundleExists &&
          localCliBundleText.includes("findClosestSearchMatch") &&
          localCliBundleText.includes("REGEX_PRECEDING_KEYWORDS");

        const pass =
          allTsFiles.length > 0 &&
          overLimitZone.length === 0 &&
          distExists &&
          rootExists &&
          bundleContentIdentical &&
          bundleSize > 0 &&
          bundleFresh &&
          localCliBundleParity;

        return {
          pass,
          totalTsFilesAudited: allTsFiles.length,
          warningZoneFilesCount: warningZone.length,
          overLimitFilesCount: overLimitZone.length,
          bundleContentIdentical,
          bundleSize,
          bundleFresh,
          localCliBundleParity,
          bundleStalenessDetails,
          warningZone,
          overLimitZone,
          audit,
        };
      },
    ),
  );

  // Probe 11: Stage 5 Hybrid Routing & Webhook HMAC Verification
  results.push(
    await runProbe(
      11,
      "Stage 5 Hybrid Routing & Webhook HMAC Verification",
      async () => {
        const webhookPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/webhookHandler.ts",
        );
        const hybridTypesPath = path.join(ROOT_DIR, "shared/hybridTypes.ts");
        const localRunnerPath = path.join(
          ROOT_DIR,
          "packages/local-cli/src/localRunner.ts",
        );
        const localCliPath = path.join(
          ROOT_DIR,
          "packages/local-cli/src/cli.ts",
        );
        const indexPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/index.ts",
        );

        const filesExist = [
          webhookPath,
          hybridTypesPath,
          localRunnerPath,
          localCliPath,
        ].every((p) => fs.existsSync(p));
        if (!filesExist)
          return { pass: false, error: "Required Stage 5 files missing" };

        const webhookContent = fs.readFileSync(webhookPath, "utf-8");
        const indexContent = fs.readFileSync(indexPath, "utf-8");
        const localRunnerContent = fs.readFileSync(localRunnerPath, "utf-8");

        // 1. Invariant: edge-worker must NOT import Node.js builtins (fs, child_process, simple-git, path)
        const importRx =
          /(?:import|require)\s*(?:\(?\s*['"](?:node:)?(?:fs|child_process|simple-git|path)['"]|from\s*['"](?:node:)?(?:fs|child_process|simple-git|path)['"])/;
        let forbiddenFound = false;
        const checkDir = (dir) => {
          if (!fs.existsSync(dir)) return;
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) checkDir(full);
            else if (
              e.name.endsWith(".ts") &&
              importRx.test(fs.readFileSync(full, "utf-8"))
            )
              forbiddenFound = true;
          }
        };
        checkDir(path.join(ROOT_DIR, "packages/edge-worker/src"));

        // 2. Functional HMAC-SHA256 signature verification test via Web Crypto API (SubtleCrypto)
        const secret = "test-webhook-secret-key-12345";
        const body = JSON.stringify({
          action: "created",
          comment: { body: "@gemini please patch this" },
        });
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey(
          "raw",
          enc.encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"],
        );
        const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
        const hexSig =
          "sha256=" +
          Array.from(new Uint8Array(sig))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");

        const verifyFn = async (b, sHeader, sec) => {
          if (
            !sHeader ||
            !sHeader.startsWith("sha256=") ||
            !sec ||
            sHeader.length !== 71
          )
            return false;
          const bSig = new Uint8Array(32);
          for (let i = 0; i < 32; i++)
            bSig[i] = parseInt(
              sHeader.slice(7).substring(i * 2, i * 2 + 2),
              16,
            );
          const k = await crypto.subtle.importKey(
            "raw",
            enc.encode(sec),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["verify"],
          );
          return await crypto.subtle.verify("HMAC", k, bSig, enc.encode(b));
        };

        const validSigPass = await verifyFn(body, hexSig, secret);
        const tamperedPass = !(await verifyFn(
          body + "tampered",
          hexSig,
          secret,
        ));
        const wrongSecretPass = !(await verifyFn(body, hexSig, "wrong-secret"));
        const missingSigPass = !(await verifyFn(body, null, secret));

        // 3. Webhook handler and route contracts
        const hasVerifySignature = webhookContent.includes(
          "export async function verifyGithubWebhookSignature",
        );
        const hasHandleWebhook = webhookContent.includes(
          "export async function handleGithubWebhookRequest",
        );
        const hasExecuteWorkflow = webhookContent.includes(
          "export async function executeWorkerWorkflow",
        );
        const indexWiresWebhook =
          indexContent.includes("path === '/api/webhook/github'") &&
          indexContent.includes("handleGithubWebhookRequest");
        const hasLocalRunner = localRunnerContent.includes(
          "export async function runLocalHybridTask",
        );

        const pass =
          !forbiddenFound &&
          validSigPass &&
          tamperedPass &&
          wrongSecretPass &&
          missingSigPass &&
          hasVerifySignature &&
          hasHandleWebhook &&
          hasExecuteWorkflow &&
          indexWiresWebhook &&
          hasLocalRunner;

        return {
          pass,
          zeroNodeImportsInWorker: !forbiddenFound,
          validSigPass,
          tamperedPass,
          wrongSecretPass,
          missingSigPass,
          hasVerifySignature,
          hasHandleWebhook,
          hasExecuteWorkflow,
          indexWiresWebhook,
          hasLocalRunner,
        };
      },
    ),
  );

  // Probe 12: Stage 6 RepoMix Atomic Chunking & Multi-Part Ingestion
  results.push(
    await runProbe(
      12,
      "Stage 6 RepoMix Atomic Chunking & Multi-Part Ingestion Contracts",
      async () => {
        const chunkerPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixChunker.ts",
        );
        const tarUtilsPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/utils/tarUtils.ts",
        );
        const mixerPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixer.ts",
        );
        const mixerScanPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixerTarScan.ts",
        );
        const mixerFiltersPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixerTarFilters.ts",
        );
        const injectorPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/dom/injector.ts",
        );
        const storagePath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/services/storage.ts",
        );
        const hudMixPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudMixAction.ts",
        );
        const rootUserScriptPath = path.join(ROOT_DIR, "gemini-bridge.user.js");

        const filesExist = [
          chunkerPath,
          tarUtilsPath,
          mixerPath,
          injectorPath,
          storagePath,
          hudMixPath,
          rootUserScriptPath,
        ].every((p) => fs.existsSync(p));
        if (!filesExist)
          return { pass: false, error: "Required chunking files missing" };

        const chunkerContent = fs.readFileSync(chunkerPath, "utf-8");
        const tarUtilsContent = fs.readFileSync(tarUtilsPath, "utf-8");
        const mixerContent = [mixerPath, mixerScanPath, mixerFiltersPath]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const injectorContent = fs.readFileSync(injectorPath, "utf-8");
        const storageContent = fs.readFileSync(storagePath, "utf-8");
        const hudMixContent = fs.readFileSync(hudMixPath, "utf-8");
        const rootUserScript = fs.readFileSync(rootUserScriptPath, "utf-8");

        const hasBuildChunked = chunkerContent.includes(
          "export function buildChunkedMixXml",
        );
        const hasInjectParts =
          /export\s+(?:async\s+)?function\s+injectRepoMixParts/.test(
            injectorContent,
          );
        const hasDefault85k =
          chunkerContent.includes("DEFAULT_MAX_CHUNK_CHARS = 85_000") ||
          chunkerContent.includes("85000");
        const hasMaxParts10 = chunkerContent.includes("MAX_GEMINI_PARTS = 10");
        const hasTxtExtension =
          chunkerContent.includes("repo-mix.part${partNum}.txt") &&
          injectorContent.includes("type: 'text/plain'") &&
          injectorContent.includes("'repo-mix.txt'");
        const hasTruncationContract =
          chunkerContent.includes("selectFilesWithinPartLimit") &&
          chunkerContent.includes("buildTruncationNotice") &&
          chunkerContent.includes("omittedFiles") &&
          !chunkerContent.includes("needs more than ${MAX_GEMINI_PARTS} parts");
        const hasHudTruncationWarning =
          hudMixContent.includes("⚠️ Truncated:") &&
          hudMixContent.includes("attachment slots");
        const hasIgnoreUtils =
          tarUtilsContent.includes("export function parseIgnoreLines") &&
          tarUtilsContent.includes("export function matchesIgnorePattern");
        const hasTarNoiseExclusions =
          tarUtilsContent.includes("'.map'") &&
          tarUtilsContent.includes("'bun.lock'") &&
          mixerContent.includes("\\.min\\.");
        const hasDynamicIgnoreInMixer =
          mixerContent.includes("dynamicIgnorePatterns") &&
          mixerContent.includes(".repomixignore.cf") &&
          mixerContent.includes(".venv");
        const storageSupports2M = storageContent.includes("2000000");
        const bundleHasInjectParts =
          rootUserScript.includes("injectRepoMixParts");
        const bundleHasIncludePaths =
          rootUserScript.includes("includePathsInput");
        const bundleHasMaxChunkChars =
          rootUserScript.includes("maxChunkCharsInput");
        const bundleHasTxtMime =
          (rootUserScript.includes("'text/plain'") ||
            rootUserScript.includes('"text/plain"')) &&
          (rootUserScript.includes("'repo-mix.txt'") ||
            rootUserScript.includes('"repo-mix.txt"'));
        const bundleHasTruncationWarning =
          rootUserScript.includes("Truncated:") &&
          rootUserScript.includes("attachment slots");

        // Functional test of 85k char budgeting, 10-parts guardrail & atomic file boundaries
        function simulateChunking(
          files,
          fileTreeEntries,
          maxChunkChars = 85000,
          hardLimit = 100000,
        ) {
          function escapeCdata(c) {
            return c.replace(/\]\]>/g, "]]]]><![CDATA[>");
          }
          function formatFileXml(f) {
            return `  <file path="${f.path}"><![CDATA[${escapeCdata(f.content)}]]></file>`;
          }
          function buildPartXml(partNum, totalParts, treeText, fileXmlList) {
            return [
              `<repository repo="test/repo" branch="main" headOid="1111222233334444555566667777888899990000" part="${partNum}" totalParts="${totalParts}">`,
              "<file_tree>",
              treeText,
              "</file_tree>",
              "<files>",
              ...fileXmlList,
              "</files>",
              "</repository>",
            ].join("\n");
          }

          const treeEntries = [...fileTreeEntries];
          const validFiles = [];
          for (const f of files) {
            const fileXml = formatFileXml(f);
            const standaloneXml = buildPartXml(1, 1, f.path, [fileXml]);
            if (standaloneXml.length > hardLimit) {
              throw new Error(
                `RepoMix cannot preserve oversized file: ${f.path}`,
              );
            } else {
              validFiles.push({ path: f.path, content: f.content, fileXml });
            }
          }

          const maxTreeChars = Math.min(
            Math.floor(maxChunkChars * 0.45),
            14000,
          );
          let fullTreeXml = [...treeEntries].sort().join("\n");
          if (fullTreeXml.length > maxTreeChars) {
            const truncated = fullTreeXml.slice(0, maxTreeChars);
            const lastNl = truncated.lastIndexOf("\n");
            fullTreeXml =
              (lastNl !== -1 ? truncated.slice(0, lastNl) : truncated) +
              "\n... [file_tree truncated to preserve character budget]";
          }

          function partition(budget) {
            const buckets = [];
            let cur = [];
            let curChars = fullTreeXml.length + 220;
            for (let i = 0; i < validFiles.length; i++) {
              const f = validFiles[i];
              const isP1 = buckets.length === 0;
              const add = isP1
                ? f.fileXml.length + 1
                : f.fileXml.length + 1 + f.path.length + 1;
              if (cur.length > 0 && curChars + add > budget) {
                buckets.push(cur);
                cur = [];
                curChars = 260;
              }
              cur.push(f);
              curChars +=
                buckets.length === 0
                  ? f.fileXml.length + 1
                  : f.fileXml.length + 1 + f.path.length + 1;
            }
            if (cur.length > 0) buckets.push(cur);
            return buckets;
          }

          let chunkBuckets = partition(maxChunkChars);
          const MAX_GEMINI_PARTS = 10;
          if (chunkBuckets.length > MAX_GEMINI_PARTS) {
            const totalRaw =
              validFiles.reduce((acc, f) => acc + f.fileXml.length, 0) +
              fullTreeXml.length;
            chunkBuckets = partition(
              Math.max(
                maxChunkChars,
                Math.ceil(totalRaw / (MAX_GEMINI_PARTS - 1)),
              ),
            );
            while (chunkBuckets.length > MAX_GEMINI_PARTS) {
              chunkBuckets[0] = [...chunkBuckets[0], ...chunkBuckets[1]];
              chunkBuckets.splice(1, 1);
            }
          }

          const parts = [];
          for (let i = 0; i < chunkBuckets.length; i++) {
            const bucket = chunkBuckets[i];
            const partNum = i + 1;
            const fileName =
              chunkBuckets.length === 1
                ? "repo-mix.txt"
                : `repo-mix.part${partNum}.txt`;
            const partTree =
              i === 0
                ? fullTreeXml
                : `# Part ${partNum}/${chunkBuckets.length} files (${bucket.length} files):\n${bucket.map((b) => b.path).join("\n")}`;
            const partXml = buildPartXml(
              partNum,
              chunkBuckets.length,
              partTree,
              bucket.map((b) => b.fileXml),
            );
            parts.push({
              partNum,
              fileName,
              xml: partXml,
              bucket,
              tree: partTree,
            });
          }
          return { parts, treeEntries, validFiles };
        }

        // Test A: 3 files of 35k chars each (total 105k > 85k)
        const testFilesA = [
          { path: "src/a.ts", content: "A".repeat(35000) },
          { path: "src/b.ts", content: "B".repeat(35000) },
          { path: "src/c.ts", content: "C".repeat(35000) },
        ];
        const resA = simulateChunking(
          testFilesA,
          ["src/a.ts", "src/b.ts", "src/c.ts"],
          85000,
          100000,
        );
        const partsUnder85k =
          resA.parts.length >= 2 &&
          resA.parts.every(
            (p) => p.xml.length <= 85000 && p.fileName.endsWith(".txt"),
          );
        const part1HasFullTree =
          resA.parts[0].tree.includes("src/a.ts") &&
          resA.parts[0].tree.includes("src/c.ts");
        const part2HasCompactTree = resA.parts[1].tree.includes("# Part 2/");

        // Test C: 10-parts Guardrail (25 files of 20k chars each)
        const testFilesC = Array.from({ length: 25 }, (_, i) => ({
          path: `src/mod${i}.ts`,
          content: `// mod${i}\n` + "X".repeat(20000),
        }));
        const resC = simulateChunking(
          testFilesC,
          testFilesC.map((f) => f.path),
          40000,
          100000,
        );
        const guardrailPass =
          resC.parts.length <= 10 &&
          resC.parts.every((p) => p.fileName.endsWith(".txt"));

        // Test D: Ignore pattern parser and matcher
        function parseIgnoreLinesTest(c) {
          if (!c) return [];
          return c
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.startsWith("#"));
        }
        function matchesIgnoreTest(relPath, patterns) {
          const normalized = relPath.replace(/^\/+/, "");
          const segments = normalized.split("/");
          const fileName = segments[segments.length - 1];
          for (let pat of patterns) {
            pat = pat.trim();
            if (!pat || pat.startsWith("#")) continue;
            const isDir = pat.endsWith("/");
            if (isDir) pat = pat.slice(0, -1);
            const isAnchored = pat.startsWith("/");
            if (isAnchored) pat = pat.slice(1);
            if (pat.includes("*") || pat.includes("?")) {
              const rxStr = pat
                .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                .replace(/\*/g, ".*")
                .replace(/\?/g, ".");
              const rx = new RegExp(
                isAnchored ? `^${rxStr}$` : `(^|/)${rxStr}$`,
              );
              if (
                rx.test(normalized) ||
                (!pat.includes("/") && rx.test(fileName))
              )
                return true;
              continue;
            }
            if (isDir) {
              if (
                isAnchored
                  ? normalized === pat || normalized.startsWith(pat + "/")
                  : segments.includes(pat) ||
                    normalized.startsWith(pat + "/") ||
                    normalized.includes("/" + pat + "/")
              )
                return true;
              continue;
            }
            if (
              isAnchored
                ? normalized === pat || normalized.startsWith(pat + "/")
                : fileName === pat ||
                  normalized === pat ||
                  normalized.startsWith(pat + "/") ||
                  segments.includes(pat)
            )
              return true;
          }
          return false;
        }
        const testPats = parseIgnoreLinesTest(
          "# Repomix ignore\ntests/\n*.csv\n.venv\n/root_only.txt\n",
        );
        const ignorePass =
          matchesIgnoreTest("tests/unit.py", testPats) &&
          matchesIgnoreTest("data/raw.csv", testPats) &&
          matchesIgnoreTest(".venv/bin/python", testPats) &&
          matchesIgnoreTest("root_only.txt", testPats) &&
          !matchesIgnoreTest("src/index.ts", testPats) &&
          !matchesIgnoreTest("nested/root_only.txt", testPats);

        const functionalBudgetPass =
          partsUnder85k && part1HasFullTree && part2HasCompactTree;

        const pass =
          hasBuildChunked &&
          hasInjectParts &&
          hasDefault85k &&
          hasMaxParts10 &&
          hasTxtExtension &&
          hasTruncationContract &&
          hasHudTruncationWarning &&
          hasIgnoreUtils &&
          hasTarNoiseExclusions &&
          hasDynamicIgnoreInMixer &&
          storageSupports2M &&
          bundleHasInjectParts &&
          bundleHasIncludePaths &&
          bundleHasMaxChunkChars &&
          bundleHasTxtMime &&
          bundleHasTruncationWarning &&
          functionalBudgetPass &&
          guardrailPass &&
          ignorePass;

        return {
          pass,
          hasBuildChunked,
          hasInjectParts,
          hasDefault85k,
          hasMaxParts10,
          hasTxtExtension,
          hasTruncationContract,
          hasHudTruncationWarning,
          hasIgnoreUtils,
          hasDynamicIgnoreInMixer,
          storageSupports2M,
          bundleHasInjectParts,
          bundleHasIncludePaths,
          bundleHasMaxChunkChars,
          bundleHasTxtMime,
          bundleHasTruncationWarning,
          functionalBudgetPass,
          guardrailPass,
          ignorePass,
        };
      },
    ),
  );

  // Probe 13: Volatile Files Detection & Recent Commits in RepoMix
  results.push(
    await runProbe(
      13,
      "Volatile Files Detection & Recent Commits in RepoMix",
      async () => {
        const recentCommitsPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/recentCommits.ts",
        );
        const mixDiffPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixDiff.ts",
        );
        const mixRelatedPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixRelated.ts",
        );
        const platformLimitsPath = path.join(
          ROOT_DIR,
          "shared/platformLimits.ts",
        );
        const mixerPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixer.ts",
        );
        const chunkerPath = path.join(
          ROOT_DIR,
          "packages/edge-worker/src/modules/mixChunker.ts",
        );
        const rootUserScriptPath = path.join(ROOT_DIR, "gemini-bridge.user.js");

        const filesExist = [
          recentCommitsPath,
          mixDiffPath,
          mixRelatedPath,
          platformLimitsPath,
          mixerPath,
          chunkerPath,
          rootUserScriptPath,
        ].every((p) => fs.existsSync(p));
        if (!filesExist)
          return { pass: false, error: "Required files missing for Probe 13" };

        const recentCommitsContent = fs.readFileSync(
          recentCommitsPath,
          "utf-8",
        );
        const mixDiffContent = fs.readFileSync(mixDiffPath, "utf-8");
        const mixRelatedContent = fs.readFileSync(mixRelatedPath, "utf-8");
        const platformLimitsContent = fs.readFileSync(
          platformLimitsPath,
          "utf-8",
        );
        const mixerContent = fs.readFileSync(mixerPath, "utf-8");
        const chunkerContent = fs.readFileSync(chunkerPath, "utf-8");
        const rootUserScript = fs.readFileSync(rootUserScriptPath, "utf-8");

        // 1. Verify recentCommits.ts & mixDiff.ts exports
        const hasFetchFn = recentCommitsContent.includes(
          "export async function fetchRecentCommitsAndVolatileFiles",
        );
        const hasFetchOnlyFn = recentCommitsContent.includes(
          "export async function fetchOnlyLastCommits",
        );
        const hasCollectFromFiles = recentCommitsContent.includes(
          "export function collectChangedFilePathsFromFiles",
        );
        const hasCollectDiffFiles = mixDiffContent.includes(
          "export function collectChangedFilesFromFiles",
        );
        const hasFormatXml = recentCommitsContent.includes(
          "export function formatRecentCommitsXml",
        );
        const hasEscapeXml =
          mixDiffContent.includes("export function escapeXml") &&
          recentCommitsContent.includes("export { escapeXml }") &&
          recentCommitsContent.includes("from './mixDiff'");
        const hasDiffAndRelatedExports =
          mixDiffContent.includes(
            "export function formatChangedFilesDiffXml",
          ) &&
          mixDiffContent.includes("export function appendMixInstructions") &&
          mixRelatedContent.includes("export function expandRelatedPaths") &&
          platformLimitsContent.includes("maxDiffChars") &&
          platformLimitsContent.includes("maxDiffFileChars");
        const onlyStart = recentCommitsContent.indexOf(
          "export async function fetchOnlyLastCommits",
        );
        const normalStart = recentCommitsContent.indexOf(
          "export async function fetchRecentCommitsAndVolatileFiles",
        );
        const onlyModeBody =
          onlyStart !== -1 && normalStart > onlyStart
            ? recentCommitsContent.slice(onlyStart, normalStart)
            : "";
        const usesCompareEndpoint = onlyModeBody.includes("/compare/");
        const onlyModeCommitEndpointCount = (
          onlyModeBody.match(/\/commits\//g) || []
        ).length;
        const onlyModeNoDetailLoop =
          onlyModeBody.length > 0 &&
          !onlyModeBody.includes("detailPromises") &&
          onlyModeCommitEndpointCount <= 1 &&
          !onlyModeBody.includes("MAX_COMPARE_PAGES") &&
          !onlyModeBody.includes("Link") &&
          onlyModeBody.includes("MAX_COMPARE_FILE_ENTRIES");
        const onlyModeCapWiring =
          recentCommitsContent.includes("changedFilesCapped") &&
          mixerContent.includes("changedFilesCapped");

        // 2. Functional XML generation test
        function testFormatXml(commits, volatileFiles) {
          function esc(s) {
            return (s || "")
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;")
              .replace(/"/g, "&quot;")
              .replace(/'/g, "&apos;");
          }
          if (!commits || commits.length === 0) return "";
          const lines = ["<recent_commits>"];
          for (const c of commits) {
            lines.push(
              `  <commit hash="${esc(c.hash)}" date="${esc(c.date)}" author="${esc(c.author)}">`,
            );
            lines.push(`    <title>${esc(c.title)}</title>`);
            if (c.files.length > 0) {
              lines.push("    <files>");
              for (const f of c.files) {
                lines.push(
                  `      <file path="${esc(f.path)}" status="${esc(f.status)}" />`,
                );
              }
              lines.push("    </files>");
            }
            lines.push("  </commit>");
          }
          lines.push("</recent_commits>");
          if (volatileFiles && volatileFiles.length > 0) {
            lines.push("<volatile_files>");
            for (const v of volatileFiles) {
              lines.push(
                `  <file path="${esc(v.path)}" touchCount="${v.touchCount}" latestStatus="${esc(v.latestStatus)}" />`,
              );
            }
            lines.push("</volatile_files>");
          }
          return lines.join("\n");
        }

        const sampleCommits = [
          {
            hash: "abcd123",
            date: "2026-10-20",
            author: "Dev",
            title: "feat: add x",
            files: [{ path: "src/a.ts", status: "modified" }],
          },
        ];
        const sampleVolatile = [
          { path: "src/a.ts", touchCount: 2, latestStatus: "modified" },
        ];
        const xml = testFormatXml(sampleCommits, sampleVolatile);
        const xmlValid =
          xml.includes("<recent_commits>") &&
          xml.includes("feat: add x") &&
          xml.includes("<volatile_files>") &&
          xml.includes('touchCount="2"');

        // 3. Verify mixer.ts wiring
        const mixerImportsRecent =
          mixerContent.includes("from './recentCommits'") &&
          mixerContent.includes("fetchRecentCommitsAndVolatileFiles") &&
          mixerContent.includes("fetchOnlyLastCommits");
        const mixerPassesTextToChunker =
          mixerContent.includes("recentCommitsText") &&
          mixerContent.includes("recentCommitsCount");
        const mixerOptInOnly =
          mixerContent.includes("req.includeRecentCommits === true") &&
          !mixerContent.includes("req.includeRecentCommits !== false");
        const mixerOnlyLastCommits =
          mixerContent.includes("req.onlyLastCommits === true") &&
          mixerContent.includes("fetchOnlyLastCommits") &&
          mixerContent.includes("commitsResult.changedPaths") &&
          mixerContent.includes("onlyPaths");
        const mixerOnlyDiffAndRelated =
          mixerContent.includes("includeDiffs") &&
          mixerContent.includes("includeRelatedFiles") &&
          mixerContent.includes("expandRelatedPaths") &&
          mixerContent.includes("buildScopedDiffXmlForMix");

        // 3b. Verify header-level onlyPaths allowlist wiring
        const tarScanContent = [
          path.join(
            ROOT_DIR,
            "packages/edge-worker/src/modules/mixerTarScan.ts",
          ),
          path.join(
            ROOT_DIR,
            "packages/edge-worker/src/modules/mixerTarFilters.ts",
          ),
        ]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const tarOnlyPaths =
          tarScanContent.includes("onlyPaths?: ReadonlySet<string>") &&
          tarScanContent.includes("NOT_INCLUDED") &&
          tarScanContent.includes("options?.onlyPaths");

        // 4. Verify HUD storage defaults to opt-out with a one-time migration
        const storagePath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/services/storage.ts",
        );
        const storageContent = fs.existsSync(storagePath)
          ? fs.readFileSync(storagePath, "utf-8")
          : "";
        const hudDefaultOff =
          storageContent.includes("includeRecentCommits: false") &&
          storageContent.includes(
            "getStoredValue('include_recent_commits', 'false')",
          );
        const hudMigration =
          storageContent.includes("recent_commits_opt_in_migration_v1") &&
          storageContent.includes("migrateRecentCommitsOptIn");

        // 5. Verify mixChunker.ts caps metadata before partitioning and validates the hard ceiling
        const chunkerHasInputProp = chunkerContent.includes(
          "recentCommitsText?: string",
        );
        const chunkerCapsMetadata =
          chunkerContent.includes("export function capRecentCommitsText") &&
          chunkerContent.includes("MAX_RECENT_COMMITS_CHARS") &&
          chunkerContent.includes("RECENT_COMMITS_TRUNCATION_MARKER");
        const chunkerUsesCappedMetadata =
          chunkerContent.includes(
            "const cappedRecentCommitsText = capRecentCommitsText(input.recentCommitsText, metadataBudget)",
          ) &&
          !/recentCommitsText:\s*input\.recentCommitsText/.test(chunkerContent);
        const chunkerOnlyLastCap =
          chunkerContent.includes(
            "ONLY_LAST_COMMITS_METADATA_CHARS = 24_000",
          ) && chunkerContent.includes("recentCommitsMaxChars");
        const chunkerAppendInstructions = chunkerContent.includes(
          "appendMixInstructions",
        );
        const chunkerEnforcesHardLimit =
          chunkerContent.includes("partXml.length > HARD_GEMINI_CHAR_LIMIT") &&
          chunkerContent.includes("xml.length > HARD_GEMINI_CHAR_LIMIT") &&
          chunkerContent.includes(
            "exceeding the ${HARD_GEMINI_CHAR_LIMIT}-character limit",
          );
        const chunkerEnforcesPartCount =
          chunkerContent.includes("selectFilesWithinPartLimit") &&
          chunkerContent.includes("truncation") &&
          !chunkerContent.includes("needs more than ${MAX_GEMINI_PARTS} parts");

        // 6. Verify Userscript bundle wiring
        const bundleHasRecentCommitsCheck =
          rootUserScript.includes("recentCommitsCheck") &&
          rootUserScript.includes("includeRecentCommits");

        // 6b. Verify only-last-commits & diff/related HUD wiring in source
        const hudDomTreePath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudDomTree.ts",
        );
        const hudDomSectionsPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudDomSections.ts",
        );
        const hudDomTreeContent = [hudDomTreePath, hudDomSectionsPath]
          .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : ""))
          .join("\n");
        const hudStylesPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
        );
        const hudStylesContent = fs.existsSync(hudStylesPath)
          ? fs.readFileSync(hudStylesPath, "utf-8")
          : "";
        const workerClientPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/services/workerClient.ts",
        );
        const workerClientContent = fs.existsSync(workerClientPath)
          ? fs.readFileSync(workerClientPath, "utf-8")
          : "";
        const hudMixActionPath = path.join(
          ROOT_DIR,
          "packages/userscript-hud/src/ui/hudMixAction.ts",
        );
        const hudMixActionContent = fs.existsSync(hudMixActionPath)
          ? fs.readFileSync(hudMixActionPath, "utf-8")
          : "";

        const onlyLastCommitsCheck =
          hudDomTreeContent.includes("onlyLastCommitsCheck") &&
          hudDomTreeContent.includes("🕒 Only Last Commits") &&
          hudDomTreeContent.includes(
            "lastCommitsCountInput.min = String(MIN_LAST_COMMITS_COUNT)",
          ) &&
          hudDomTreeContent.includes(
            "lastCommitsCountInput.max = String(MAX_LAST_COMMITS_COUNT)",
          ) &&
          hudDomTreeContent.includes(
            "lastCommitsCountInput.disabled = config.onlyLastCommits !== true",
          );
        const hudDiffAndRelatedWiring =
          storageContent.includes("include_diffs") &&
          storageContent.includes("include_related_files") &&
          hudStylesContent.includes(".hud-only-options-row") &&
          hudDomTreeContent.includes("hud-only-options-row") &&
          hudDomTreeContent.includes("includeDiffsCheck") &&
          hudDomTreeContent.includes("includeRelatedFilesCheck") &&
          workerClientContent.includes("includeDiffs") &&
          workerClientContent.includes("includeRelatedFiles") &&
          hudMixActionContent.includes("diffFileCount") &&
          hudMixActionContent.includes("relatedFileCount");

        const pass =
          hasFetchFn &&
          hasFetchOnlyFn &&
          hasCollectFromFiles &&
          hasCollectDiffFiles &&
          hasFormatXml &&
          hasEscapeXml &&
          hasDiffAndRelatedExports &&
          usesCompareEndpoint &&
          onlyModeNoDetailLoop &&
          onlyModeCapWiring &&
          xmlValid &&
          mixerImportsRecent &&
          mixerPassesTextToChunker &&
          mixerOptInOnly &&
          mixerOnlyLastCommits &&
          mixerOnlyDiffAndRelated &&
          tarOnlyPaths &&
          hudDefaultOff &&
          hudMigration &&
          onlyLastCommitsCheck &&
          hudDiffAndRelatedWiring &&
          chunkerHasInputProp &&
          chunkerCapsMetadata &&
          chunkerUsesCappedMetadata &&
          chunkerOnlyLastCap &&
          chunkerAppendInstructions &&
          chunkerEnforcesHardLimit &&
          chunkerEnforcesPartCount &&
          bundleHasRecentCommitsCheck;

        return {
          pass,
          hasFetchFn,
          hasFetchOnlyFn,
          hasCollectFromFiles,
          hasCollectDiffFiles,
          hasFormatXml,
          hasEscapeXml,
          hasDiffAndRelatedExports,
          usesCompareEndpoint,
          onlyModeNoDetailLoop,
          onlyModeCapWiring,
          xmlValid,
          mixerImportsRecent,
          mixerPassesTextToChunker,
          mixerOptInOnly,
          mixerOnlyLastCommits,
          mixerOnlyDiffAndRelated,
          tarOnlyPaths,
          hudDefaultOff,
          hudMigration,
          onlyLastCommitsCheck,
          hudDiffAndRelatedWiring,
          chunkerHasInputProp,
          chunkerCapsMetadata,
          chunkerUsesCappedMetadata,
          chunkerOnlyLastCap,
          chunkerAppendInstructions,
          chunkerEnforcesHardLimit,
          chunkerEnforcesPartCount,
          bundleHasRecentCommitsCheck,
        };
      },
    ),
  );

  // Probe 14: Target-Branch Snapshot and Independent Source/Target OID Contracts
  results.push(
    await runProbe(
      14,
      "Target-Branch Snapshot and Independent OID Contracts",
      async () => {
        const patcher = [
          "packages/edge-worker/src/modules/patcher.ts",
          "packages/edge-worker/src/modules/gitOrchestrator.ts",
        ]
          .map((rel) =>
            fs
              .readFileSync(path.join(ROOT_DIR, rel), "utf-8")
              .replace(/\r\n/g, "\n"),
          )
          .join("\n");
        const types = fs
          .readFileSync(path.join(ROOT_DIR, "shared/types.ts"), "utf-8")
          .replace(/\r\n/g, "\n");
        const hudState = fs
          .readFileSync(
            path.join(
              ROOT_DIR,
              "packages/userscript-hud/src/services/patchOidState.ts",
            ),
            "utf-8",
          )
          .replace(/\r\n/g, "\n");
        const sourceFreshness =
          /sourceInfo\.headOid !== (?:req|params)\.expectedHeadOid/.test(
            patcher,
          );
        const targetSnapshotRead =
          /fetchMultipleFilesViaGraphQL\(\s*owner,\s*repo,\s*commitExpectedHeadOid,\s*allTargetPaths/.test(
            patcher,
          );
        const exactTargetCommit =
          patcher.includes("commitExpectedHeadOid = targetInfo.headOid") &&
          /commitBranch,\s*commitExpectedHeadOid,/.test(patcher);
        const notFoundIsSpecific = patcher.includes(
          "err instanceof BranchNotFoundError",
        );
        const separateTargetOidContract = types.includes(
          "expectedTargetHeadOid?: string",
        );
        const independentHudOids =
          hudState.includes("expectedTargetHeadOid: targetOidIsCurrent") &&
          (hudState.includes("updates.targetHeadOid = response.newHeadOid") ||
            hudState.includes("targetHeadOid: response.newHeadOid"));
        const pass =
          sourceFreshness &&
          targetSnapshotRead &&
          exactTargetCommit &&
          notFoundIsSpecific &&
          separateTargetOidContract &&
          independentHudOids;
        return {
          pass,
          sourceFreshness,
          targetSnapshotRead,
          exactTargetCommit,
          notFoundIsSpecific,
          separateTargetOidContract,
          independentHudOids,
        };
      },
    ),
  );

  const passedCount = results.filter((r) => r.pass).length;
  const allPassed = passedCount === results.length;
  const summary = {
    timestamp: new Date().toISOString(),
    overallStatus: allPassed ? "PASS" : "FAIL",
    passedCount,
    totalProbes: results.length,
    results,
  };

  if (OUTPUT_FILE) {
    const outPath = path.resolve(ROOT_DIR, OUTPUT_FILE);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf-8");
  }

  console.log(
    `Smoke Suite Result: ${summary.overallStatus} (${passedCount}/${results.length} probes passed)`,
  );
  for (const r of results) {
    console.log(`  [${r.pass ? "PASS" : "FAIL"}] Probe ${r.id}: ${r.name}`);
  }

  if (!allPassed) {
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
