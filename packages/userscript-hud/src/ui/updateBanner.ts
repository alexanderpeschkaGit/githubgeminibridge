import type { HudDomElements } from './hudStylesAndDom';
import {
  buildUpdateUrl,
  checkForScriptUpdate,
  compareVersions,
  getLastExecutedVersion,
  isLegacyV2Running,
  setLastExecutedVersion,
} from '../services/updateChecker';
import { getRunningScriptVersion } from '../services/runtimeInfo';

const TRANSIENT_MESSAGE_MS = 6_000;

type BannerTone = 'update' | 'ok' | 'error';

interface BannerAction {
  label: string;
  url?: string;
  version?: string;
  className?: string;
  onClick?: () => void;
}

export interface HudUpdateBannerDeps {
  /** Injectable for the Node regression harness; defaults to the real checker. */
  check?: typeof checkForScriptUpdate;
  getLastVersion?: typeof getLastExecutedVersion;
  setLastVersion?: typeof setLastExecutedVersion;
  getRunningVersion?: typeof getRunningScriptVersion;
  reload?: () => void;
}

/**
 * Surfaces the self-update state inside the panel. The raw-URL button only opens
 * Tampermonkey's install page — updates are never triggered programmatically.
 */
export function initHudUpdateBanner(dom: HudDomElements, deps: HudUpdateBannerDeps = {}): void {
  const check = deps.check ?? checkForScriptUpdate;
  const getLastVersion = deps.getLastVersion ?? getLastExecutedVersion;
  const setLastVersion = deps.setLastVersion ?? setLastExecutedVersion;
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

  const runningVersion = (getRunningVersion() || '').trim();
  if (runningVersion) {
    dom.updateCheckBtn.title = `Check published userscript version (running v${runningVersion})`;
  }
  // The panel stylesheet starts the banner hidden; keep that state explicit so a
  // silent background check never leaves a visible empty banner behind.
  dom.updateBanner.style.display = 'none';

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
    currentAction = null;
    if (dismissBtn) {
      dismissBtn.style.display = 'none';
    }
    dom.updateBanner.style.display = 'none';
  };

  const show = (
    message: string,
    tone: BannerTone,
    action?: BannerAction,
    persistent: boolean = false
  ) => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    currentAction = action ?? null;
    installUrl = action?.url || '';
    installVersion = action?.version || '';
    dom.updateBanner.className = `hud-update-banner ${tone}`;
    dom.updateBannerText.textContent = message;
    dom.updateBannerBtn.textContent = action ? action.label : '×';
    dom.updateBannerBtn.className = action?.className
      ? `hud-btn ${action.className}`
      : 'hud-btn hud-btn-primary';
    dom.updateBannerBtn.title = action
      ? (action.onClick ? action.label : 'Open the Tampermonkey update page')
      : 'Dismiss';
    if (dismissBtn) {
      dismissBtn.style.display = action ? 'inline-flex' : 'none';
    }
    dom.updateBanner.style.display = 'flex';
    if (!persistent) {
      hideTimer = setTimeout(hide, TRANSIENT_MESSAGE_MS);
    }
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
      true
    );
  });

  const runCheck = async (force: boolean) => {
    dom.updateCheckBtn.disabled = true;
    try {
      const info = await check({ force });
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
        show(
          `⬆ HUD v${info.latestVersion} is available (running v${info.currentVersion}).`,
          'update',
          {
            label: `⬆ Install v${info.latestVersion}`,
            url: buildUpdateUrl(info.latestVersion),
            version: info.latestVersion,
          },
          true
        );
      } else if (force) {
        // A manual "up to date" stays a toast: a sticky all-clear banner would
        // outlive its usefulness and just sit in the panel.
        show(`✅ HUD is up to date (v${info.currentVersion}).`, 'ok');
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
        isLegacyV2Running(lastExecuted, runningVersion) ||
        compareVersions(runningVersion, lastExecuted) > 0;
      if (isUpgrade) {
        show(`✅ Updated to v${runningVersion}.`, 'ok');
      }
    }
  }

  // Throttled background check (once per 6h); manual checks always bypass it.
  void runCheck(false);
}
