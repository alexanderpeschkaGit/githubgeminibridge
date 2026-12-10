import {
  runLocalHybridTask,
  applyPatchesInMemory,
  extractJsonFromResponse,
} from "./localRunner";
export { runLocalHybridTask, applyPatchesInMemory, extractJsonFromResponse };
import type { HybridTaskInput } from "../../../shared/types";

export function parseCliArgs(argv: string[]): {
  input: HybridTaskInput;
  model?: string;
  skipCommit?: boolean;
  help?: boolean;
  allowHeadMismatch?: boolean;
  strictHeadCheck?: boolean;
  expectedHeadOid?: string;
} {
  const args = argv.slice(2);
  let prompt = "";
  let repo = "local/repo";
  let branch = "main";
  const targetPaths: string[] = [];
  let model: string | undefined;
  let skipCommit = false;
  let help = false;
  let allowHeadMismatch = false;
  let strictHeadCheck = true;
  let expectedHeadOid: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--prompt" || arg === "-p") {
      prompt = args[++i] || "";
    } else if (arg === "--repo" || arg === "-r") {
      repo = args[++i] || "local/repo";
    } else if (arg === "--branch" || arg === "-b") {
      branch = args[++i] || "main";
    } else if (arg === "--path" || arg === "--target" || arg === "-t") {
      const val = args[++i];
      if (val) targetPaths.push(val);
    } else if (arg === "--model" || arg === "-m") {
      model = args[++i];
    } else if (arg === "--skip-commit") {
      skipCommit = true;
    } else if (arg === "--allow-head-mismatch") {
      allowHeadMismatch = true;
    } else if (arg === "--no-strict-head-check") {
      strictHeadCheck = false;
    } else if (arg === "--expected-head-oid") {
      expectedHeadOid = args[++i];
    } else if (!arg.startsWith("-") && !prompt) {
      prompt = arg;
    }
  }

  return {
    input: {
      prompt,
      repo,
      branch,
      targetPaths: targetPaths.length > 0 ? targetPaths : undefined,
    },
    model,
    skipCommit,
    help,
    allowHeadMismatch,
    strictHeadCheck,
    expectedHeadOid,
  };
}

export function printHelp(): void {
  console.log(`
Gemini Bridge Local CLI (Stage 5 Hybrid Routing)
Usage:
  gemini-local [options] [prompt]

Options:
  -p, --prompt <prompt>           Task instruction for Gemini
  -t, --path <filepath>           Target file(s) to include in context (repeatable)
  -r, --repo <owner/repo>         Repository name identifier (default: local/repo)
  -b, --branch <branch>           Branch name (default: main)
  -m, --model <model>             Gemini model (default: gemini-2.0-flash)
      --skip-commit               Apply changes to disk without creating a Git commit
      --expected-head-oid <oid>   Expected base HEAD OID to compare against local HEAD
      --allow-head-mismatch       Allow proceeding if local HEAD differs from expected HEAD
      --no-strict-head-check      Disable strict local HEAD check (default: enabled)
  -h, --help                      Display this help message

Environment:
  GEMINI_API_KEY                  Google Gemini API Key (or set in .env)
`);
}

export async function runCli(argv = process.argv): Promise<number> {
  const {
    input,
    model,
    skipCommit,
    help,
    allowHeadMismatch,
    strictHeadCheck,
    expectedHeadOid,
  } = parseCliArgs(argv);

  if (help || !input.prompt) {
    printHelp();
    return help ? 0 : 1;
  }

  console.log(`[gemini-local] Starting local task: "${input.prompt}"`);
  if (input.targetPaths && input.targetPaths.length > 0) {
    console.log(`[gemini-local] Target files: ${input.targetPaths.join(", ")}`);
  }

  const result = await runLocalHybridTask(input, {
    model,
    skipCommit,
    allowHeadMismatch,
    strictHeadCheck,
    expectedHeadOid,
  });

  if (result.status === "SUCCESS") {
    console.log(`[gemini-local] Status: SUCCESS`);
    if (result.commitSha) {
      console.log(`[gemini-local] Commit SHA: ${result.commitSha}`);
    }
    if (result.message) {
      console.log(`[gemini-local] ${result.message}`);
    }
    return 0;
  } else if (result.status === "PREFLIGHT_FAILED") {
    console.error(`[gemini-local] Preflight validation failed!`);
    if (result.errors) {
      for (const err of result.errors) {
        console.error(
          `  - [${err.stage}] ${err.file}:${err.line || 1} - ${err.message}`,
        );
      }
    }
    return 2;
  } else if (result.status === ("LOCAL_HEAD_MISMATCH" as any)) {
    console.error(`[gemini-local] Local HEAD mismatch!`);
    if ((result as any).message) {
      console.error((result as any).message);
    }
    if ((result as any).localHeadOid) {
      console.error(`  Local HEAD:      ${(result as any).localHeadOid}`);
    }
    if ((result as any).expectedHeadOid) {
      console.error(`  Expected HEAD:   ${(result as any).expectedHeadOid}`);
    }
    if (
      (result as any).suggestions &&
      Array.isArray((result as any).suggestions)
    ) {
      console.error("\nSuggestions:");
      for (const s of (result as any).suggestions) {
        console.error(`  - ${s}`);
      }
    }
    console.error(
      "\nUse --allow-head-mismatch to proceed anyway (not recommended).",
    );
    return 3;
  } else {
    console.error(`[gemini-local] Error: ${result.message}`);
    return 1;
  }
}

import { fileURLToPath } from "node:url";
import * as path from "node:path";

// Auto-run only if directly executed as entry script
try {
  const currentFilePath = fileURLToPath(import.meta.url);
  const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
  const isDirectRun =
    entryArg === currentFilePath ||
    (entryArg && entryArg.endsWith("gemini-local"));
  if (isDirectRun) {
    runCli().then((code) => {
      if (code !== 0) process.exit(code);
    });
  }
} catch {
  // If URL resolution fails, do not auto-run
}
