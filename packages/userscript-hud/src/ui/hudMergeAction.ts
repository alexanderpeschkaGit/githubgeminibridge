import type { HudConfig, HudState, HudStatus, MergeBumpKind } from "../types";
import { requestBranchMerge } from "../services/workerClient";
import {
  clearTargetOidState,
  setSourceHeadOid,
} from "../services/patchOidStore";
import { formatFullRepoName, saveHudConfig } from "../services/storage";
import { recordFromConfig } from "../services/repoHistory";
import { recordConversationRepo } from "../services/chatRepoContext";
import {
  buildHistoryScopeKey,
  clearHistoryScope,
} from "../services/applyHistoryStore";
import { refreshRepoHistorySelectNow } from "./hudConfigBindings";
import type { HudDomElements } from "./hudStylesAndDom";

export interface HudMergeSuccessInfo {
  repo: string;
  baseBranch: string;
  targetBranch: string;
  mergeCommitOid?: string;
  mergeMethod?: "pr_squash" | "direct_squash";
  bump?: MergeBumpKind;
}

export interface HudMergeActionDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  updateState: (partial: Partial<HudState>) => void;
  onMergeSucceeded?: (info: HudMergeSuccessInfo) => void;
  onConversationRepoBound?: () => void;
}

const VALID_BUMP_VALUES: readonly MergeBumpKind[] = [
  "auto",
  "patch",
  "minor",
  "major",
  "none",
];

function normalizeBranchForMergeUi(value: string | undefined): string {
  return (value || "")
    .trim()
    .replace(/^refs\/heads\//, "")
    .trim();
}

function formatSafeGithubPrSuffix(rawUrl: string | undefined): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
      return ` | 🔗 PR: ${parsed.toString()}`;
    }
  } catch {
    // Ignore malformed or non-GitHub URLs
  }
  return "";
}

export function normalizeMergeBumpSelection(value: unknown): MergeBumpKind {
  const normalized =
    typeof value === "string" ? value.trim().toLowerCase() : "";
  return (VALID_BUMP_VALUES as readonly string[]).includes(normalized)
    ? (normalized as MergeBumpKind)
    : "auto";
}

/** Pure predicate controlling when the inline 🔀 Merge button is actionable. */
export function isMergeButtonEnabled(
  config: Pick<HudConfig, "branch" | "targetBranch">,
  status: HudStatus,
): boolean {
  if (status === "MIXING" || status === "PATCHING") {
    return false;
  }
  const base = normalizeBranchForMergeUi(config.branch);
  const target = normalizeBranchForMergeUi(config.targetBranch);
  return Boolean(base && target && target !== base);
}

/** Wires the inline 🔀 Merge button, bump selector, and Target Branch clear button. */
export function bindMergeAction({
  dom,
  config,
  state,
  updateState,
  onMergeSucceeded,
  onConversationRepoBound,
}: HudMergeActionDeps): void {
  if (!dom.mergeBranchBtn) return;

  const syncMergeBtnFromInputs = () => {
    const base = normalizeBranchForMergeUi(
      dom.branchInput?.value ?? config.branch,
    );
    const target = normalizeBranchForMergeUi(
      dom.targetBranchInput?.value ?? config.targetBranch,
    );
    const enabled = isMergeButtonEnabled(
      { branch: base, targetBranch: target },
      state.status,
    );
    dom.mergeBranchBtn.disabled = !enabled;
    dom.mergeBranchBtn.title = enabled
      ? `Squash & Merge "${target}" into "${base}"`
      : "Set a Target Branch different from Branch to Squash & Merge";
    if (dom.mergeBumpSelect) {
      dom.mergeBumpSelect.disabled = !enabled;
    }
    if (dom.targetBranchClearBtn) {
      dom.targetBranchClearBtn.style.display = target ? "inline-flex" : "none";
      dom.targetBranchClearBtn.disabled =
        state.status === "MIXING" || state.status === "PATCHING";
    }
  };

  dom.branchInput?.addEventListener?.("input", syncMergeBtnFromInputs);
  dom.targetBranchInput?.addEventListener?.("input", syncMergeBtnFromInputs);

  if (dom.targetBranchClearBtn) {
    dom.targetBranchClearBtn.onclick = () => {
      if (state.status === "MIXING" || state.status === "PATCHING") return;
      config.targetBranch = "";
      if (dom.targetBranchInput) {
        dom.targetBranchInput.value = "";
      }
      clearTargetOidState(state);
      try {
        saveHudConfig({ targetBranch: "" });
      } catch {
        // Non-fatal storage error
      }
      syncMergeBtnFromInputs();
      const activeBase =
        normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch) ||
        "main";
      updateState({
        status: "IDLE",
        lastErrors: [],
        targetHeadOid: "",
        targetHeadBranch: "",
        statusMessage: `🧹 Target Branch cleared — commits now target "${activeBase}".`,
      });
    };
  }

  let isMerging = false;

  dom.mergeBranchBtn.onclick = async () => {
    if (isMerging || state.status === "MIXING" || state.status === "PATCHING")
      return;

    const baseBranch = normalizeBranchForMergeUi(
      dom.branchInput?.value ?? config.branch,
    );
    const targetBranch = normalizeBranchForMergeUi(
      dom.targetBranchInput?.value ?? config.targetBranch,
    );
    if (
      !isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)
    ) {
      syncMergeBtnFromInputs();
      return;
    }

    const selectedBump = dom.mergeBumpSelect
      ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value)
      : undefined;

    isMerging = true;
    dom.mergeBranchBtn.disabled = true;
    if (dom.mergeBumpSelect) {
      dom.mergeBumpSelect.disabled = true;
    }

    try {
      const fullRepo = formatFullRepoName(
        dom.repoInput?.value || config.repo,
        dom.ownerInput?.value || config.owner,
      );
      const bumpLabel =
        selectedBump && selectedBump !== "auto"
          ? ` [${selectedBump === "none" ? "no-bump" : selectedBump}]`
          : "";
      updateState({
        status: "PATCHING",
        lastErrors: [],
        statusMessage: `⏳ Preflight, checking PR readiness & squash-merging "${targetBranch}" into "${baseBranch}"${bumpLabel}...`,
      });

      const res = await requestBranchMerge(config, {
        repo: fullRepo,
        baseBranch,
        targetBranch,
        ...(selectedBump !== undefined ? { bump: selectedBump } : {}),
      });

      if (res.status === "MERGED") {
        if (res.mergeCommitOid) {
          setSourceHeadOid(config, state, res.mergeCommitOid);
        }
        clearTargetOidState(state);
        try {
          if (res.branchDeleted !== false) {
            clearHistoryScope(
              buildHistoryScopeKey(fullRepo, targetBranch, config.owner),
            );
          }
        } catch {
          // Non-fatal history cleanup after merge
        }
        config.targetBranch = "";
        if (dom.targetBranchInput) {
          dom.targetBranchInput.value = "";
        }
        if (dom.mergeBumpSelect) {
          dom.mergeBumpSelect.value = "auto";
        }
        try {
          saveHudConfig({ targetBranch: "" });
        } catch {
          // Ignore storage failures after remote merge succeeded
        }
        try {
          recordFromConfig(config);
          recordConversationRepo(fullRepo, config.owner);
          onConversationRepoBound?.();
          refreshRepoHistorySelectNow();
        } catch {
          // Ignore history persistence errors
        }

        const shortOid =
          (res.mergeCommitOid || state.headOid || "").slice(0, 7) || "OK";
        const prLabel = res.pullRequestNumber
          ? `PR #${res.pullRequestNumber}`
          : "PR";
        const mergeStatusMessage =
          res.mergeMethod === "direct_squash"
            ? `✅ Direct-squashed "${targetBranch}" into ${baseBranch} (@${shortOid}) — Target Branch cleared (CI release triggered)`
            : `✅ Squash-merged ${prLabel} into ${baseBranch} (@${shortOid}) — CI release triggered (click ⟳ once Actions finish)`;
        updateState({
          status: "COMMITTED",
          headOid: state.headOid,
          targetHeadOid: "",
          targetHeadBranch: "",
          retryCount: 0,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          statusMessage: mergeStatusMessage,
        });
        onMergeSucceeded?.({
          repo: fullRepo,
          baseBranch,
          targetBranch,
          mergeCommitOid: res.mergeCommitOid,
          mergeMethod: res.mergeMethod,
          bump: selectedBump,
        });
        return;
      }

      if (res.status === "PREFLIGHT_FAILED") {
        const blocked =
          res.forbiddenFiles && res.forbiddenFiles.length > 0
            ? res.forbiddenFiles.join(", ")
            : res.errorMessage || "forbidden files detected";
        updateState({
          status: "PREFLIGHT_FAILED",
          lastErrors: [],
          statusMessage: `🚫 Merge blocked (preflight): forbidden file(s) in "${targetBranch}": ${blocked}`,
        });
        return;
      }

      if (res.status === "MERGE_PENDING") {
        const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
        const fallbackPending = `GitHub is still processing the PR for "${targetBranch}" into "${baseBranch}" — wait a few seconds and click 🔀 Merge again.`;
        updateState({
          status: "MERGE_PENDING",
          lastErrors: [],
          statusMessage: `⏳ ${res.errorMessage || fallbackPending}${prSuffix}`,
        });
        return;
      }

      if (res.status === "GIT_CONFLICT") {
        const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
        updateState({
          status: "GIT_CONFLICT",
          lastErrors: [],
          statusMessage: `⚠️ Merge conflict merging "${targetBranch}" into "${baseBranch}": ${res.errorMessage || "Resolve conflicts on GitHub and retry."}${prSuffix}`,
        });
        return;
      }

      if (res.status === "NO_CHANGES_NEEDED") {
        updateState({
          status: "IDLE",
          lastErrors: [],
          statusMessage: `ℹ️ No changes between "${baseBranch}" and "${targetBranch}" — nothing to merge.`,
        });
        return;
      }

      if (res.status === "VALIDATED") {
        updateState({
          status: "IDLE",
          lastErrors: [],
          statusMessage: `✅ Merge dry-run passed (${res.changedFileCount ?? 0} changed file(s) ready to merge into "${baseBranch}").`,
        });
        return;
      }

      updateState({
        status: "ERROR",
        lastErrors: [],
        statusMessage: `❌ Merge error: ${res.errorMessage || "Unknown merge error"}`,
      });
    } catch (err: any) {
      updateState({
        status: "ERROR",
        lastErrors: [],
        statusMessage: `❌ Merge error: ${err?.message || String(err)}`,
      });
    } finally {
      isMerging = false;
      syncMergeBtnFromInputs();
    }
  };
}
