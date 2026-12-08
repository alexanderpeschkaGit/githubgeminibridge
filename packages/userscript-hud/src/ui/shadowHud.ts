import type {
  HudState,
  HarvestedPatch,
} from '../types';
import {
  loadHudConfig,
} from '../services/storage';
import { getRunningScriptVersion } from '../services/runtimeInfo';
import {
  clearPatchOidState,
  clearTargetOidState,
  loadPatchOidState,
} from '../services/patchOidStore';
import {
  enqueueHarvestedPatch,
  findDuplicatePatchId,
  runPatchQueue,
} from '../services/patchQueue';
import { resolveHudMountParent } from '../dom/spaMountGuard';
import { HUD_HOST_CSS_TEXT, HUD_STYLES, HUD_SHADOW_STYLES, createHudElement, type HudDomElements } from './hudStylesAndDom';
import { buildHudDomTree } from './hudDomTree';
import { initHudUpdateBanner, type HudUpdateBannerHandle } from './updateBanner';
import { initHudDeployMonitor, type HudDeployMonitorController } from './hudDeployMonitor';
import { SELF_BRIDGE_REPO_SLUG } from '../services/deployMonitor';
import {
  checkForScriptUpdate,
  compareVersions,
  evaluateUpdateState,
  setCachedLatestCommitSha,
  setCachedLatestVersion,
} from '../services/updateChecker';
import { requestReleaseStatus } from '../services/workerClient';
import { bindHudConfigInputs, setRepoHistorySelectRefresher } from './hudConfigBindings';
import { bindRepoHistoryDropdown } from './hudRepoHistoryDropdown';
import { renderHudState } from './hudRender';
import { bindMixAction } from './hudMixAction';
import { applyHudPatch, runHolisticQueuePatch } from './hudApplyPatch';
import { executeHudHistoryStep } from './hudHistoryAction';
import { bindHudTriggerDrag } from './hudTriggerDrag';
import { bindHudPanelDrag, savePanelPosition, syncPanelPosition } from './hudPanelDrag';
import {
  buildHudReviewScope,
  buildReviewScopeKey,
  getPendingForScope,
  isRevisionPending,
  pathsOverlap,
  restoreRevisionPending,
} from '../services/patchReviewStore';

export {
  HUD_STYLES,
  HUD_SHADOW_STYLES,
  createHudElement,
  buildHudDomTree,
  type HudDomElements
};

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
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = buildHudDomTree(config, state);
  let expectedHostCssText = dom.host.style.cssText;
  let expectedHostStyleAttr =
    typeof dom.host.getAttribute === 'function' ? dom.host.getAttribute('style') : null;

  function ensureMounted(): boolean {
    const mountParent = resolveHudMountParent();
    if (!mountParent) return false;

    const existing =
      typeof document.getElementById === 'function'
        ? document.getElementById('gemini-edge-hud-root')
        : null;
    if (existing && existing !== dom.host && typeof existing.remove === 'function') {
      existing.remove();
    }

    if (typeof dom.host.hasAttribute === 'function' ? dom.host.hasAttribute('hidden') : dom.host.getAttribute?.('hidden') !== null) {
      dom.host.removeAttribute?.('hidden');
    }

    const currentStyleAttr =
      typeof dom.host.getAttribute === 'function' ? dom.host.getAttribute('style') : null;
    const styleTampered =
      dom.host.style.cssText !== expectedHostCssText ||
      currentStyleAttr !== expectedHostStyleAttr ||
      dom.host.style.display === 'none' ||
      dom.host.style.visibility === 'hidden' ||
      dom.host.style.opacity === '0';

    if (styleTampered) {
      dom.host.style.cssText = HUD_HOST_CSS_TEXT;
      if (dom.host.style.display === 'none') dom.host.style.display = 'block';
      if (dom.host.style.visibility === 'hidden') dom.host.style.visibility = 'visible';
      if (dom.host.style.opacity === '0') dom.host.style.opacity = '1';
      const postStyleAttr =
        typeof dom.host.getAttribute === 'function' ? dom.host.getAttribute('style') : null;
      if (postStyleAttr !== expectedHostStyleAttr && typeof dom.host.setAttribute === 'function') {
        if (expectedHostStyleAttr === null) {
          dom.host.removeAttribute?.('style');
        } else {
          dom.host.setAttribute('style', expectedHostStyleAttr);
        }
      }
      expectedHostCssText = dom.host.style.cssText;
      expectedHostStyleAttr =
        typeof dom.host.getAttribute === 'function' ? dom.host.getAttribute('style') : null;
    }

    const connected =
      typeof dom.host.isConnected === 'boolean' ? dom.host.isConnected : dom.host.parentNode !== null;
    if (!connected || dom.host.parentNode !== mountParent) {
      mountParent.appendChild(dom.host);
    }

    if (dom.panel.classList?.contains('open')) {
      syncPanelPosition(dom.trigger, dom.panel);
    }

    return true;
  }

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
        const info = await checkForScriptUpdate(opts);
        if (opts?.force && config.workerSecret && (!info || !info.hasUpdate)) {
          try {
            const rel = await requestReleaseStatus(config, {
              repo: SELF_BRIDGE_REPO_SLUG,
              branch: 'main',
              includePublishedScript: true,
            });
            const apiVer = (rel.publishedScriptVersion || '').trim();
            if (apiVer && runningVersion) {
              const evalApi = evaluateUpdateState(runningVersion, apiVer);
              if (evalApi.hasUpdate && (!info?.latestVersion || compareVersions(apiVer, info.latestVersion) > 0)) {
                setCachedLatestVersion(apiVer);
                if (rel.publishedScriptCommitSha) setCachedLatestCommitSha(rel.publishedScriptCommitSha);
                return { ...evalApi, commitSha: rel.publishedScriptCommitSha };
              }
            }
          } catch {
            // Keep raw CDN result if Worker release-status lookup fails
          }
        }
        return info;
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
      onScriptUpdateDetected: (publishedVersion, commitSha) => {
        updateBannerHandle?.notifyPublishedVersion(publishedVersion, commitSha);
      },
    });
  } catch (monitorErr) {
    console.warn('[Gemini Edge HUD] Failed to initialize deploy monitor:', monitorErr);
  }

  function updateState(partial: Partial<HudState>) {
    Object.assign(state, partial);
    renderState();
  }

  let supersededPatchIds = new Set<string>();

  /** Config changes invalidate every snapshot OID: they are repo+branch bound. */
  function resetPatchOidState(reason: string) {
    clearPatchOidState(state);
    supersededPatchIds.clear();
    state.continuationQueue = [];
    updateState({
      status: 'IDLE',
      statusMessage: `🔄 ${reason} Snapshot OID reset — click "Load Repo Mix" before applying patches.`,
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      lastRepairMeta: undefined,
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
      onApplyPatch: (patch) => { void handleApplyPatch(patch); },
      onCheckPatch: (patch) => { void handleCheckPatch(patch); },
      onMarkQueueSuperseded: (ids) => {
        supersededPatchIds = new Set(ids);
      },
    });
    deployMonitor?.syncVisibility();
  }

  // Toggle Panel
  let hasInitialDeployCheckRun = false;
  const openPanel = () => {
    dom.panel.classList.add('open');
    dom.trigger.classList.add('expanded');
    dom.trigger.setAttribute('aria-hidden', 'true');
    dom.trigger.setAttribute('aria-expanded', 'true');
    syncPanelPosition(dom.trigger, dom.panel);
    if (
      !hasInitialDeployCheckRun &&
      config.workerSecret &&
      deployMonitor?.syncVisibility() &&
      !deployMonitor.isPolling()
    ) {
      hasInitialDeployCheckRun = true;
      void deployMonitor.checkNow();
    }
  };
  const closePanel = () => {
    dom.panel.classList.remove('open');
    dom.trigger.classList.remove('expanded');
    dom.trigger.setAttribute('aria-hidden', 'false');
    dom.trigger.setAttribute('aria-expanded', 'false');
  };

  if (activePanelEscapeHandler && typeof document.removeEventListener === 'function') {
    document.removeEventListener('keydown', activePanelEscapeHandler);
    activePanelEscapeHandler = null;
  }
  const handlePanelEscape = (event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    if (!dom.panel.classList.contains('open')) return;
    if (dom.repoHistoryMenu.style.display !== 'none') return;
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

  const refreshRepoHistoryDropdown = bindRepoHistoryDropdown({
    dom,
    config,
    state,
    resetPatchOidState,
    clearTargetOidState,
    renderState,
  });

  bindHudConfigInputs({
    dom,
    config,
    state,
    resetPatchOidState,
    clearTargetOidState,
    renderState,
  });

  setRepoHistorySelectRefresher(refreshRepoHistoryDropdown);

  dom.repoInput?.addEventListener?.('input', () => deployMonitor?.syncVisibility());
  dom.ownerInput?.addEventListener?.('input', () => deployMonitor?.syncVisibility());

  bindMixAction({
    dom,
    config,
    state,
    updateState: (partial) => updateState(partial),
    onMergeSucceeded: ({ baseBranch, mergeCommitOid, bump }) => {
      if (baseBranch === 'main') {
        deployMonitor?.startTracking({ mergeCommitOid, expectedBump: bump });
      }
    },
  });

  const handleApplyPatch = (patch: HarvestedPatch): Promise<boolean> =>
    applyHudPatch(patch, {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      onApplyPatchCustom,
    });

  const handleCheckPatch = async (patch: HarvestedPatch): Promise<boolean> => {
    openPanel();
    // Focused dry-run: the real state is passed so a failed check can park the
    // actual queued patch as revision-pending without touching batch supersede state.
    return runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial: Partial<HudState>) => updateState(partial),
      dryRun: true,
      isFocused: true,
      focusedPatchId: patch.id,
      focusedPatch: patch,
    });
  };

  dom.clearQueueBtn.onclick = () => {
    state.harvestedPatches = [];
    supersededPatchIds.clear();
    renderState();
  };

  dom.checkAllBtn.onclick = async () => {
    if (state.harvestedPatches.length === 0 || state.status === 'PATCHING' || state.status === 'MIXING') return;
    await runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      dryRun: true,
      isFocused: false,
    });
  };

  dom.applyAllBtn.onclick = async () => {
    if (state.harvestedPatches.length === 0 || state.status === 'PATCHING' || state.status === 'MIXING') return;

    if (onApplyPatchCustom) {
      const { applied, total } = await runPatchQueue(
        state.harvestedPatches,
        handleApplyPatch,
        (patch, index, totalCount) => {
          updateState({
            status: 'PATCHING',
            statusMessage: `⏳ [${index + 1}/${totalCount}] Applying patch: "${patch.commitMessage}"...`,
          });
        }
      );
      if (applied === total) {
        updateState({
          status: 'COMMITTED',
          statusMessage: `🎉 All ${applied} patches successfully applied and committed!`,
        });
      }
      return;
    }

    await runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      dryRun: false,
      isFocused: false,
    });
  };

  dom.undoApplyBtn.onclick = async () => {
    await executeHudHistoryStep('undo', {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
    });
  };

  dom.redoApplyBtn.onclick = async () => {
    await executeHudHistoryStep('redo', {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
    });
  };

  const controller: ShadowHudController = {
    getState: () => ({ ...state }),
    updateState: (partial: Partial<HudState>) => {
      updateState(partial);
    },
    openPanel,
    closePanel,
    handleApplyPatch,
    handleCheckPatch,
    ensureMounted,
    getHostElement: () => dom.host,
    addHarvestedPatch: (patch: HarvestedPatch) => {
      const duplicateId = findDuplicatePatchId(state.harvestedPatches, patch);
      if (duplicateId !== null) {
        supersededPatchIds.delete(duplicateId);
        return;
      }
      const scope = buildHudReviewScope(config);
      // Reload-safe parked patches: keep them visible and restorable in the queue
      // while activeQueue excludes reviewStatus === 'revision-pending' from checks/commits.
      if (isRevisionPending(patch.id, scope)) {
        const parkedPatch: HarvestedPatch = { ...patch, reviewStatus: 'revision-pending' };
        const nextParked = enqueueHarvestedPatch(state.harvestedPatches, parkedPatch);
        if (nextParked === state.harvestedPatches) return;
        state.harvestedPatches = nextParked;
        renderState();
        return;
      }
      if (supersededPatchIds.size > 0) {
        state.harvestedPatches = state.harvestedPatches.filter((p) => !supersededPatchIds.has(p.id));
        supersededPatchIds.clear();
      }
      // Check for overlap replacement across other pending entries for this scope.
      try {
        const pendingList = getPendingForScope(buildReviewScopeKey(scope));
        const thisPaths = (patch.payload?.patches || [])
          .map((op) => op.path)
          .filter((path): path is string => Boolean(path));
        for (const pending of pendingList) {
          if (!pathsOverlap(thisPaths, pending.paths)) continue;
          if (pending.patchId === patch.id) continue;
          // remove predecessor if present
          if (pending.patchId) {
            state.harvestedPatches = state.harvestedPatches.filter((p) => p.id !== pending.patchId);
          }
          restoreRevisionPending(pending.patchId, scope);
        }
      } catch {}
      const next = enqueueHarvestedPatch(state.harvestedPatches, patch);
      if (next === state.harvestedPatches) return;
      state.harvestedPatches = next;
      renderState();
    },
  };

  renderState();
  return controller;
}
