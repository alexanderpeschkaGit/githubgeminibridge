import type { HudDomElements } from './hudStylesAndDom';
import {
  buildUpdateUrl,
  checkForScriptUpdate,
  compareVersions,
  evaluateUpdateState,
  evaluateWorkerSkewWarning,
  getCachedLatestCommitSha,
  getCachedLatestVersion,
  getLastExecutedVersion,
  isLegacyV2Running,
  setCachedLatestCommitSha,
  setCachedLatestVersion,
  setLastExecutedVersion,
  type WorkerSkewStatus,
} from '../services/updateChecker';
import { getRunningScriptVersion } from '../services/runtimeInfo';

const TRANSIENT_MESSAGE_MS = 6_000;
const TRIGGER_UPDATE_SUFFIX_RX = /\s*—\s*⬆ Update v[^\s]+ available$/;

type BannerTone = 'update' | 'ok' | 'error';

interface BannerAction {
  label: string;
  url?: string;
  version?: string;
  commitSha?: string;
  className?: string;
  onClick?: () => void;
}

export interface HudUpdateBannerDeps {
  /** Injectable for the Node regression harness; defaults to the real checker. */
  check?: typeof checkForScriptUpdate;
  getLastVersion?: typeof getLastExecutedVersion;
  setLastVersion?: typeof setLastExecutedVersion;
  getCachedLatest?: typeof getCachedLatestVersion;
  setCachedLatest?: typeof setCachedLatestVersion;
  getCachedLatestSha?: typeof getCachedLatestCommitSha;
  setCachedLatestSha?: typeof setCachedLatestCommitSha;
  getRunningVersion?: typeof getRunningScriptVersion;
  reload?: () => void;
}

export interface HudUpdateBannerHandle {
  notifyPublishedVersion: (publishedVersion: string, commitSha?: string, workerStatus?: WorkerSkewStatus) => void;
}

function toggleElementClass(
  el: { className?: string; classList?: DOMTokenList } | null | undefined,
  className: string,
  enabled: boolean,
): void {
  if (!el) return;
  if (el.classList && typeof el.classList.toggle === 'function') {
    el.classList.toggle(className, enabled);
    return;
  }
  const tokens = (el.className || '').split(/\s+/).filter(Boolean);
  const exists = tokens.includes(className);
  if (enabled && !exists) {
    tokens.push(className);
  } else if (!enabled && exists) {
    const idx = tokens.indexOf(className);
    if (idx >= 0) tokens.splice(idx, 1);
  }
  el.className = tokens.join(' ');
}

/**
 * Surfaces the self-update state inside the panel AND lights up both the header
 * update button and collapsed floating trigger whenever a newer release is waiting.
 * The release-asset button only opens Tampermonkey's install page — updates are never
 * triggered programmatically.
 */
export function initHudUpdateBanner(dom: HudDomElements, deps: HudUpdateBannerDeps = {}): HudUpdateBannerHandle {
  const check = deps.check ?? checkForScriptUpdate;
  const getLastVersion = deps.getLastVersion ?? getLastExecutedVersion;
  const setLastVersion = deps.setLastVersion ?? setLastExecutedVersion;
  const getCachedLatest = deps.getCachedLatest ?? getCachedLatestVersion;
  const setCachedLatest = deps.setCachedLatest ?? setCachedLatestVersion;
  const getCachedLatestSha = deps.getCachedLatestSha ?? getCachedLatestCommitSha;
  const setCachedLatestSha = deps.setCachedLatestSha ?? setCachedLatestCommitSha;
  const getRunningVersion = deps.getRunningVersion ?? getRunningScriptVersion;
  const reload =
    deps.reload ??
    (() => {
      try {
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
          return;
        }
      } catch {
        // Fallback to global location if sandboxed window.location proxy throws.
      }
      if (typeof location !== 'undefined' && typeof location.reload === 'function') {
        location.reload();
      }
    });

  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let currentAction: BannerAction | null = null;
  let installUrl = '';
  let installVersion = '';
  let installCommitSha = '';
  let lastNotifiedPublishedVersion = '';
  let lastWorkerStatus: WorkerSkewStatus | undefined;

  const runningVersion = (getRunningVersion() || '').trim();
  const baseHeaderTitle = runningVersion
    ? `Check published userscript version (running v${runningVersion})`
    : 'Check published userscript version';
  dom.updateCheckBtn.title = baseHeaderTitle;

  // The panel stylesheet starts the banner hidden; keep that state explicit so a
  // silent background check never leaves a visible empty banner behind.
  dom.updateBanner.style.display = 'none';

  const setUpdateWaitingIndicator = (latestVersion: string | null) => {
    const waiting = (latestVersion || '').trim();
    const hasWaiting = Boolean(waiting);

    toggleElementClass(dom.updateCheckBtn, 'has-update', hasWaiting);
    dom.updateCheckBtn.title = hasWaiting
      ? `Update available: v${waiting}${runningVersion ? ` (running v${runningVersion})` : ''} — click to install or re-check`
      : baseHeaderTitle;
    dom.updateCheckBtn.setAttribute?.(
      'aria-label',
      hasWaiting ? `Update available: v${waiting}` : 'Check published userscript version',
    );

    if (dom.trigger) {
      toggleElementClass(dom.trigger, 'has-update', hasWaiting);
      if (hasWaiting) {
        dom.trigger.setAttribute?.('data-update-version', waiting);
      } else {
        dom.trigger.removeAttribute?.('data-update-version');
      }
      const cleanBaseTitle = (dom.trigger.title || 'Gemini Edge HUD').replace(TRIGGER_UPDATE_SUFFIX_RX, '').trim();
      dom.trigger.title = hasWaiting ? `${cleanBaseTitle} — ⬆ Update v${waiting} available` : cleanBaseTitle;
      dom.trigger.setAttribute?.(
        'aria-label',
        hasWaiting ? `Toggle Gemini Edge HUD (update v${waiting} available)` : 'Toggle Gemini Edge HUD',
      );
    }
  };

  let dismissBtn: HTMLButtonElement | null = null;
  if (typeof document !== 'undefined' && typeof dom.updateBanner?.appendChild === 'function') {
    dismissBtn = document.createElement('button');
    dismissBtn.className = 'hud-banner-dismiss-btn';
    dismissBtn.textContent = '×';
    dismissBtn.title = 'Dismiss';
    dismissBtn.type = 'button';
    dismissBtn.style.display = 'none';
    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hide();
    });
    dom.updateBanner.appendChild(dismissBtn);
  }

  const hide = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    installUrl = '';
    installVersion = '';
    installCommitSha = '';
    currentAction = null;
    if (dismissBtn) {
      dismissBtn.style.display = 'none';
    }
    dom.updateBanner.style.display = 'none';
  };

  const show = (message: string, tone: BannerTone, action?: BannerAction, persistent: boolean = false) => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    currentAction = action ?? null;
    installUrl = action?.url || '';
    installVersion = action?.version || '';
    installCommitSha = action?.commitSha || '';
    dom.updateBanner.className = `hud-update-banner ${tone}`;
    dom.updateBannerText.textContent = message;
    dom.updateBannerBtn.textContent = action ? action.label : '×';
    dom.updateBannerBtn.className = action?.className ? `hud-btn ${action.className}` : 'hud-btn hud-btn-primary';
    dom.updateBannerBtn.title = action
      ? action.onClick
        ? action.label
        : 'Open the Tampermonkey update page'
      : 'Dismiss';
    if (dismissBtn) {
      dismissBtn.style.display = action ? 'inline-flex' : 'none';
    }
    dom.updateBanner.style.display = 'flex';
    if (!persistent) {
      hideTimer = setTimeout(hide, TRANSIENT_MESSAGE_MS);
    }
  };

  const formatAvailableUpdateText = (
    currentVer: string,
    latestVer: string,
    workerStatus?: WorkerSkewStatus,
  ): string => {
    const base = `⬆ HUD v${latestVer} is available (running v${currentVer}).`;
    const warning = evaluateWorkerSkewWarning(latestVer, workerStatus);
    return warning ? `${base} ⚠️ ${warning}` : base;
  };

  const showAvailableUpdate = (
    currentVer: string,
    latestVer: string,
    commitSha?: string,
    workerStatus?: WorkerSkewStatus,
  ) => {
    const cleanSha = (commitSha || '').trim();
    if (workerStatus !== undefined) {
      lastWorkerStatus = workerStatus;
    }
    const effectiveWorkerStatus = workerStatus !== undefined ? workerStatus : lastWorkerStatus;
    lastNotifiedPublishedVersion = latestVer;
    setUpdateWaitingIndicator(latestVer);
    show(
      formatAvailableUpdateText(currentVer, latestVer, effectiveWorkerStatus),
      'update',
      {
        label: `⬆ Install v${latestVer}`,
        url: buildUpdateUrl(latestVer, cleanSha || undefined),
        version: latestVer,
        commitSha: cleanSha || undefined,
      },
      true,
    );
  };

  dom.updateBannerBtn.addEventListener('click', () => {
    if (currentAction?.onClick) {
      currentAction.onClick();
      return;
    }
    if (!installUrl) {
      hide();
      return;
    }
    const targetUrl = installUrl;
    const targetVersion = installVersion;
    // This instance keeps executing until the page reloads; leaving the banner up
    // would keep claiming an update that Tampermonkey already installed.
    hide();
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(targetUrl, '_blank', 'noopener');
    }
    show(
      targetVersion
        ? `ℹ️ Reload this page after installing v${targetVersion} to activate it.`
        : 'ℹ️ Reload this page after installing to activate the updated interface.',
      'ok',
      {
        label: '🔄 Reload',
        className: 'hud-btn-primary hud-btn-reload',
        onClick: () => {
          hide();
          reload();
        },
      },
      true,
    );
  });

  const runCheck = async (force: boolean, startup: boolean = false) => {
    dom.updateCheckBtn.disabled = true;
    try {
      const info = await check(startup ? { force, startup: true } : { force });
      if (!info) return; // throttled background check

      if (!info.currentVersion) {
        // Without GM_info the comparison is impossible; a manual click must still
        // report something instead of looking dead.
        const message = `⚠️ Running version unknown — published is v${info.latestVersion}. Reinstall the userscript if this persists.`;
        if (force) {
          show(message, 'error', undefined, true);
        } else {
          console.warn('[Gemini Edge HUD]', message);
        }
        return;
      }

      if (info.hasUpdate) {
        if (info.commitSha) {
          setCachedLatestSha(info.commitSha);
        }
        const workerStatus: WorkerSkewStatus | undefined =
          info.liveWorkerVersion !== undefined ||
          info.workerReachable !== undefined ||
          info.workerCheckError !== undefined
            ? {
                liveWorkerVersion: info.liveWorkerVersion,
                workerReachable: info.workerReachable,
                workerCheckError: info.workerCheckError,
              }
            : undefined;
        showAvailableUpdate(info.currentVersion, info.latestVersion, info.commitSha, workerStatus);
      } else {
        setCachedLatestSha('');
        setUpdateWaitingIndicator(null);
        if (force) {
          // A manual "up to date" stays a toast: a sticky all-clear banner would
          // outlive its usefulness and just sit in the panel.
          show(`✅ HUD is up to date (v${info.currentVersion}).`, 'ok');
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[Gemini Edge HUD] Update check failed:', err);
      if (force) show(`⚠️ Update check failed: ${message}`, 'error');
    } finally {
      dom.updateCheckBtn.disabled = false;
    }
  };

  dom.updateCheckBtn.addEventListener('click', () => {
    void runCheck(true);
  });

  // Version tracking: once the new script version is executing, the page has
  // already reloaded — record the version and only surface a brief toast on upgrade.
  if (runningVersion) {
    const lastExecuted = (getLastVersion() || '').trim();
    if (!lastExecuted) {
      setLastVersion(runningVersion);
    } else if (lastExecuted !== runningVersion) {
      setLastVersion(runningVersion);
      const isUpgrade =
        isLegacyV2Running(lastExecuted, runningVersion) || compareVersions(runningVersion, lastExecuted) > 0;
      if (isUpgrade) {
        show(`✅ Updated to v${runningVersion}.`, 'ok');
      }
    }

    // Immediate zero-latency hydration: if a newer published version was already
    // discovered earlier, light up the header button and floating trigger right away.
    const cachedLatest = (getCachedLatest() || '').trim();
    if (cachedLatest) {
      const cachedState = evaluateUpdateState(runningVersion, cachedLatest);
      if (cachedState.hasUpdate) {
        const cachedSha = (getCachedLatestSha() || '').trim();
        showAvailableUpdate(cachedState.currentVersion, cachedState.latestVersion, cachedSha || undefined);
      } else {
        setCachedLatest('');
        setCachedLatestSha('');
        setUpdateWaitingIndicator(null);
      }
    }
  }

  // Startup check respects the 6-hour cooldown (cached updates already hydrate
  // synchronously above), while staying silent on offline errors and up-to-date responses.
  void runCheck(false, true);

  return {
    notifyPublishedVersion: (publishedVersion: string, commitSha?: string, workerStatus?: WorkerSkewStatus) => {
      const latest = (publishedVersion || '').trim();
      const sha = (commitSha || '').trim();
      if (!latest || !runningVersion) return;
      const evaluated = evaluateUpdateState(runningVersion, latest);
      if (!evaluated.hasUpdate) return;
      const cmp = lastNotifiedPublishedVersion
        ? compareVersions(evaluated.latestVersion, lastNotifiedPublishedVersion)
        : 1;
      if (cmp < 0) return;
      if (workerStatus !== undefined) {
        lastWorkerStatus = workerStatus;
      }
      setCachedLatest(latest);
      if (sha) {
        setCachedLatestSha(sha);
      } else if (cmp > 0) {
        setCachedLatestSha('');
      }
      setUpdateWaitingIndicator(evaluated.latestVersion);
      if (cmp === 0) {
        if (sha && currentAction && !currentAction.onClick && installUrl && sha !== installCommitSha) {
          const nextUrl = buildUpdateUrl(evaluated.latestVersion, sha);
          installCommitSha = sha;
          installUrl = nextUrl;
          currentAction.url = nextUrl;
        }
        if (
          workerStatus !== undefined &&
          dom.updateBanner.style.display !== 'none' &&
          currentAction &&
          !currentAction.onClick &&
          installVersion === evaluated.latestVersion
        ) {
          dom.updateBannerText.textContent = formatAvailableUpdateText(
            evaluated.currentVersion,
            evaluated.latestVersion,
            workerStatus,
          );
        }
        return;
      }
      showAvailableUpdate(evaluated.currentVersion, evaluated.latestVersion, sha || undefined, workerStatus);
    },
  };
}
