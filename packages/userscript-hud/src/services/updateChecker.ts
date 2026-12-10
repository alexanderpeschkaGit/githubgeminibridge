/**
 * Self-update detection for the userscript bundle.
 *
 * Tampermonkey checks `@updateURL` on its own schedule (~24h, not controllable from
 * the script), so a published release can stay invisible for a whole day even though
 * the raw URL already serves a higher `@version`. The HUD therefore reads the
 * published metadata block itself and can show an explicit, clickable update.
 */
import { getRunningScriptVersion } from "./runtimeInfo";
import { getStoredValue, setStoredValue } from "./storage";

export const SCRIPT_RAW_BASE_URL =
  "https://raw.githubusercontent.com/alexanderpeschkaGit/githubgeminibridge";
export const SCRIPT_SOURCE_URL = `${SCRIPT_RAW_BASE_URL}/main/gemini-bridge.user.js`;

export const LAST_EXECUTED_VERSION_KEY = "last_executed_version";
export const LAST_KNOWN_LATEST_VERSION_KEY = "script_update_latest_version";
export const LAST_KNOWN_LATEST_SHA_KEY = "script_update_latest_sha";
const LAST_CHECK_KEY = "script_update_last_check";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;
const FULL_SHA_RX = /^[0-9a-f]{40}$/i;

/** Reads the last executed userscript version from persistent storage. */
export function getLastExecutedVersion(): string {
  return getStoredValue(LAST_EXECUTED_VERSION_KEY, "");
}

/** Persists the currently running userscript version. */
export function setLastExecutedVersion(version: string): void {
  setStoredValue(LAST_EXECUTED_VERSION_KEY, (version || "").trim());
}

/** Reads the most recently discovered published userscript version from storage. */
export function getCachedLatestVersion(): string {
  return getStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, "").trim();
}

/** Persists the most recently discovered published userscript version. */
export function setCachedLatestVersion(version: string): void {
  setStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, (version || "").trim());
}

/** Reads the cached immutable commit SHA for the latest published userscript, if known. */
export function getCachedLatestCommitSha(): string {
  const sha = getStoredValue(LAST_KNOWN_LATEST_SHA_KEY, "").trim();
  return FULL_SHA_RX.test(sha) ? sha : "";
}

/** Persists the immutable commit SHA for the latest published userscript. */
export function setCachedLatestCommitSha(commitSha: string): void {
  const trimmed = (commitSha || "").trim();
  setStoredValue(
    LAST_KNOWN_LATEST_SHA_KEY,
    FULL_SHA_RX.test(trimmed) ? trimmed : "",
  );
}

export interface ScriptUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  commitSha?: string;
}

/** Reads `@version` from the `==UserScript==` metadata block. */
export function parseUserscriptVersion(source: string): string {
  const block = (source || "").match(
    /\/\/\s*==UserScript==\r?\n([\s\S]*?)\/\/\s*==\/UserScript==/,
  );
  if (!block) return "";
  const version = block[1].match(/^\/\/\s*@version\s+(\S+)\s*$/m);
  return version ? version[1].trim() : "";
}

/** Numeric segment comparison; > 0 means `a` is newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const toParts = (value: string) =>
    (value || "")
      .trim()
      .split(/[.+-]/)
      .map((part) => {
        const parsed = parseInt(part, 10);
        return Number.isFinite(parsed) ? parsed : 0;
      });

  const left = toParts(a);
  const right = toParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Install/update page URL. Uses the immutable commit-SHA raw URL when known so
 * Fastly's 5-minute `main` branch CDN cache cannot serve an older release;
 * falls back to the `main` URL with a version query otherwise.
 */
export function buildUpdateUrl(version: string, commitSha?: string): string {
  const ref = (commitSha || "").trim();
  const base = FULL_SHA_RX.test(ref)
    ? `${SCRIPT_RAW_BASE_URL}/${ref}/gemini-bridge.user.js`
    : SCRIPT_SOURCE_URL;
  const suffix = version ? `?v=${encodeURIComponent(version)}` : "";
  return `${base}${suffix}`;
}

export function isUpdateCheckDue(nowMs: number = Date.now()): boolean {
  const last = parseInt(getStoredValue(LAST_CHECK_KEY, "0"), 10);
  if (!Number.isFinite(last) || last <= 0) return true;
  return nowMs - last >= CHECK_INTERVAL_MS;
}

function readText(url: string): Promise<string> {
  if (typeof GM_xmlhttpRequest === "function") {
    return new Promise<string>((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url,
        timeout: CHECK_TIMEOUT_MS,
        headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            resolve(res.responseText);
          } else {
            reject(
              new Error(
                `HTTP ${res.status} while fetching the published userscript`,
              ),
            );
          }
        },
        onerror: () =>
          reject(
            new Error("Network error while checking the published userscript"),
          ),
        ontimeout: () => reject(new Error("Update check timed out")),
      });
    });
  }

  if (typeof GM !== "undefined" && typeof GM.xmlHttpRequest === "function") {
    return GM.xmlHttpRequest({
      method: "GET",
      url,
      timeout: CHECK_TIMEOUT_MS,
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    }).then((res) => {
      if (res.status >= 200 && res.status < 300) return res.responseText;
      throw new Error(
        `HTTP ${res.status} while fetching the published userscript`,
      );
    });
  }

  if (typeof fetch === "function") {
    return fetch(url, { cache: "no-store" }).then((res) => {
      if (!res.ok)
        throw new Error(
          `HTTP ${res.status} while fetching the published userscript`,
        );
      return res.text();
    });
  }

  return Promise.reject(
    new Error("No supported HTTP client found for the update check"),
  );
}

export async function fetchLatestScriptVersion(): Promise<string> {
  // raw.githubusercontent.com caches for ~5 minutes; the timestamp busts that.
  const source = await readText(`${SCRIPT_SOURCE_URL}?t=${Date.now()}`);
  const version = parseUserscriptVersion(source);
  if (!version)
    throw new Error(
      "Published userscript has no valid @version metadata block",
    );
  return version;
}

/**
 * Detects legacy v2.x running versions (used during pre-beta development)
 * that need migration to canonical v0.x / v1.x releases.
 */
export function isLegacyV2Running(running: string, latest: string): boolean {
  return /^2\./.test(running.trim()) && /^[01]\./.test(latest.trim());
}

/**
 * An unknown running version (`''`, e.g. no `GM_info`) must never report an
 * update — comparing against an empty string would always look "newer".
 */
export function evaluateUpdateState(
  currentVersion: string,
  latestVersion: string,
): ScriptUpdateInfo {
  const running = (currentVersion || "").trim();
  const latest = (latestVersion || "").trim();
  const hasUpdate =
    Boolean(running) &&
    (isLegacyV2Running(running, latest) ||
      compareVersions(latest, running) > 0);
  return {
    currentVersion: running,
    latestVersion: latest,
    hasUpdate,
  };
}

/** Evaluates whether a cached published version is already ahead of the running script. */
export function getCachedUpdateInfo(
  currentVersion: string = getRunningScriptVersion(),
): ScriptUpdateInfo | null {
  const cachedLatest = getCachedLatestVersion();
  if (!cachedLatest) return null;
  return evaluateUpdateState(currentVersion, cachedLatest);
}

/**
 * Returns `null` only when the check is throttled. Startup checks (`startup: true`)
 * bypass the 6h interval so waiting updates light up immediately on every page load,
 * while callers keep `force: false` so offline startup errors remain silent.
 * An unknown running version is reported via `currentVersion: ''` so the caller can
 * surface it instead of leaving a manual click without feedback.
 */
export async function checkForScriptUpdate(
  options: { force?: boolean; startup?: boolean } = {},
): Promise<ScriptUpdateInfo | null> {
  if (!options.force && !options.startup && !isUpdateCheckDue()) return null;

  const latestVersion = await fetchLatestScriptVersion();
  // Only a successful read may reset the throttle and refresh the cached version,
  // otherwise offline users would lose visibility or stay silent for hours.
  setStoredValue(LAST_CHECK_KEY, String(Date.now()));
  setCachedLatestVersion(latestVersion);

  return evaluateUpdateState(getRunningScriptVersion(), latestVersion);
}
