/**
 * Self-update detection for the userscript bundle.
 *
 * Tampermonkey checks `@updateURL` on its own schedule (~24h, not controllable from
 * the script), so a published release can stay invisible for a whole day even though
 * GitHub Releases already serves a higher `@version`. The HUD therefore reads the
 * published metadata block itself using conditional ETag (`If-None-Match` / `304`)
 * requests and respects a 6-hour startup cooldown while hydrating cached updates
 * immediately.
 */
import { getRunningScriptVersion } from './runtimeInfo';
import { getStoredValue, setStoredValue } from './storage';

export const SCRIPT_RELEASE_BASE_URL = 'https://github.com/alexanderpeschkaGit/githubgeminibridge/releases';
export const SCRIPT_SOURCE_URL = `${SCRIPT_RELEASE_BASE_URL}/latest/download/gemini-bridge.user.js`;

export const LAST_EXECUTED_VERSION_KEY = 'last_executed_version';
export const LAST_KNOWN_LATEST_VERSION_KEY = 'script_update_latest_version';
export const LAST_KNOWN_LATEST_SHA_KEY = 'script_update_latest_sha';
export const LAST_CHECK_ETAG_KEY = 'script_update_etag';
const LAST_CHECK_KEY = 'script_update_last_check';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;
const FULL_SHA_RX = /^[0-9a-f]{40}$/i;
const SEMVER_VERSION_RX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Reads the last executed userscript version from persistent storage. */
export function getLastExecutedVersion(): string {
  return getStoredValue(LAST_EXECUTED_VERSION_KEY, '');
}

/** Persists the currently running userscript version. */
export function setLastExecutedVersion(version: string): void {
  setStoredValue(LAST_EXECUTED_VERSION_KEY, (version || '').trim());
}

/** Reads the most recently discovered published userscript version from storage. */
export function getCachedLatestVersion(): string {
  return getStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, '').trim();
}

/** Persists the most recently discovered published userscript version. */
export function setCachedLatestVersion(version: string): void {
  setStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, (version || '').trim());
}

/** Reads the cached immutable commit SHA for the latest published userscript, if known. */
export function getCachedLatestCommitSha(): string {
  const sha = getStoredValue(LAST_KNOWN_LATEST_SHA_KEY, '').trim();
  return FULL_SHA_RX.test(sha) ? sha : '';
}

/** Persists the immutable commit SHA for the latest published userscript. */
export function setCachedLatestCommitSha(commitSha: string): void {
  const trimmed = (commitSha || '').trim();
  setStoredValue(LAST_KNOWN_LATEST_SHA_KEY, FULL_SHA_RX.test(trimmed) ? trimmed : '');
}

/** Reads the cached ETag for conditional release-asset update checks. */
export function getCachedUpdateEtag(): string {
  return getStoredValue(LAST_CHECK_ETAG_KEY, '').trim();
}

/** Persists the ETag returned by the release-asset endpoint. */
export function setCachedUpdateEtag(etag: string): void {
  setStoredValue(LAST_CHECK_ETAG_KEY, (etag || '').trim());
}

export interface WorkerSkewStatus {
  liveWorkerVersion?: string;
  workerReachable?: boolean;
  workerCheckError?: string;
}

export interface ScriptUpdateInfo extends WorkerSkewStatus {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  commitSha?: string;
}

/** Reads `@version` from the `==UserScript==` metadata block. */
export function parseUserscriptVersion(source: string): string {
  const block = (source || '').match(/\/\/\s*==UserScript==\r?\n([\s\S]*?)\/\/\s*==\/UserScript==/);
  if (!block) return '';
  const version = block[1].match(/^\/\/\s*@version\s+(\S+)\s*$/m);
  return version ? version[1].trim() : '';
}

/** Numeric segment comparison; > 0 means `a` is newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const toParts = (value: string) =>
    (value || '')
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
 * Install/update page URL. Targets the immutable versioned GitHub Release asset
 * URL when a valid semver version is provided (zero branch cache), falling back
 * to the `releases/latest/download/gemini-bridge.user.js` asset URL otherwise.
 */
export function buildUpdateUrl(version: string, _commitSha?: string): string {
  const cleanVer = (version || '').trim().replace(/^v/i, '');
  if (cleanVer && SEMVER_VERSION_RX.test(cleanVer)) {
    return `${SCRIPT_RELEASE_BASE_URL}/download/v${encodeURIComponent(cleanVer)}/gemini-bridge.user.js`;
  }
  return SCRIPT_SOURCE_URL;
}

export function isUpdateCheckDue(nowMs: number = Date.now()): boolean {
  const last = parseInt(getStoredValue(LAST_CHECK_KEY, '0'), 10);
  if (!Number.isFinite(last) || last <= 0) return true;
  return nowMs - last >= CHECK_INTERVAL_MS;
}

interface ConditionalTextResponse {
  status: number;
  notModified: boolean;
  text: string;
  etag: string;
}

function parseResponseHeader(rawHeaders: string | undefined, headerName: string): string {
  if (!rawHeaders) return '';
  const target = headerName.toLowerCase();
  const lines = rawHeaders.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    if (line.slice(0, idx).trim().toLowerCase() === target) {
      return line.slice(idx + 1).trim();
    }
  }
  return '';
}

function readConditionalText(url: string, etag?: string): Promise<ConditionalTextResponse> {
  const cleanEtag = (etag || '').trim();
  const headers: Record<string, string> = {};
  if (cleanEtag) {
    headers['If-None-Match'] = cleanEtag;
  }
  const hasHeaders = Object.keys(headers).length > 0;

  if (typeof GM_xmlhttpRequest === 'function') {
    return new Promise<ConditionalTextResponse>((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: CHECK_TIMEOUT_MS,
        ...(hasHeaders ? { headers } : {}),
        onload: (res) => {
          const responseEtag = parseResponseHeader(res.responseHeaders, 'etag');
          if (res.status === 304) {
            resolve({ status: 304, notModified: true, text: '', etag: responseEtag || cleanEtag });
            return;
          }
          if (res.status >= 200 && res.status < 300) {
            resolve({ status: res.status, notModified: false, text: res.responseText, etag: responseEtag });
          } else {
            reject(new Error(`HTTP ${res.status} while fetching the published userscript`));
          }
        },
        onerror: () => reject(new Error('Network error while checking the published userscript')),
        ontimeout: () => reject(new Error('Update check timed out')),
      });
    });
  }

  if (typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function') {
    return GM.xmlHttpRequest({
      method: 'GET',
      url,
      timeout: CHECK_TIMEOUT_MS,
      ...(hasHeaders ? { headers } : {}),
    }).then((res) => {
      const responseEtag = parseResponseHeader(res.responseHeaders, 'etag');
      if (res.status === 304) {
        return { status: 304, notModified: true, text: '', etag: responseEtag || cleanEtag };
      }
      if (res.status >= 200 && res.status < 300) {
        return { status: res.status, notModified: false, text: res.responseText, etag: responseEtag };
      }
      throw new Error(`HTTP ${res.status} while fetching the published userscript`);
    });
  }

  if (typeof fetch === 'function') {
    return fetch(url, hasHeaders ? { headers } : undefined).then(async (res) => {
      const responseEtag = (res.headers?.get('etag') || '').trim();
      if (res.status === 304) {
        return { status: 304, notModified: true, text: '', etag: responseEtag || cleanEtag };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} while fetching the published userscript`);
      const text = await res.text();
      return { status: res.status, notModified: false, text, etag: responseEtag };
    });
  }

  return Promise.reject(new Error('No supported HTTP client found for the update check'));
}

export async function fetchLatestScriptVersion(): Promise<string> {
  const cachedEtag = getCachedUpdateEtag();
  const cachedVersion = getCachedLatestVersion();
  const res = await readConditionalText(SCRIPT_SOURCE_URL, cachedEtag && cachedVersion ? cachedEtag : undefined);

  if (res.notModified) {
    if (res.etag) {
      setCachedUpdateEtag(res.etag);
    }
    if (!cachedVersion) {
      throw new Error('Published userscript returned 304 Not Modified without a cached version');
    }
    return cachedVersion;
  }

  const version = parseUserscriptVersion(res.text);
  if (!version) throw new Error('Published userscript has no valid @version metadata block');

  // Keep cached version and ETag paired so subsequent conditional 304 checks return the same version.
  setCachedLatestVersion(version);
  if (res.etag) {
    setCachedUpdateEtag(res.etag);
  } else if (cachedEtag) {
    setCachedUpdateEtag('');
  }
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
export function evaluateUpdateState(currentVersion: string, latestVersion: string): ScriptUpdateInfo {
  const running = (currentVersion || '').trim();
  const latest = (latestVersion || '').trim();
  const hasUpdate = Boolean(running) && (isLegacyV2Running(running, latest) || compareVersions(latest, running) > 0);
  return {
    currentVersion: running,
    latestVersion: latest,
    hasUpdate,
  };
}

/**
 * Warns in the update banner when the published userscript is ahead of the live
 * Edge Worker (or the Worker /health endpoint is unreachable), so the user knows
 * installing right away may temporarily mismatch until the Worker finishes deploying.
 */
export function evaluateWorkerSkewWarning(
  latestVersion: string,
  workerStatus?: WorkerSkewStatus | null,
): string {
  const latest = (latestVersion || '').trim();
  if (!latest || !workerStatus) return '';
  if (workerStatus.workerReachable === false) {
    return 'Live Worker is unreachable — update may wait for Edge Worker deploy.';
  }
  const liveVer = (workerStatus.liveWorkerVersion || '').trim();
  if (liveVer && compareVersions(latest, liveVer) > 0) {
    return `Live Worker is still v${liveVer} (< v${latest}) — wait or retry once Worker deploys online.`;
  }
  return '';
}

/** Evaluates whether a cached published version is already ahead of the running script. */
export function getCachedUpdateInfo(currentVersion: string = getRunningScriptVersion()): ScriptUpdateInfo | null {
  const cachedLatest = getCachedLatestVersion();
  if (!cachedLatest) return null;
  return evaluateUpdateState(currentVersion, cachedLatest);
}

/**
 * Returns `null` when throttled by the 6-hour cooldown (including startup checks),
 * unless `force: true` is passed by an explicit manual click. Cached updates still
 * hydrate synchronously on startup via `getCachedLatestVersion()`.
 * An unknown running version is reported via `currentVersion: ''` so the caller can
 * surface it instead of leaving a manual click without feedback.
 */
export async function checkForScriptUpdate(
  options: { force?: boolean; startup?: boolean } = {},
): Promise<ScriptUpdateInfo | null> {
  if (!options.force && !isUpdateCheckDue()) return null;

  const latestVersion = await fetchLatestScriptVersion();
  // Only a successful read (2xx or conditional 304) resets the throttle and refreshes the cached version,
  // otherwise offline users would lose visibility or stay silent for hours.
  setStoredValue(LAST_CHECK_KEY, String(Date.now()));
  setCachedLatestVersion(latestVersion);

  return evaluateUpdateState(getRunningScriptVersion(), latestVersion);
}
