/**
 * Module: mergerTitle.ts
 * Validates optional bump directives and resolves Squash & Merge commit titles
 * with CI-recognized tags ([minor], [major], [patch], [no-bump]).
 *
 * Pure Web/TypeScript only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { MergeBumpKind } from "../types";

export const VALID_MERGE_BUMPS: readonly MergeBumpKind[] = [
  "auto",
  "patch",
  "minor",
  "major",
  "none",
];

const BUMP_TAG_MAP: Record<Exclude<MergeBumpKind, "auto">, string> = {
  patch: "[patch]",
  minor: "[minor]",
  major: "[major]",
  none: "[no-bump]",
};

const ANY_BUMP_TAG_PATTERN =
  /\s*\[(?:no-bump|bump:none|major|bump:major|minor|bump:minor|patch|bump:patch)\]/gi;

export function validateMergeBump(
  raw: unknown,
): { ok: true; bump: MergeBumpKind } | { ok: false; errorMessage: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, bump: "auto" };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      errorMessage: `Invalid "bump" value: expected one of ${VALID_MERGE_BUMPS.join(", ")}.`,
    };
  }
  const normalized = raw.trim().toLowerCase() as MergeBumpKind;
  if (!normalized) {
    return { ok: true, bump: "auto" };
  }
  if ((VALID_MERGE_BUMPS as readonly string[]).includes(normalized)) {
    return { ok: true, bump: normalized };
  }
  return {
    ok: false,
    errorMessage: `Invalid "bump" value "${raw}": expected one of ${VALID_MERGE_BUMPS.join(", ")}.`,
  };
}

export function formatBumpCommitTag(bump: MergeBumpKind): string {
  if (bump === "auto") return "";
  return BUMP_TAG_MAP[bump];
}

export interface ResolvedMergeCommitTitle {
  effectiveTitle: string;
  commitTitle?: string;
  bumpTag: string;
}

export function resolveMergeCommitTitle(
  baseBranch: string,
  targetBranch: string,
  customTitle: unknown,
  bump: MergeBumpKind = "auto",
): ResolvedMergeCommitTitle {
  const trimmedCustom =
    typeof customTitle === "string" ? customTitle.trim() : "";
  const fallbackTitle = `Merge ${targetBranch} into ${baseBranch}`;
  const baseTitle = trimmedCustom || fallbackTitle;

  if (bump === "auto") {
    return {
      effectiveTitle: baseTitle,
      ...(trimmedCustom ? { commitTitle: trimmedCustom } : {}),
      bumpTag: "",
    };
  }

  const tag = BUMP_TAG_MAP[bump];
  const strippedTitle = baseTitle
    .replace(ANY_BUMP_TAG_PATTERN, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  const effectiveTitle = `${strippedTitle || fallbackTitle} ${tag}`;
  return {
    effectiveTitle,
    commitTitle: effectiveTitle,
    bumpTag: tag,
  };
}
