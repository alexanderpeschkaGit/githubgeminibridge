/**
 * SPA Mount Guard & Route-Scoped Navigation Observer
 *
 * Keeps the Shadow-DOM HUD host mounted and visible across React/Angular
 * hydration sweeps, document.body replacements, and silent history.pushState
 * route transitions (e.g. aistudio.google.com/apps).
 */

export interface HudMountGuardOptions {
  hostId?: string;
  getHost: () => HTMLElement | null;
  ensureMounted: () => boolean;
  onRouteSettled?: (url: string) => void;
  settleMs?: number;
  followUpMs?: number;
}

/**
 * Prefers `document.documentElement` (immune to `document.body` hydration swaps
 * and body stacking contexts), falling back to `document.body` for minimal DOMs.
 */
export function resolveHudMountParent(): HTMLElement | null {
  if (typeof document === "undefined") return null;

  const docEl = document.documentElement as HTMLElement | null | undefined;
  if (docEl && typeof docEl.appendChild === "function") {
    return docEl;
  }

  const body = document.body as HTMLElement | null | undefined;
  if (body && typeof body.appendChild === "function") {
    return body;
  }

  return null;
}

/**
 * Finds a page CSP nonce via IDL `.nonce` (Chromium clears the HTML attribute)
 * with attribute fallback so Shadow-DOM `<style>` tags pass strict `style-src`.
 */
export function findDocumentStyleNonce(): string {
  if (
    typeof document === "undefined" ||
    typeof document.querySelectorAll !== "function"
  ) {
    return "";
  }

  try {
    const candidates = document.querySelectorAll("style[nonce], script[nonce]");
    for (let i = 0; i < candidates.length; i += 1) {
      const el = candidates[i] as HTMLElement & { nonce?: string };
      const idlNonce = typeof el.nonce === "string" ? el.nonce.trim() : "";
      if (idlNonce) return idlNonce;
      const attrNonce =
        typeof el.getAttribute === "function"
          ? (el.getAttribute("nonce") || "").trim()
          : "";
      if (attrNonce) return attrNonce;
    }
  } catch {
    // Ignore DOM access restrictions in synthetic or hardened environments.
  }

  return "";
}

function readCurrentHref(): string {
  if (typeof location !== "undefined" && typeof location.href === "string") {
    return location.href;
  }
  if (
    typeof window !== "undefined" &&
    window.location &&
    typeof window.location.href === "string"
  ) {
    return window.location.href;
  }
  return "";
}

/**
 * Observes SPA route transitions (`navigation.currententrychange`, `pushState`,
 * `replaceState`, `popstate`, `hashchange`) with a per-route `AbortSignal`.
 */
export function observeSpaNavigations(
  onNavigate: (url: string, signal: AbortSignal) => void,
): () => void {
  let lastUrl = readCurrentHref();
  let routeController = new AbortController();
  let disposed = false;

  const checkUrl = () => {
    if (disposed) return;
    const nextUrl = readCurrentHref();
    if (!nextUrl || nextUrl === lastUrl) return;
    lastUrl = nextUrl;

    routeController.abort();
    routeController = new AbortController();
    onNavigate(nextUrl, routeController.signal);
  };

  const scheduleMicroCheck = () => {
    if (typeof queueMicrotask === "function") {
      queueMicrotask(checkUrl);
    } else {
      void Promise.resolve().then(checkUrl);
    }
  };

  const win =
    typeof window !== "undefined"
      ? (window as Window & { navigation?: EventTarget })
      : undefined;
  const nav = win?.navigation;
  const hasNavApi = Boolean(nav && typeof nav.addEventListener === "function");
  if (hasNavApi) {
    nav!.addEventListener("currententrychange", checkUrl);
  }

  const hist = typeof history !== "undefined" ? history : win?.history;
  let origPush: History["pushState"] | null = null;
  let origReplace: History["replaceState"] | null = null;
  let wrappedPush: History["pushState"] | null = null;
  let wrappedReplace: History["replaceState"] | null = null;

  if (
    hist &&
    typeof hist.pushState === "function" &&
    typeof hist.replaceState === "function"
  ) {
    origPush = hist.pushState;
    origReplace = hist.replaceState;
    wrappedPush = function (
      this: History,
      ...args: Parameters<History["pushState"]>
    ) {
      const result = origPush!.apply(this, args);
      scheduleMicroCheck();
      return result;
    };
    wrappedReplace = function (
      this: History,
      ...args: Parameters<History["replaceState"]>
    ) {
      const result = origReplace!.apply(this, args);
      scheduleMicroCheck();
      return result;
    };
    try {
      hist.pushState = wrappedPush;
      hist.replaceState = wrappedReplace;
    } catch {
      origPush = null;
      origReplace = null;
      wrappedPush = null;
      wrappedReplace = null;
    }
  }

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("popstate", checkUrl);
    win.addEventListener("hashchange", checkUrl);
  }

  return () => {
    disposed = true;
    routeController.abort();
    if (hasNavApi && typeof nav?.removeEventListener === "function") {
      nav.removeEventListener("currententrychange", checkUrl);
    }
    if (hist) {
      try {
        if (origPush && hist.pushState === wrappedPush) {
          hist.pushState = origPush;
        }
        if (origReplace && hist.replaceState === wrappedReplace) {
          hist.replaceState = origReplace;
        }
      } catch {
        // Ignore read-only history properties during teardown.
      }
    }
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("popstate", checkUrl);
      win.removeEventListener("hashchange", checkUrl);
    }
  };
}

/**
 * Watches root detachment, host visibility tampering, and SPA route transitions
 * so the HUD recovers immediately if a framework clears or re-hydrates the DOM.
 */
export function startHudMountGuard(options: HudMountGuardOptions): () => void {
  const settleMs = options.settleMs ?? 60;
  const followUpMs = options.followUpMs ?? 300;

  let disposed = false;
  let isEnsuring = false;
  let scheduledHandle: number | ReturnType<typeof setTimeout> | null = null;
  let scheduledKind: "raf" | "timer" | null = null;

  let observedDocEl: Element | null = null;
  let observedBody: Element | null = null;
  let observedHost: HTMLElement | null = null;

  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const treeObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          if (!disposed && !isEnsuring) {
            scheduleEnsure();
          }
        })
      : null;

  const hostObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          if (!disposed && !isEnsuring) {
            scheduleEnsure();
          }
        })
      : null;

  const bindObservers = () => {
    if (disposed || typeof document === "undefined") return;

    const docEl =
      (document.documentElement as Element | null | undefined) ?? null;
    const body = (document.body as Element | null | undefined) ?? null;

    if (treeObserver && (docEl !== observedDocEl || body !== observedBody)) {
      treeObserver.disconnect();
      observedDocEl = docEl;
      observedBody = body;
      if (docEl) {
        treeObserver.observe(docEl, { childList: true, subtree: false });
      }
      if (body && body !== docEl) {
        treeObserver.observe(body, { childList: true, subtree: false });
      }
    }

    const host = options.getHost();
    if (hostObserver && host !== observedHost) {
      hostObserver.disconnect();
      observedHost = host;
      if (host) {
        hostObserver.observe(host, {
          attributes: true,
          attributeFilter: ["style", "hidden", "class"],
        });
      }
    }
  };

  const runEnsure = () => {
    if (disposed || isEnsuring) return;
    isEnsuring = true;
    try {
      options.ensureMounted();
      bindObservers();
      hostObserver?.takeRecords?.();
      treeObserver?.takeRecords?.();
    } finally {
      isEnsuring = false;
    }
  };

  function scheduleEnsure() {
    if (disposed || scheduledHandle !== null) return;
    const canUseRaf =
      typeof requestAnimationFrame === "function" &&
      (typeof document === "undefined" || document.hidden !== true);

    if (canUseRaf) {
      scheduledKind = "raf";
      scheduledHandle = requestAnimationFrame(() => {
        scheduledHandle = null;
        scheduledKind = null;
        runEnsure();
      });
    } else {
      scheduledKind = "timer";
      scheduledHandle = setTimeout(() => {
        scheduledHandle = null;
        scheduledKind = null;
        runEnsure();
      }, 16);
    }
  }

  const stopNav = observeSpaNavigations((url, signal) => {
    if (disposed) return;
    scheduleEnsure();

    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const scheduleSettlePass = (delayMs: number) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        if (disposed || signal.aborted) return;
        runEnsure();
        options.onRouteSettled?.(url);
      }, delayMs);
      activeTimers.add(id);
      timers.push(id);
    };

    scheduleSettlePass(settleMs);
    if (followUpMs > settleMs) {
      scheduleSettlePass(followUpMs);
    }

    signal.addEventListener(
      "abort",
      () => {
        for (const id of timers) {
          clearTimeout(id);
          activeTimers.delete(id);
        }
      },
      { once: true },
    );
  });

  const onPageShow = () => scheduleEnsure();
  const onVisibilityChange = () => {
    if (typeof document === "undefined" || !document.hidden) {
      scheduleEnsure();
    }
  };

  const win = typeof window !== "undefined" ? window : undefined;
  const doc = typeof document !== "undefined" ? document : undefined;

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("pageshow", onPageShow);
  }
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibilityChange);
  }

  runEnsure();

  return () => {
    disposed = true;
    stopNav();
    if (scheduledHandle !== null) {
      if (
        scheduledKind === "raf" &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(scheduledHandle as number);
      } else {
        clearTimeout(scheduledHandle as ReturnType<typeof setTimeout>);
      }
      scheduledHandle = null;
      scheduledKind = null;
    }
    for (const id of activeTimers) {
      clearTimeout(id);
    }
    activeTimers.clear();
    treeObserver?.disconnect();
    hostObserver?.disconnect();
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pageshow", onPageShow);
    }
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

export interface HudHostMountEnsurerOptions {
  host: HTMLElement;
  hostCssText: string;
  hostId?: string;
  onAfterEnsure?: () => void;
}

/**
 * Creates an idempotent `ensureMounted()` callback that evicts duplicate HUD
 * root containers, strips tampered `hidden`/`style` attributes, re-attaches the
 * host onto `resolveHudMountParent()`, and invokes an optional post-mount hook.
 */
export function createHudHostMountEnsurer(
  options: HudHostMountEnsurerOptions,
): () => boolean {
  const {
    host,
    hostCssText,
    hostId = "gemini-edge-hud-root",
    onAfterEnsure,
  } = options;
  let expectedHostCssText = host.style.cssText;
  let expectedHostStyleAttr =
    typeof host.getAttribute === "function" ? host.getAttribute("style") : null;

  return function ensureMounted(): boolean {
    const mountParent = resolveHudMountParent();
    if (!mountParent) return false;

    const existing =
      typeof document !== "undefined" &&
      typeof document.getElementById === "function"
        ? document.getElementById(hostId)
        : null;
    if (
      existing &&
      existing !== host &&
      typeof existing.remove === "function"
    ) {
      existing.remove();
    }

    if (
      typeof host.hasAttribute === "function"
        ? host.hasAttribute("hidden")
        : host.getAttribute?.("hidden") !== null
    ) {
      host.removeAttribute?.("hidden");
    }

    const currentStyleAttr =
      typeof host.getAttribute === "function"
        ? host.getAttribute("style")
        : null;
    const styleTampered =
      host.style.cssText !== expectedHostCssText ||
      currentStyleAttr !== expectedHostStyleAttr ||
      host.style.display === "none" ||
      host.style.visibility === "hidden" ||
      host.style.opacity === "0";

    if (styleTampered) {
      host.style.cssText = hostCssText;
      if (host.style.display === "none") host.style.display = "block";
      if (host.style.visibility === "hidden") host.style.visibility = "visible";
      if (host.style.opacity === "0") host.style.opacity = "1";
      const postStyleAttr =
        typeof host.getAttribute === "function"
          ? host.getAttribute("style")
          : null;
      if (
        postStyleAttr !== expectedHostStyleAttr &&
        typeof host.setAttribute === "function"
      ) {
        if (expectedHostStyleAttr === null) host.removeAttribute?.("style");
        else host.setAttribute("style", expectedHostStyleAttr);
      }
      expectedHostCssText = host.style.cssText;
      expectedHostStyleAttr =
        typeof host.getAttribute === "function"
          ? host.getAttribute("style")
          : null;
    }

    const connected =
      typeof host.isConnected === "boolean"
        ? host.isConnected
        : host.parentNode !== null;
    if (!connected || host.parentNode !== mountParent) {
      mountParent.appendChild(host);
    }

    onAfterEnsure?.();
    return true;
  };
}
