import { mountShadowHud, ShadowHudController } from './ui/shadowHud';
import { startDomHarvester, type DetectedContext } from './dom/harvester';
import { resolveHudMountParent, startHudMountGuard } from './dom/spaMountGuard';
import { loadHudConfig } from './services/storage';
import { getRunningScriptVersion, reportHudInitFailure } from './services/runtimeInfo';

export * from './types';
export * from './services/storage';
export * from './services/workerClient';
export * from './services/selfHealing';
export * from './dom/injector';
export * from './dom/harvester';
export * from './dom/spaMountGuard';
export * from './ui/shadowHud';

let controllerInstance: ShadowHudController | null = null;
let stopMountGuard: (() => void) | null = null;
let pendingBootListener = false;

export function initGeminiEdgeHud(): ShadowHudController | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  // Only run in the top window, ignore Google sub-iframes (accounts, ogs)
  if (window.top !== window.self) {
    return null;
  }

  // Ensure existing instance stays attached across SPA navigations
  if (controllerInstance) {
    controllerInstance.ensureMounted?.();
    return controllerInstance;
  }

  if (!resolveHudMountParent()) {
    if (!pendingBootListener && typeof document.addEventListener === 'function') {
      pendingBootListener = true;
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          pendingBootListener = false;
          initGeminiEdgeHud();
        },
        { once: true }
      );
    }
    return null;
  }

  const runningVersion = getRunningScriptVersion();

  try {
    const cfg = loadHudConfig();
    console.log(`[Gemini Edge HUD] Initializing (script v${runningVersion || 'unknown'}) with config:`, {
      workerUrl: cfg.workerUrl,
      repo: cfg.repo,
      branch: cfg.branch,
    });

    controllerInstance = mountShadowHud();

    const harvesterObserver = startDomHarvester(
      (patch) => {
        controllerInstance?.addHarvestedPatch(patch);
      },
      (patch) => {
        controllerInstance?.handleApplyPatch(patch);
      },
      (patch) => {
        // Trigger focused check via controller if available
        (controllerInstance as any)?.handleCheckPatch?.(patch);
      },
      (context: DetectedContext) => {
        (controllerInstance as any)?.handleContextDetected?.(context);
      }
    );

    stopMountGuard?.();
    stopMountGuard = startHudMountGuard({
      getHost: () => controllerInstance?.getHostElement?.() ?? null,
      ensureMounted: () => controllerInstance?.ensureMounted?.() ?? false,
      onRouteSettled: () => {
        harvesterObserver.rescan?.();
      },
    });
  } catch (error) {
    reportHudInitFailure(error);
    return null;
  }

  console.log(`⚡ [Gemini Edge HUD] Successfully mounted v${runningVersion || 'unknown'} in Shadow DOM.`);
  return controllerInstance;
}

// Auto-run if in browser environment
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initGeminiEdgeHud());
  } else {
    initGeminiEdgeHud();
  }
}
