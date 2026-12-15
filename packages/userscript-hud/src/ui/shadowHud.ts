import type { HudState, HarvestedPatch } from '../types';
import { formatFullRepoName, loadHudConfig, saveHudConfig } from '../services/storage';
import { getRunningScriptVersion } from '../services/runtimeInfo';
import { clearPatchOidState, clearTargetOidState, loadPatchOidState } from '../services/patchOidStore';
import { createHudHostMountEnsurer } from '../dom/spaMountGuard';
import {
  HUD_HOST_CSS_TEXT,
  HUD_STYLES,
  HUD_SHADOW_STYLES,
  createHudElement,
  type HudDomElements,
} from './hudStylesAndDom';
import { buildHudDomTree } from './hudDomTree';
import { syncRepoOwnerVisibility } from './hudDomTypes';
import { initHudUpdateBanner, type HudUpdateBannerHandle } from './updateBanner';
import { initHudDeployMonitor, type HudDeployMonitorController } from './hudDeployMonitor';
import { initHudCiChecks, type HudCiChecksController } from './hudCiChecks';
import { createStablePatchId } from '../services/patchIdentity';
import { SELF_BRIDGE_REPO_SLUG } from '../services/deployMonitor';
import {
  checkForScriptUpdate,
  compareVersions,
  evaluateUpdateState,
  setCachedLatestCommitSha,
  setCachedLatestVersion,
  type WorkerSkewStatus,
} from '../services/updateChecker';
import { checkWorkerHealth, requestReleaseStatus } from '../services/workerClient';
import { bindHudConfigInputs, setRepoHistorySelectRefresher } from './hudConfigBindings';
import { bindRepoHistoryDropdown } from './hudRepoHistoryDropdown';
import { renderHudState } from './hudRender';
import { bindMixAction } from './hudMixAction';
import { bindHudQueueActions } from './hudQueueActions';
import { bindHudTriggerDrag, positionPanelRelativeToTrigger } from './hudTriggerDrag';
import { bindHudPanelDrag, savePanelPosition, syncPanelPosition } from './hudPanelDrag';
import { createClearedCheckDiffState } from './hudDiffView';
import { initHudRepoMismatchGuard, type HudRepoMismatchGuardHandle } from './hudRepoMismatchPopup';

export { HUD_STYLES, HUD_SHADOW_STYLES, createHudElement, buildHudDomTree, type HudDomElements };

export interface ShadowHudController {
  getState: () => HudState;
  updateState: (partial: Partial<HudState>) => void;
  openPanel: () => void;
  closePanel: () => void;
  handleApplyPatch: (patch: HarvestedPatch) => Promise<boolean>;
  handleCheckPatch?: (patch: HarvestedPatch) => Promise<boolean>;
  addHarvestedPatch: (patch: HarvestedPatch) => void;
  ensureMounted?: () => boolean;
  getHostElement?: () => HTMLDivElement;
  checkRepoMismatch?: () => void;
}

let activePanelEscapeHandler: ((event: Event) => void) | null = null;

export function mountShadowHud(onApplyPatchCustom?: (patch: HarvestedPatch) => Promise<boolean>): ShadowHudController {
  if (typeof document === 'undefined') {
    throw new Error('mountShadowHud requires a DOM environment');
  }

  const config = loadHudConfig();
  const state: HudState = {
    ...loadPatchOidState(config),
    lastMixStats: null,
    status: 'IDLE',
    statusMessage: config.workerSecret
      ? 'Ready. Load Repo Mix or commit patches.'
      : 'Set your Worker Secret (WORKER_SECRET) in the panel before using the bridge.',
    retryCount: 0,
    lastErrors: [],
    lastFileContexts: [],
    lastCheckDiffs: [],
    lastCheckedPayload: null,
    lastCheckScopeLabel: undefined,
    lastCheckFocusedPatchId: undefined,
    expandedDiffKey: null,
    itemDiffViewMode: 'diff',
    batchDiffViewMode: 'json',
    checkDiffViewMode: 'diff',
    checkDiffExpanded: false,
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = buildHudDomTree(config, state);
  const ensureMounted = createHudHostMountEnsurer({
    host: dom.host,
    hostCssText: HUD_HOST_CSS_TEXT,
    onAfterEnsure: () => {
      if (dom.panel.classList?.contains('open')) {
        syncPanelPosition(dom.trigger, dom.panel);
      }
    },
  });

  // Surfaces the actually executing script version: a stale Tampermonkey install is
  // otherwise indistinguishable from a logic bug when diagnosing HUD behaviour.
  const runningVersion = getRunningScriptVersion();
  if (runningVersion && dom.title) {
    dom.title.textContent = `⚡ Cloudflare Edge HUD v${runningVersion}`;
  }
  let updateBannerHandle: HudUpdateBannerHandle | null = null;
  try {
    updateBannerHandle = initHudUpdateBanner(dom, {
      check: async (opts) => {
        let result = await checkForScriptUpdate(opts);
        let liveWorkerVersion = '';
        let workerReachable: boolean | undefined;
        if (opts?.force && config.workerSecret && (!result || !result.hasUpdate)) {
          try {
            const rel = await requestReleaseStatus(config, {
              repo: SELF_BRIDGE_REPO_SLUG,
              branch: 'main',
              includePublishedScript: true,
            });
            if (rel.workerVersion) {
              liveWorkerVersion = rel.workerVersion.trim();
              workerReachable = true;
            }
            const apiVer = (rel.publishedScriptVersion || '').trim();
            if (apiVer && runningVersion) {
              const evalApi = evaluateUpdateState(runningVersion, apiVer);
              if (evalApi.hasUpdate && (!result?.latestVersion || compareVersions(apiVer, result.latestVersion) > 0)) {
                setCachedLatestVersion(apiVer);
                if (rel.publishedScriptCommitSha) setCachedLatestCommitSha(rel.publishedScriptCommitSha);
                result = { ...evalApi, commitSha: rel.publishedScriptCommitSha };
              }
            }
          } catch {
            // Keep raw CDN result if Worker release-status lookup fails
          }
        }
        if (result?.hasUpdate && config.workerUrl && !liveWorkerVersion) {
          try {
            const health = await checkWorkerHealth(config, { bustCache: true });
            liveWorkerVersion = (health?.version || '').trim();
            workerReachable = Boolean(health);
          } catch {
            workerReachable = false;
          }
        }
        if (result && (liveWorkerVersion || workerReachable !== undefined)) {
          return {
            ...result,
            ...(liveWorkerVersion ? { liveWorkerVersion } : {}),
            ...(workerReachable !== undefined ? { workerReachable } : {}),
          };
        }
        return result;
      },
    });
  } catch (bannerErr) {
    console.warn('[Gemini Edge HUD] Failed to initialize update banner:', bannerErr);
  }

  let deployMonitor: HudDeployMonitorController | null = null;
  try {
    deployMonitor = initHudDeployMonitor({
      dom,
      config,
      onScriptUpdateDetected: (publishedVersion, commitSha, workerStatus?: WorkerSkewStatus) => {
        updateBannerHandle?.notifyPublishedVersion(publishedVersion, commitSha, workerStatus);
      },
    });
  } catch (monitorErr) {
    console.warn('[Gemini Edge HUD] Failed to initialize deploy monitor:', monitorErr);
  }

  let ciChecks: HudCiChecksController | null = null;
  let dismissMergeConfirm: () => void = () => {};

  function updateState(partial: Partial<HudState>) {
    Object.assign(state, partial);
    renderState();
  }

  /** Config changes invalidate every snapshot OID: they are repo+branch bound. */
  function resetPatchOidState(reason: string) {
    dismissMergeConfirm();
    clearPatchOidState(state);
    queueActions.clearSupersededPatches();
    state.continuationQueue = [];
    ciChecks?.stopPolling();
    updateState({
      status: 'IDLE',
      statusMessage: `🔄 ${reason} Snapshot OID reset — click "Load Repo Mix" before applying patches.`,
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      lastRepairMeta: undefined,
      lastCheckDiffs: [],
      lastCheckedPayload: null,
      lastCheckScopeLabel: undefined,
      lastCheckFocusedPatchId: undefined,
      expandedDiffKey: null,
      checkDiffExpanded: false,
      repairPromptInserted: false,
      nextBatchPromptInserted: false,
      continuationQueue: [],
    });
  }

  // Helper to re-render UI state
  function renderState() {
    renderHudState({
      dom,
      state,
      config,
      updateState: (partial) => updateState(partial),
      onApplyPatch: (patch) => {
        void queueActions.handleApplyPatch(patch);
      },
      onCheckPatch: (patch) => {
        void queueActions.handleCheckPatch(patch);
      },
      onMarkQueueSuperseded: (ids) => {
        queueActions.markQueueSuperseded(ids);
      },
    });
    triggerDeployCheckIfVisible();
  }

  // Toggle Panel
  let hasInitialDeployCheckRun = false;
  const triggerDeployCheckIfVisible = () => {
    if (!deployMonitor) return;
    const visible = deployMonitor.syncVisibility();
    if (!visible) {
      hasInitialDeployCheckRun = false;
      return;
    }
    if (
      dom.panel.classList?.contains('open') &&
      !hasInitialDeployCheckRun &&
      config.workerSecret &&
      !deployMonitor.isPolling()
    ) {
      hasInitialDeployCheckRun = true;
      void deployMonitor.checkNow();
    }
  };

  let repoMismatchGuard: HudRepoMismatchGuardHandle | null = null;

  const openPanel = () => {
    const wasOpen = dom.panel.classList.contains('open');
    dom.panel.classList.add('open');
    dom.trigger.classList.add('expanded');
    dom.trigger.setAttribute('aria-hidden', 'true');
    dom.trigger.setAttribute('aria-expanded', 'true');
    triggerDeployCheckIfVisible();
    repoMismatchGuard?.checkNow();
    if (!wasOpen) {
      savePanelPosition(null);
      positionPanelRelativeToTrigger(dom.trigger, dom.panel);
    } else {
      syncPanelPosition(dom.trigger, dom.panel);
    }
  };
  const closePanel = () => {
    dismissMergeConfirm();
    dom.panel.classList.remove('open');
    dom.trigger.classList.remove('expanded');
    dom.trigger.setAttribute('aria-hidden', 'false');
    dom.trigger.setAttribute('aria-expanded', 'false');
    savePanelPosition(null);
  };

  if (activePanelEscapeHandler && typeof document.removeEventListener === 'function') {
    document.removeEventListener('keydown', activePanelEscapeHandler);
    activePanelEscapeHandler = null;
  }
  const handlePanelEscape = (event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    if (!dom.panel.classList.contains('open')) return;
    if (dom.repoHistoryMenu.style.display !== 'none') return;
    if (dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== 'none') return;
    closePanel();
  };
  dom.shadowRoot.addEventListener?.('keydown', handlePanelEscape);
  if (typeof document.addEventListener === 'function') {
    activePanelEscapeHandler = handlePanelEscape;
    document.addEventListener('keydown', handlePanelEscape);
  }

  bindHudTriggerDrag({
    trigger: dom.trigger,
    panel: dom.panel,
    onToggle: () => {
      if (dom.panel.classList.contains('open')) {
        closePanel();
      } else {
        openPanel();
      }
    },
    onTriggerReposition: () => savePanelPosition(null),
    onSyncPanel: () => syncPanelPosition(dom.trigger, dom.panel),
  });
  bindHudPanelDrag({
    header: dom.header,
    trigger: dom.trigger,
    panel: dom.panel,
    onMinimize: closePanel,
  });
  dom.closeBtn.onclick = closePanel;

  const resetTargetOidAndCiState = (st: Parameters<typeof clearTargetOidState>[0]) => {
    dismissMergeConfirm();
    clearTargetOidState(st);
    Object.assign(state, createClearedCheckDiffState());
    ciChecks?.stopPolling();
  };

  const refreshRepoHistoryDropdown = bindRepoHistoryDropdown({
    dom,
    config,
    state,
    resetPatchOidState,
    clearTargetOidState: resetTargetOidAndCiState,
    renderState,
    onRepoConfigChanged: () => {
      repoMismatchGuard?.checkNow();
    },
  });

  bindHudConfigInputs({
    dom,
    config,
    state,
    resetPatchOidState,
    clearTargetOidState: resetTargetOidAndCiState,
    renderState,
    onRepoConfigChanged: () => {
      repoMismatchGuard?.checkNow();
    },
  });

  setRepoHistorySelectRefresher(refreshRepoHistoryDropdown);

  dom.repoInput?.addEventListener?.('input', () => triggerDeployCheckIfVisible());
  dom.ownerInput?.addEventListener?.('input', () => triggerDeployCheckIfVisible());
  dom.secretInput?.addEventListener?.('input', () => triggerDeployCheckIfVisible());
  dom.secretInput?.addEventListener?.('change', () => triggerDeployCheckIfVisible());

  const onConversationRepoBound = () => {
    repoMismatchGuard?.checkNow();
  };

  const mixActions = bindMixAction({
    dom,
    config,
    state,
    updateState: (partial) => updateState(partial),
    onMergeSucceeded: ({ baseBranch, mergeCommitOid, bump }) => {
      ciChecks?.stopPolling();
      if (baseBranch === 'main') {
        deployMonitor?.startTracking({ mergeCommitOid, expectedBump: bump });
      }
    },
    onConversationRepoBound,
    onStopCiPolling: () => {
      ciChecks?.stopPolling();
    },
  });
  dismissMergeConfirm = mixActions.dismissMergeConfirm;

  const queueActions = bindHudQueueActions({
    dom,
    config,
    state,
    openPanel,
    updateState: (partial) => updateState(partial),
    renderState,
    onApplyPatchCustom,
    onConversationRepoBound,
    onPatchCommitted: (info) => {
      ciChecks?.notifyCommitLanded(info);
    },
  });

  try {
    ciChecks = initHudCiChecks({
      dom,
      config,
      state,
      updateState: (partial) => updateState(partial),
      onQueueWorkflowPatch: (payload) => {
        queueActions.addHarvestedPatch({
          id: createStablePatchId('v2_json', payload),
          mode: 'v2_json',
          commitMessage: payload.commitMessage,
          payload,
          timestamp: new Date().toLocaleTimeString(),
        });
      },
    });
  } catch (ciErr) {
    console.warn('[Gemini Edge HUD] Failed to initialize CI checks monitor:', ciErr);
  }

  try {
    repoMismatchGuard = initHudRepoMismatchGuard({
      dom,
      config,
      onSwitchRepo: (detectedRepo) => {
        const slashIdx = detectedRepo.indexOf('/');
        const nextOwner = slashIdx > 0 ? detectedRepo.slice(0, slashIdx) : config.owner;
        const nextRepo = formatFullRepoName(detectedRepo, nextOwner);
        if (!nextRepo) return;
        config.owner = nextOwner;
        config.repo = nextRepo;
        dom.ownerInput.value = config.owner;
        dom.repoInput.value = config.repo;
        syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, config.repo);
        const tip = `Repository: ${config.repo}`;
        dom.repoInput.title = tip;
        dom.inputCombo.title = tip;
        const baseTitle = `Gemini Edge HUD (${config.repo}${config.branch ? ` @ ${config.branch}` : ''})`;
        const waiting = dom.trigger.getAttribute?.('data-update-version')?.trim() || '';
        dom.trigger.title = waiting ? `${baseTitle} — ⬆ Update v${waiting} available` : baseTitle;
        saveHudConfig({ owner: config.owner, repo: config.repo });
        resetPatchOidState(`Switched to "${config.repo}".`);
        refreshRepoHistoryDropdown();
        renderState();
      },
    });
  } catch (mismatchErr) {
    console.warn('[Gemini Edge HUD] Failed to initialize repo mismatch guard:', mismatchErr);
  }

  const controller: ShadowHudController = {
    getState: () => ({ ...state }),
    updateState: (partial: Partial<HudState>) => {
      updateState(partial);
    },
    openPanel,
    closePanel,
    handleApplyPatch: queueActions.handleApplyPatch,
    handleCheckPatch: queueActions.handleCheckPatch,
    ensureMounted,
    getHostElement: () => dom.host,
    addHarvestedPatch: queueActions.addHarvestedPatch,
    checkRepoMismatch: () => {
      repoMismatchGuard?.checkNow();
    },
  };

  renderState();
  return controller;
}
