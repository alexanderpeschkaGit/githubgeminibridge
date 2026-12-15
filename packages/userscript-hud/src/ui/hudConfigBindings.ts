import { clampPlatformTotalChars, type HudConfig, type HudState } from '../types';
import { formatAiStudioTotalBudgetLabel } from '../services/aiStudioContextGuard';
import { normalizeIncludeFileList } from '../../../../shared/repoPaths';
import { getActivePlatformLimits } from '../services/platform';
import {
  clampLastCommitsCount,
  formatFullRepoName,
  saveHudConfig,
  sanitizeNoGithubPat,
  sanitizeRepo,
} from '../services/storage';

import type { HudDomElements } from './hudStylesAndDom';
import { syncRepoOwnerVisibility } from './hudDomTypes';

let refreshRepoHistorySelect: (() => void) | null = null;

export function setRepoHistorySelectRefresher(fn: () => void): void {
  refreshRepoHistorySelect = fn;
}

/** Invokes the registered dropdown refresher after repository history updates. */
export function refreshRepoHistorySelectNow(): void {
  refreshRepoHistorySelect?.();
}

export interface HudConfigBindingDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: Pick<HudState, 'headOid' | 'targetHeadOid' | 'targetHeadBranch'>;
  /** Config changes invalidate every snapshot OID, so the caller owns the reset. */
  resetPatchOidState: (reason: string) => void;
  clearTargetOidState: (state: Pick<HudState, 'headOid' | 'targetHeadOid' | 'targetHeadBranch'>) => void;
  renderState: () => void;
  onRepoConfigChanged?: () => void;
}

/** Persists every config input of the HUD panel and keeps `config` in sync. */
export function bindHudConfigInputs(deps: HudConfigBindingDeps): void {
  const { dom, config, state, resetPatchOidState, clearTargetOidState, renderState, onRepoConfigChanged } = deps;

  const recordCurrentHistory = () => {
    refreshRepoHistorySelect?.();
  };

  const updateRepoTooltips = () => {
    syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, dom.repoInput.value);
    const full = formatFullRepoName(dom.repoInput.value || config.repo, dom.ownerInput.value || config.owner);
    const tip = full ? `Repository: ${full}` : 'GitHub Repository (owner/repo)';
    dom.repoInput.title = tip;
    dom.inputCombo.title = tip;
    const branchVal = dom.branchInput.value || config.branch;
    const baseTitle = full ? `Gemini Edge HUD (${full}${branchVal ? ` @ ${branchVal}` : ''})` : 'Gemini Edge HUD';
    const waiting = dom.trigger.getAttribute?.('data-update-version')?.trim() || '';
    dom.trigger.title = waiting ? `${baseTitle} — ⬆ Update v${waiting} available` : baseTitle;
  };

  dom.repoInput.onchange = () => {
    try {
      const sanitized = sanitizeRepo(sanitizeNoGithubPat(dom.repoInput.value.trim(), 'repo'));
      const previousRepo = config.repo;
      saveHudConfig({ repo: sanitized });
      config.repo = sanitized;
      dom.repoInput.value = sanitized;
      updateRepoTooltips();
      if (sanitized !== previousRepo) resetPatchOidState(`Repository changed to "${sanitized}".`);
      recordCurrentHistory();
      onRepoConfigChanged?.();
    } catch (e: any) {
      alert(e.message);
      dom.repoInput.value = config.repo;
      updateRepoTooltips();
    }
  };

  dom.repoInput.addEventListener('input', updateRepoTooltips);
  dom.repoInput.addEventListener('mouseenter', updateRepoTooltips);
  dom.inputCombo.addEventListener('mouseenter', updateRepoTooltips);

  dom.ownerInput.onchange = () => {
    try {
      const sanitized = sanitizeNoGithubPat(dom.ownerInput.value.trim(), 'owner');
      const prevFullRepo = formatFullRepoName(config.repo, config.owner);
      const nextFullRepo = formatFullRepoName(config.repo, sanitized);
      saveHudConfig({ owner: sanitized });
      config.owner = sanitized;
      dom.ownerInput.value = sanitized;
      updateRepoTooltips();
      if (nextFullRepo !== prevFullRepo) resetPatchOidState(`Repository changed to "${nextFullRepo}".`);
      recordCurrentHistory();
      onRepoConfigChanged?.();
    } catch (e: any) {
      alert(e.message);
      dom.ownerInput.value = config.owner;
      updateRepoTooltips();
    }
  };

  dom.ownerInput.addEventListener('input', updateRepoTooltips);

  dom.branchInput.onchange = () => {
    try {
      const sanitized = sanitizeNoGithubPat(dom.branchInput.value.trim(), 'branch');
      const previousBranch = config.branch;
      saveHudConfig({ branch: sanitized });
      config.branch = sanitized;
      dom.branchInput.value = sanitized;
      updateRepoTooltips();
      if (sanitized !== previousBranch) resetPatchOidState(`Branch changed to "${sanitized}".`);
      recordCurrentHistory();
    } catch (e: any) {
      alert(e.message);
      dom.branchInput.value = config.branch;
      updateRepoTooltips();
    }
  };

  dom.branchInput.addEventListener?.('input', updateRepoTooltips);

  dom.targetBranchInput.onchange = () => {
    try {
      const sanitized = sanitizeNoGithubPat(dom.targetBranchInput.value.trim(), 'targetBranch');
      const previousTarget = config.targetBranch || '';
      saveHudConfig({ targetBranch: sanitized });
      config.targetBranch = sanitized;
      dom.targetBranchInput.value = sanitized;
      if (sanitized !== previousTarget) clearTargetOidState(state);
      recordCurrentHistory();
      renderState();
    } catch (e: any) {
      alert(e.message);
      dom.targetBranchInput.value = config.targetBranch || '';
    }
  };

  const syncScopeCheckTooltips = () => {
    const onlyPaths = config.onlyIncludePaths !== false;
    const onlyFiles = config.onlyIncludeFiles === true;
    const liveFiles = normalizeIncludeFileList(
      dom.includeFilesInput ? dom.includeFilesInput.value : config.includeFiles,
    );
    const hasFiles = liveFiles.length > 0;
    const emptyFilesWarning = onlyFiles && !hasFiles;

    if (dom.onlyIncludePathsLabel) {
      dom.onlyIncludePathsLabel.title = onlyPaths
        ? onlyFiles
          ? 'Exclusive union: mix only Include Paths folders OR Additional Files (folders still intersect Only Last Commits)'
          : 'Exclusive folder filter: mix only files inside Include Paths (intersects Only Last Commits)'
        : onlyFiles && hasFiles
          ? 'Additive folders bypassed while "Only these files" is active'
          : 'Additive folders: add positive Include Paths on top of repo / Only Last Commits (negative ! rules still exclude)';
    }

    if (dom.onlyIncludeFilesLabel) {
      dom.onlyIncludeFilesLabel.classList?.toggle('warning', emptyFilesWarning);
      dom.onlyIncludeFilesLabel.title = emptyFilesWarning
        ? '⚠️ Additional Files is empty — "Only these files" has no effect until you enter at least one exact file path'
        : onlyFiles
          ? onlyPaths
            ? 'Union mode: mix only Additional Files + Include Paths folders (bypasses .repomixignore for Additional Files; falls back to Additional Files only if Include Paths is empty)'
            : 'Files-only mode: mix strictly Additional Files (bypasses Include Paths, Only Last Commits, and .repomixignore)'
          : 'Additive files: force-include Additional Files alongside the rest of the mix (bypasses .repomixignore)';
    }

    const includeFilesRelated = config.includeFilesRelated === true;
    if (dom.includeFilesRelatedCheck) {
      dom.includeFilesRelatedCheck.disabled = !onlyFiles;
    }
    if (dom.includeFilesRelatedLabel) {
      dom.includeFilesRelatedLabel.classList?.toggle('disabled', !onlyFiles);
      dom.includeFilesRelatedLabel.classList?.toggle('warning', emptyFilesWarning && includeFilesRelated);
      dom.includeFilesRelatedLabel.title = !onlyFiles
        ? 'Enable "Only these files" first to also include co-located tests & package manifests for Additional Files'
        : emptyFilesWarning
          ? '⚠️ Additional Files is empty — enter at least one exact file path so related tests & manifests can be resolved'
          : includeFilesRelated
            ? 'Also includes co-located tests, conventional tests & ancestor manifests related to Additional Files'
            : 'Include co-located tests, conventional tests & ancestor manifests related to Additional Files';
    }
  };

  dom.includePathsInput.onchange = () => {
    try {
      const raw = dom.includePathsInput.value.trim();
      const paths = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = saveHudConfig({ includePaths: paths });
      config.includePaths = saved.includePaths;
      dom.includePathsInput.value = saved.includePaths.join(', ');
      syncScopeCheckTooltips();
    } catch (e: any) {
      alert(e.message);
      dom.includePathsInput.value = (config.includePaths || []).join(', ');
    }
  };

  if (dom.onlyIncludePathsCheck) {
    dom.onlyIncludePathsCheck.onchange = () => {
      config.onlyIncludePaths = dom.onlyIncludePathsCheck.checked;
      saveHudConfig({ onlyIncludePaths: config.onlyIncludePaths });
      syncScopeCheckTooltips();
    };
  }

  dom.includeFilesInput.onchange = () => {
    try {
      const normalized = normalizeIncludeFileList(dom.includeFilesInput.value);
      const saved = saveHudConfig({ includeFiles: normalized });
      config.includeFiles = saved.includeFiles;
      dom.includeFilesInput.value = saved.includeFiles.join(', ');
      syncScopeCheckTooltips();
    } catch (e: any) {
      alert(e.message);
      dom.includeFilesInput.value = (config.includeFiles || []).join(', ');
      syncScopeCheckTooltips();
    }
  };
  dom.includeFilesInput?.addEventListener?.('input', syncScopeCheckTooltips);

  if (dom.onlyIncludeFilesCheck) {
    dom.onlyIncludeFilesCheck.onchange = () => {
      config.onlyIncludeFiles = dom.onlyIncludeFilesCheck.checked;
      saveHudConfig({ onlyIncludeFiles: config.onlyIncludeFiles });
      syncScopeCheckTooltips();
    };
  }

  if (dom.includeFilesRelatedCheck) {
    dom.includeFilesRelatedCheck.onchange = () => {
      config.includeFilesRelated = dom.includeFilesRelatedCheck!.checked;
      saveHudConfig({ includeFilesRelated: config.includeFilesRelated });
      syncScopeCheckTooltips();
    };
  }

  syncScopeCheckTooltips();

  dom.maxChunkCharsInput.onchange = () => {
    const limits = getActivePlatformLimits();
    try {
      const val = parseInt(dom.maxChunkCharsInput.value, 10);
      const safe = Math.max(10_000, Math.min(limits.hardLimit, Number.isFinite(val) ? val : limits.defaultChars));
      saveHudConfig({ maxChunkChars: safe });
      config.maxChunkChars = safe;
      dom.maxChunkCharsInput.value = String(safe);
    } catch (e: any) {
      alert(e.message);
      dom.maxChunkCharsInput.value = String(config.maxChunkChars || limits.defaultChars);
    }
  };

  if (dom.maxTotalCharsInput) {
    dom.maxTotalCharsInput.onchange = () => {
      const limits = getActivePlatformLimits();
      if (limits.defaultTotalChars === undefined || !dom.maxTotalCharsInput) return;
      try {
        const safe =
          clampPlatformTotalChars(dom.maxTotalCharsInput.value, limits.platform) ?? limits.defaultTotalChars;
        saveHudConfig({ maxTotalChars: safe });
        config.maxTotalChars = safe;
        dom.maxTotalCharsInput.value = String(safe);
        if (dom.maxTotalCharsLabel) {
          dom.maxTotalCharsLabel.textContent = formatAiStudioTotalBudgetLabel(safe);
        }
        renderState();
      } catch (e: any) {
        alert(e.message);
        const fallback = config.maxTotalChars ?? limits.defaultTotalChars;
        dom.maxTotalCharsInput.value = String(fallback);
        if (dom.maxTotalCharsLabel) {
          dom.maxTotalCharsLabel.textContent = formatAiStudioTotalBudgetLabel(fallback);
        }
      }
    };
  }

  dom.workerUrlInput.onchange = () => {
    try {
      const sanitized = sanitizeNoGithubPat(dom.workerUrlInput.value.trim(), 'workerUrl');
      const normalized = sanitized.replace(/\/+$/, '');
      saveHudConfig({ workerUrl: normalized });
      config.workerUrl = normalized;
      dom.workerUrlInput.value = normalized;
    } catch (e: any) {
      alert(e.message);
      dom.workerUrlInput.value = config.workerUrl;
    }
  };

  dom.secretInput.onchange = () => {
    try {
      const sanitized = sanitizeNoGithubPat(dom.secretInput.value.trim(), 'workerSecret');
      saveHudConfig({ workerSecret: sanitized });
      config.workerSecret = sanitized;
    } catch (e: any) {
      alert(e.message);
      dom.secretInput.value = config.workerSecret;
    }
  };

  let savedNormalIgnoreState = config.onlyLastCommits
    ? { disableRepomixIgnore: false, disableRepomixIgnoreCf: false }
    : {
        disableRepomixIgnore: config.disableRepomixIgnore === true,
        disableRepomixIgnoreCf: config.disableRepomixIgnoreCf === true,
      };

  const applyIgnoreOverridesForOnlyMode = (enteringOnlyMode: boolean) => {
    if (enteringOnlyMode) {
      savedNormalIgnoreState = {
        disableRepomixIgnore: config.disableRepomixIgnore === true,
        disableRepomixIgnoreCf: config.disableRepomixIgnoreCf === true,
      };
      config.disableRepomixIgnore = true;
      config.disableRepomixIgnoreCf = true;
    } else {
      config.disableRepomixIgnore = savedNormalIgnoreState.disableRepomixIgnore;
      config.disableRepomixIgnoreCf = savedNormalIgnoreState.disableRepomixIgnoreCf;
    }
    dom.disableRepomixIgnoreCheck.checked = config.disableRepomixIgnore;
    dom.disableRepomixIgnoreCfCheck.checked = config.disableRepomixIgnoreCf;
    saveHudConfig({
      disableRepomixIgnore: config.disableRepomixIgnore,
      disableRepomixIgnoreCf: config.disableRepomixIgnoreCf,
    });
  };

  const syncOnlyLastCommitsUi = () => {
    const disabled = !config.onlyLastCommits;
    dom.lastCommitsCountInput.disabled = !config.onlyLastCommits;
    dom.includeDiffsCheck.disabled = disabled;
    dom.includeRelatedFilesCheck.disabled = disabled;
    dom.includeDiffsLabel?.classList?.toggle('disabled', disabled);
    dom.includeRelatedFilesLabel?.classList?.toggle('disabled', disabled);
    if (dom.disableRepomixIgnoreLabel) {
      dom.disableRepomixIgnoreLabel.title = config.onlyLastCommits
        ? 'Auto-enabled in Only Last Commits mode: skips .repomixignore so changed files are not hidden (uncheck to re-apply)'
        : 'Disable .repomixignore rules when loading Repo Mix';
    }
    if (dom.disableRepomixIgnoreCfLabel) {
      dom.disableRepomixIgnoreCfLabel.title = config.onlyLastCommits
        ? 'Auto-enabled in Only Last Commits mode: skips .repomixignore.cf so changed files are not hidden (uncheck to re-apply; generated bundles stay blocked)'
        : 'Disable .repomixignore.cf rules when loading Repo Mix';
    }
  };

  dom.recentCommitsCheck.onchange = () => {
    const wasOnlyMode = config.onlyLastCommits === true;
    config.includeRecentCommits = dom.recentCommitsCheck.checked;
    if (config.includeRecentCommits) {
      config.onlyLastCommits = false;
      dom.onlyLastCommitsCheck.checked = false;
      if (wasOnlyMode) {
        applyIgnoreOverridesForOnlyMode(false);
      }
    }
    syncOnlyLastCommitsUi();
    saveHudConfig({
      includeRecentCommits: config.includeRecentCommits,
      onlyLastCommits: config.onlyLastCommits,
    });
  };

  dom.onlyLastCommitsCheck.onchange = () => {
    const wasOnlyMode = config.onlyLastCommits === true;
    config.onlyLastCommits = dom.onlyLastCommitsCheck.checked;
    if (config.onlyLastCommits) {
      config.includeRecentCommits = false;
      dom.recentCommitsCheck.checked = false;
    }
    if (config.onlyLastCommits !== wasOnlyMode) {
      applyIgnoreOverridesForOnlyMode(config.onlyLastCommits);
    }
    syncOnlyLastCommitsUi();
    saveHudConfig({
      onlyLastCommits: config.onlyLastCommits,
      includeRecentCommits: config.includeRecentCommits,
    });
  };

  dom.lastCommitsCountInput.onchange = () => {
    const safe = clampLastCommitsCount(dom.lastCommitsCountInput.value);
    config.lastCommitsCount = safe;
    dom.lastCommitsCountInput.value = String(safe);
    saveHudConfig({ lastCommitsCount: safe });
  };

  dom.includeDiffsCheck.onchange = () => {
    config.includeDiffs = dom.includeDiffsCheck.checked;
    saveHudConfig({ includeDiffs: config.includeDiffs });
  };

  dom.includeRelatedFilesCheck.onchange = () => {
    config.includeRelatedFiles = dom.includeRelatedFilesCheck.checked;
    saveHudConfig({ includeRelatedFiles: config.includeRelatedFiles });
  };

  if (config.onlyLastCommits) {
    applyIgnoreOverridesForOnlyMode(true);
    savedNormalIgnoreState = {
      disableRepomixIgnore: false,
      disableRepomixIgnoreCf: false,
    };
  }
  syncOnlyLastCommitsUi();

  dom.disableRepomixIgnoreCheck.onchange = () => {
    config.disableRepomixIgnore = dom.disableRepomixIgnoreCheck.checked;
    if (!config.onlyLastCommits) {
      savedNormalIgnoreState.disableRepomixIgnore = config.disableRepomixIgnore;
    }
    saveHudConfig({ disableRepomixIgnore: config.disableRepomixIgnore });
  };

  dom.disableRepomixIgnoreCfCheck.onchange = () => {
    config.disableRepomixIgnoreCf = dom.disableRepomixIgnoreCfCheck.checked;
    if (!config.onlyLastCommits) {
      savedNormalIgnoreState.disableRepomixIgnoreCf = config.disableRepomixIgnoreCf;
    }
    saveHudConfig({ disableRepomixIgnoreCf: config.disableRepomixIgnoreCf });
  };

  if (dom.undoModeBtn) {
    dom.undoModeBtn.onclick = () => {
      const nextMode = config.undoMode === 'revert_commit' ? 'ref_move' : 'revert_commit';
      config.undoMode = saveHudConfig({ undoMode: nextMode }).undoMode;
      renderState();
    };
  }
}
