import { PLATFORM_MIX_LIMITS, clampPlatformTotalChars, type HudConfig } from '../types';
import {
  DEFAULT_LAST_COMMITS_COUNT,
  MIN_LAST_COMMITS_COUNT,
  MAX_LAST_COMMITS_COUNT,
  clampLastCommitsCount,
} from '../../../../shared/mixLimits';
import {
  detectClientPlatform,
  getActivePlatformLimits,
  getMaxChunkCharsStorageKey,
  getMaxTotalCharsStorageKey,
} from './platform';
import { normalizeIncludeFileList } from '../../../../shared/repoPaths';

const PAT_REGEX = /(?:ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{20,}|ghs_[a-zA-Z0-9]{20,})/;

/**
 * Hard Guardrail (P1 Komponente 5):
 * Never allow storing a GitHub Personal Access Token in browser storage!
 */
export function sanitizeNoGithubPat(value: string, fieldName = 'value'): string {
  if (!value) return '';
  if (PAT_REGEX.test(value)) {
    throw new Error(
      `[Security Guardrail] Storing a GitHub Personal Access Token in browser storage (${fieldName}) is strictly forbidden!`,
    );
  }
  return value.trim();
}

const GM_ONLY_SECRET_KEYS = new Set(['worker_secret', 'account1_worker_secret']);

function scrubLocalSecret(key: string): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.removeItem === 'function') {
      localStorage.removeItem('gemini_bridge_' + key);
    }
  } catch {
    // Best-effort cleanup of legacy leaked localStorage secret entries.
  }
}

export function getStoredValue(key: string, defaultValue = ''): string {
  const isGmOnlySecret = GM_ONLY_SECRET_KEYS.has(key);
  if (isGmOnlySecret) {
    scrubLocalSecret(key);
  }

  try {
    if (typeof GM_getValue === 'function') {
      const val = GM_getValue<string>(key);
      if (val !== undefined && val !== null && val !== '') {
        return sanitizeNoGithubPat(String(val), key);
      }
    }
  } catch (err) {
    console.warn(`[Gemini Bridge Storage] GM_getValue error for ${key}:`, err);
  }

  if (isGmOnlySecret) {
    return defaultValue;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const local = localStorage.getItem('gemini_bridge_' + key);
      if (local !== null && local !== undefined && local !== '') {
        return sanitizeNoGithubPat(local, key);
      }
    }
  } catch (err) {
    console.warn(`[Gemini Bridge Storage] localStorage.getItem error for ${key}:`, err);
  }

  return defaultValue;
}

export function sanitizeRepo(repoStr: string): string {
  let cleaned = (repoStr || '').trim();
  cleaned = cleaned.replace(/^https?:\/\/github\.com\//i, '');
  cleaned = cleaned.replace(/^git@github\.com:/i, '');
  cleaned = cleaned.replace(/https?:?$/i, '');
  cleaned = cleaned.replace(/\.git$/i, '');
  cleaned = cleaned.replace(/\/+$/, '');
  return cleaned.trim();
}

/**
 * Formats a repository name into owner/repo format if owner is known.
 */
export function formatFullRepoName(repo: string, owner?: string): string {
  const cleanRepo = sanitizeRepo(repo || '');
  const cleanOwner = (owner || '').trim();
  if (!cleanRepo) return '';
  if (cleanRepo.includes('/')) return cleanRepo;
  return cleanOwner ? `${cleanOwner}/${cleanRepo}` : cleanRepo;
}

export function setStoredValue(key: string, value: string): void {
  const safeVal = sanitizeNoGithubPat(value, key);
  try {
    if (typeof GM_setValue === 'function') {
      GM_setValue(key, safeVal);
    }
  } catch (err) {
    console.warn(`[Gemini Bridge Storage] GM_setValue error for ${key}:`, err);
  }

  if (GM_ONLY_SECRET_KEYS.has(key)) {
    scrubLocalSecret(key);
    return;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('gemini_bridge_' + key, safeVal);
    }
  } catch (err) {
    console.warn(`[Gemini Bridge Storage] localStorage.setItem error for ${key}:`, err);
  }
}

export { DEFAULT_LAST_COMMITS_COUNT, MIN_LAST_COMMITS_COUNT, MAX_LAST_COMMITS_COUNT, clampLastCommitsCount };

export const DEFAULT_HUD_CONFIG: HudConfig = {
  workerUrl: 'https://gemini-git-bridge.sikanda.workers.dev',
  // No bundled credential: the WORKER_SECRET is entered once in the HUD panel and kept
  // in GM storage. Shipping it in the userscript would publish it with every release.
  workerSecret: '',
  owner: 'alexanderpeschkaGit',
  repo: 'alexanderpeschkaGit/Portfolio_VJ_Brave_V2_0',
  branch: 'main',
  targetBranch: '',
  includePaths: [],
  onlyIncludePaths: true,
  includeFiles: [],
  onlyIncludeFiles: false,
  includeFilesRelated: false,
  persistToGitHub: false,
  // Baseline fallback only; loadHudConfig/saveHudConfig resolve platform-scoped maxChunkChars at runtime.
  maxChunkChars: PLATFORM_MIX_LIMITS.gemini.defaultChars,
  includeRecentCommits: false,
  onlyLastCommits: false,
  lastCommitsCount: DEFAULT_LAST_COMMITS_COUNT,
  includeDiffs: true,
  includeRelatedFiles: false,
  disableRepomixIgnore: false,
  disableRepomixIgnoreCf: false,
  ciRunCheck: true,
  ciRunTest: true,
  ciPrettierMode: 'off',
  ciRunBuild: false,
  ciRunAudit: false,
  ciPrettierPlugins: false,
  ciAutoTriggerOnCommit: false,
  ciChecksExpanded: false,
  deployMonitorExpanded: false,
  undoMode: 'ref_move',
};

const RECENT_COMMITS_MIGRATION_KEY = 'recent_commits_opt_in_migration_v1';

/**
 * One-time migration from the former default-on behavior.
 * A legacy stored "true" is reset to false exactly once; afterwards an explicit
 * user opt-in is preserved because the migration marker is already set.
 */
function migrateRecentCommitsOptIn(): void {
  if (getStoredValue(RECENT_COMMITS_MIGRATION_KEY, '') === 'true') {
    return;
  }

  if (getStoredValue('include_recent_commits', '') === 'true') {
    setStoredValue('include_recent_commits', 'false');
    if (getStoredValue('include_recent_commits', '') === 'true') {
      console.warn(
        '[Gemini Bridge Storage] Could not migrate legacy include_recent_commits=true to false; retrying on next load.',
      );
      return;
    }
  }

  setStoredValue(RECENT_COMMITS_MIGRATION_KEY, 'true');
  if (getStoredValue(RECENT_COMMITS_MIGRATION_KEY, '') !== 'true') {
    console.warn(
      '[Gemini Bridge Storage] Could not persist the recent-commits migration marker; migration will retry on next load.',
    );
  }
}

export function loadHudConfig(): HudConfig {
  migrateRecentCommitsOptIn();

  const readFlat = (key: string, fallback: string): string => {
    const flat = getStoredValue(key, '');
    if (flat) return flat;
    const legacy = getStoredValue(`account1_${key}`, '');
    if (legacy) return legacy;
    return fallback;
  };

  const workerUrl = readFlat('worker_url', DEFAULT_HUD_CONFIG.workerUrl);
  const workerSecret = readFlat('worker_secret', DEFAULT_HUD_CONFIG.workerSecret);
  const owner = readFlat('owner', DEFAULT_HUD_CONFIG.owner);
  const repo = sanitizeRepo(readFlat('owner_repo', DEFAULT_HUD_CONFIG.repo));
  const branch = readFlat('branch', DEFAULT_HUD_CONFIG.branch);
  const targetBranch = readFlat('target_branch', DEFAULT_HUD_CONFIG.targetBranch ?? '');
  const persistStr = getStoredValue('persist_to_github', 'false');
  const includePathsStr = getStoredValue('include_paths', '');
  const onlyIncludePathsStr = getStoredValue('only_include_paths', 'true');
  const includeFilesStr = getStoredValue('include_files', '');
  const onlyIncludeFilesStr = getStoredValue('only_include_files', 'false');
  const includeFilesRelatedStr = getStoredValue('include_files_related', 'false');
  const includeRecentCommitsStr = getStoredValue('include_recent_commits', 'false');
  const onlyLastCommitsStr = getStoredValue('only_last_commits', 'false');
  const lastCommitsCountStr = getStoredValue('last_commits_count', String(DEFAULT_LAST_COMMITS_COUNT));
  const includeDiffsStr = getStoredValue('include_diffs', 'true');
  const includeRelatedFilesStr = getStoredValue('include_related_files', 'false');
  const disableRepomixIgnoreStr = getStoredValue('disable_repomixignore', 'false');
  const disableRepomixIgnoreCfStr = getStoredValue('disable_repomixignore_cf', 'false');
  const ciRunCheckStr = getStoredValue('ci_run_check', 'true');
  const ciRunTestStr = getStoredValue('ci_run_test', 'true');
  const ciPrettierModeStr = getStoredValue('ci_prettier_mode', 'off');
  const ciRunBuildStr = getStoredValue('ci_run_build', 'false');
  const ciRunAuditStr = getStoredValue('ci_run_audit', 'false');
  const ciPrettierPluginsStr = getStoredValue('ci_prettier_plugins', 'false');
  const ciAutoTriggerStr = getStoredValue('ci_auto_trigger_on_commit', 'false');
  const ciChecksExpandedStr = getStoredValue('ci_checks_expanded', 'false');
  const deployMonitorExpandedStr = getStoredValue('deploy_monitor_expanded', 'false');
  const undoModeStr = getStoredValue('undo_mode', 'ref_move');

  let includePaths: string[] = [];
  if (includePathsStr) {
    try {
      includePaths = JSON.parse(includePathsStr);
      if (!Array.isArray(includePaths)) includePaths = [];
    } catch {
      includePaths = includePathsStr
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  let includeFiles: string[] = [];
  if (includeFilesStr) {
    try {
      const parsed = JSON.parse(includeFilesStr);
      includeFiles = normalizeIncludeFileList(Array.isArray(parsed) ? parsed : []);
    } catch {
      includeFiles = normalizeIncludeFileList(includeFilesStr);
    }
  }

  const limits = getActivePlatformLimits();
  const maxChunkKey = getMaxChunkCharsStorageKey(limits.platform);
  const maxChunkCharsStr = getStoredValue(maxChunkKey, String(limits.defaultChars));
  const parsedChars = parseInt(maxChunkCharsStr, 10);
  const maxAllowedChars = Math.min(2000000, limits.hardLimit);
  const maxChunkChars =
    Number.isFinite(parsedChars) && parsedChars >= 10_000 && parsedChars <= maxAllowedChars
      ? parsedChars
      : limits.defaultChars;
  const maxTotalKey = getMaxTotalCharsStorageKey(limits.platform);
  const maxTotalChars =
    maxTotalKey !== null
      ? clampPlatformTotalChars(getStoredValue(maxTotalKey, String(limits.defaultTotalChars ?? '')), limits.platform)
      : undefined;
  const onlyLastCommits = onlyLastCommitsStr === 'true';
  const includeRecentCommits = includeRecentCommitsStr === 'true' && !onlyLastCommits;
  const lastCommitsCount = clampLastCommitsCount(lastCommitsCountStr);
  const includeDiffs = includeDiffsStr !== 'false';
  const includeRelatedFiles = includeRelatedFilesStr === 'true';
  const ciPrettierMode = ciPrettierModeStr === 'check' || ciPrettierModeStr === 'write' ? ciPrettierModeStr : 'off';
  const undoMode = undoModeStr === 'revert_commit' ? 'revert_commit' : 'ref_move';

  return {
    workerUrl: workerUrl.replace(/\/+$/, ''),
    workerSecret,
    owner,
    repo,
    branch,
    targetBranch,
    includePaths,
    onlyIncludePaths: onlyIncludePathsStr !== 'false',
    includeFiles,
    onlyIncludeFiles: onlyIncludeFilesStr === 'true',
    includeFilesRelated: includeFilesRelatedStr === 'true',
    persistToGitHub: persistStr === 'true',
    maxChunkChars,
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
    includeRecentCommits,
    onlyLastCommits,
    lastCommitsCount,
    includeDiffs,
    includeRelatedFiles,
    disableRepomixIgnore: disableRepomixIgnoreStr === 'true',
    disableRepomixIgnoreCf: disableRepomixIgnoreCfStr === 'true',
    ciRunCheck: ciRunCheckStr !== 'false',
    ciRunTest: ciRunTestStr !== 'false',
    ciPrettierMode,
    ciRunBuild: ciRunBuildStr === 'true',
    ciRunAudit: ciRunAuditStr === 'true',
    ciPrettierPlugins: ciPrettierPluginsStr === 'true',
    ciAutoTriggerOnCommit: ciAutoTriggerStr === 'true',
    ciChecksExpanded: ciChecksExpandedStr === 'true',
    deployMonitorExpanded: deployMonitorExpandedStr === 'true',
    undoMode,
  };
}

export function saveHudConfig(cfg: Partial<HudConfig>): HudConfig {
  const current = loadHudConfig();
  const updated: HudConfig = { ...current, ...cfg };

  if (cfg.workerUrl !== undefined) {
    setStoredValue('worker_url', sanitizeNoGithubPat(updated.workerUrl, 'workerUrl'));
  }
  if (cfg.workerSecret !== undefined) {
    setStoredValue('worker_secret', sanitizeNoGithubPat(updated.workerSecret, 'workerSecret'));
  }
  if (cfg.owner !== undefined) {
    setStoredValue('owner', sanitizeNoGithubPat(updated.owner, 'owner'));
  }
  if (cfg.repo !== undefined) {
    setStoredValue('owner_repo', sanitizeRepo(sanitizeNoGithubPat(updated.repo, 'repo')));
  }
  if (cfg.branch !== undefined) {
    setStoredValue('branch', sanitizeNoGithubPat(updated.branch, 'branch'));
  }
  if (cfg.targetBranch !== undefined) {
    setStoredValue('target_branch', sanitizeNoGithubPat(updated.targetBranch || '', 'targetBranch'));
  }
  if (cfg.persistToGitHub !== undefined) {
    setStoredValue('persist_to_github', updated.persistToGitHub ? 'true' : 'false');
  }
  if (cfg.includePaths !== undefined) {
    setStoredValue('include_paths', JSON.stringify(updated.includePaths));
  }
  if (cfg.onlyIncludePaths !== undefined) {
    setStoredValue('only_include_paths', updated.onlyIncludePaths ? 'true' : 'false');
  }
  if (cfg.includeFiles !== undefined) {
    const normalized = normalizeIncludeFileList(updated.includeFiles);
    setStoredValue('include_files', JSON.stringify(normalized));
    updated.includeFiles = normalized;
  }
  if (cfg.onlyIncludeFiles !== undefined) {
    setStoredValue('only_include_files', updated.onlyIncludeFiles ? 'true' : 'false');
  }
  if (cfg.includeFilesRelated !== undefined) {
    setStoredValue('include_files_related', updated.includeFilesRelated ? 'true' : 'false');
  }
  if (cfg.maxChunkChars !== undefined) {
    setStoredValue(getMaxChunkCharsStorageKey(detectClientPlatform()), String(updated.maxChunkChars));
  }
  if (cfg.maxTotalChars !== undefined) {
    const platform = detectClientPlatform();
    const maxTotalKey = getMaxTotalCharsStorageKey(platform);
    if (maxTotalKey !== null) {
      const safeTotal = clampPlatformTotalChars(cfg.maxTotalChars, platform);
      if (safeTotal !== undefined) {
        updated.maxTotalChars = safeTotal;
        setStoredValue(maxTotalKey, String(safeTotal));
      }
    } else {
      delete updated.maxTotalChars;
    }
  }
  if (cfg.includeRecentCommits !== undefined || cfg.onlyLastCommits !== undefined) {
    const onlyLastCommits = cfg.onlyLastCommits ?? current.onlyLastCommits;
    const includeRecentCommits = onlyLastCommits ? false : (cfg.includeRecentCommits ?? current.includeRecentCommits);
    updated.onlyLastCommits = onlyLastCommits;
    updated.includeRecentCommits = includeRecentCommits;
    setStoredValue('include_recent_commits', includeRecentCommits ? 'true' : 'false');
    setStoredValue('only_last_commits', onlyLastCommits ? 'true' : 'false');
  }
  if (cfg.lastCommitsCount !== undefined) {
    const lastCommitsCount = clampLastCommitsCount(cfg.lastCommitsCount);
    updated.lastCommitsCount = lastCommitsCount;
    setStoredValue('last_commits_count', String(lastCommitsCount));
  }
  if (cfg.includeDiffs !== undefined) {
    setStoredValue('include_diffs', updated.includeDiffs ? 'true' : 'false');
  }
  if (cfg.includeRelatedFiles !== undefined) {
    setStoredValue('include_related_files', updated.includeRelatedFiles ? 'true' : 'false');
  }
  if (cfg.disableRepomixIgnore !== undefined) {
    setStoredValue('disable_repomixignore', updated.disableRepomixIgnore ? 'true' : 'false');
  }
  if (cfg.disableRepomixIgnoreCf !== undefined) {
    setStoredValue('disable_repomixignore_cf', updated.disableRepomixIgnoreCf ? 'true' : 'false');
  }
  if (cfg.ciRunCheck !== undefined) {
    setStoredValue('ci_run_check', updated.ciRunCheck !== false ? 'true' : 'false');
  }
  if (cfg.ciRunTest !== undefined) {
    setStoredValue('ci_run_test', updated.ciRunTest !== false ? 'true' : 'false');
  }
  if (cfg.ciPrettierMode !== undefined) {
    const mode =
      updated.ciPrettierMode === 'check' || updated.ciPrettierMode === 'write' ? updated.ciPrettierMode : 'off';
    updated.ciPrettierMode = mode;
    setStoredValue('ci_prettier_mode', mode);
  }
  if (cfg.ciRunBuild !== undefined) {
    setStoredValue('ci_run_build', updated.ciRunBuild ? 'true' : 'false');
  }
  if (cfg.ciRunAudit !== undefined) {
    setStoredValue('ci_run_audit', updated.ciRunAudit ? 'true' : 'false');
  }
  if (cfg.ciPrettierPlugins !== undefined) {
    setStoredValue('ci_prettier_plugins', updated.ciPrettierPlugins ? 'true' : 'false');
  }
  if (cfg.ciAutoTriggerOnCommit !== undefined) {
    setStoredValue('ci_auto_trigger_on_commit', updated.ciAutoTriggerOnCommit ? 'true' : 'false');
  }
  if (cfg.ciChecksExpanded !== undefined) {
    setStoredValue('ci_checks_expanded', updated.ciChecksExpanded ? 'true' : 'false');
  }
  if (cfg.deployMonitorExpanded !== undefined) {
    setStoredValue('deploy_monitor_expanded', updated.deployMonitorExpanded ? 'true' : 'false');
  }
  if (cfg.undoMode !== undefined) {
    const undoMode = updated.undoMode === 'revert_commit' ? 'revert_commit' : 'ref_move';
    updated.undoMode = undoMode;
    setStoredValue('undo_mode', undoMode);
  }

  return updated;
}
