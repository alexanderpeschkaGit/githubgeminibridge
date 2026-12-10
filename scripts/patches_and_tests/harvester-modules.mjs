import { loadTsModule } from "./ts-loader.mjs";

const PATCH_IDENTITY_SOURCE =
  "packages/userscript-hud/src/services/patchIdentity.ts";
const HARVESTER_SOURCE = "packages/userscript-hud/src/dom/harvester.ts";
const PATCH_QUEUE_SOURCE = "packages/userscript-hud/src/services/patchQueue.ts";
const BATCH_FORMULA_SOURCE =
  "packages/userscript-hud/src/services/batchFormula.ts";
const SELF_HEALING_SOURCE =
  "packages/userscript-hud/src/services/selfHealing.ts";

const INJECTOR_STUB = [
  "export function injectPromptText() {}",
  "export function injectTextIntoGemini() {}",
  "export async function injectRepoMixParts() { return true; }",
].join("\n");

/** Loads the DOM harvester together with the identity helpers it depends on. */
export async function loadHarvesterModules(rootDir) {
  const [identity, harvester] = await Promise.all([
    loadTsModule(rootDir, PATCH_IDENTITY_SOURCE),
    loadTsModule(rootDir, HARVESTER_SOURCE),
  ]);
  return {
    ...identity,
    ...harvester,
  };
}

/** Loads the HUD patch-queue helpers together with the identity helpers they depend on. */
export async function loadPatchQueueModules(rootDir) {
  const [identity, patchQueue] = await Promise.all([
    loadTsModule(rootDir, PATCH_IDENTITY_SOURCE),
    loadTsModule(rootDir, PATCH_QUEUE_SOURCE),
  ]);
  return {
    ...identity,
    ...patchQueue,
  };
}

/** Loads the Batch Formula prompt builder. */
export async function loadBatchFormulaModule(rootDir) {
  return loadTsModule(rootDir, BATCH_FORMULA_SOURCE);
}

/** Loads the self-healing prompt builder with injector stubbed. */
export async function loadSelfHealingModule(rootDir) {
  return loadTsModule(rootDir, SELF_HEALING_SOURCE, {
    stubs: {
      "../dom/injector": INJECTOR_STUB,
    },
  });
}
