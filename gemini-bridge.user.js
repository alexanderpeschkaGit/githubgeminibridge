// ==UserScript==
// @name         Gemini Git Bridge & Shadow-DOM HUD
// @namespace    https://gemini-git-bridge.sikanda.workers.dev/
// @version      3.6.1
// @description  Commit code & search/replace patches directly from Google Gemini & AI Studio to GitHub via Cloudflare Worker (Shadow-DOM HUD)
// @author       Antigravity
// @match        https://gemini.google.com/*
// @match        https://aistudio.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @noframes
// @connect      gemini-git-bridge.sikanda.workers.dev
// @connect      *.workers.dev
// @connect      github.com
// @connect      objects.githubusercontent.com
// @connect      release-assets.githubusercontent.com
// @downloadURL  https://github.com/alexanderpeschkaGit/githubgeminibridge/releases/latest/download/gemini-bridge.user.js
// @updateURL    https://github.com/alexanderpeschkaGit/githubgeminibridge/releases/latest/download/gemini-bridge.user.js
// @run-at       document-idle
// ==/UserScript==

"use strict";
(() => {
  // ../../shared/platformLimits.ts
  var PLATFORM_MIX_LIMITS = {
    gemini: {
      platform: "gemini",
      label: "Gemini",
      defaultChars: 85e3,
      escalateChars: 95e3,
      hardLimit: 1e5,
      maxParts: 10,
      maxContinuationParts: 40,
      maxTreeChars: 14e3,
      maxDiffChars: 24e3,
      maxDiffFileChars: 6e3,
      maxDiffHeadroomChars: 48e3,
      charsPerToken: 4
    },
    aistudio: {
      platform: "aistudio",
      label: "AI Studio",
      defaultChars: 95e4,
      escalateChars: 98e4,
      hardLimit: 1e6,
      maxParts: 50,
      maxContinuationParts: 100,
      maxTreeChars: 4e4,
      maxDiffChars: 8e4,
      maxDiffFileChars: 2e4,
      maxDiffHeadroomChars: 32e4,
      maxDiffFileHeadroomChars: 4e4,
      charsPerToken: 3.2,
      defaultTotalChars: 24e5,
      minTotalChars: 2e5,
      maxTotalCharsLimit: 64e5,
      safeContextWarnChars: 28e5
    }
  };
  function getPlatformMixLimits(platform) {
    return platform === "aistudio" ? PLATFORM_MIX_LIMITS.aistudio : PLATFORM_MIX_LIMITS.gemini;
  }
  function estimateMixTokens(chars, platform) {
    const safeChars = Number.isFinite(chars) ? Math.max(0, chars) : 0;
    return Math.ceil(safeChars / getPlatformMixLimits(platform).charsPerToken);
  }
  function clampPlatformTotalChars(value, platform) {
    const limits = getPlatformMixLimits(platform);
    if (limits.defaultTotalChars === void 0) {
      return void 0;
    }
    const min = limits.minTotalChars ?? 2e5;
    const max = limits.maxTotalCharsLimit ?? limits.defaultTotalChars;
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim().length > 0 ? Number(value.trim()) : Number.NaN;
    if (!Number.isFinite(parsed)) {
      return limits.defaultTotalChars;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
  }

  // ../../shared/hybridTypes.ts
  var DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

  // ../../shared/mixLimits.ts
  var MIN_LAST_COMMITS_COUNT = 1;
  var DEFAULT_LAST_COMMITS_COUNT = 30;
  var MAX_LAST_COMMITS_COUNT = 50;
  function clampLastCommitsCount(value) {
    const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(parsed)) return DEFAULT_LAST_COMMITS_COUNT;
    return Math.min(MAX_LAST_COMMITS_COUNT, Math.max(MIN_LAST_COMMITS_COUNT, Math.trunc(parsed)));
  }

  // src/services/platform.ts
  function detectClientPlatform(hostname) {
    const host = (hostname ?? (typeof location !== "undefined" ? location.hostname : "")).trim().toLowerCase();
    return host === "aistudio.google.com" ? "aistudio" : "gemini";
  }
  function getActivePlatformLimits(hostname) {
    return getPlatformMixLimits(detectClientPlatform(hostname));
  }
  function getMaxChunkCharsStorageKey(platform) {
    const active = platform ?? detectClientPlatform();
    return active === "aistudio" ? "aistudio_max_chunk_chars" : "max_chunk_chars";
  }
  function getMaxTotalCharsStorageKey(platform) {
    const active = platform ?? detectClientPlatform();
    return active === "aistudio" ? "aistudio_max_total_chars" : null;
  }

  // ../../shared/repoPaths.ts
  function normalizeRepoPath(input) {
    return (input || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  }
  function findRepoPathIssue(input) {
    const raw = (input || "").trim();
    if (!raw) {
      return 'Patch has no file path. Add a "// filepath: <repo/relative/path>" hint above the code block.';
    }
    const normalized = normalizeRepoPath(raw);
    if (!normalized) {
      return `Patch path "${raw}" does not point to a file inside the repository.`;
    }
    if (/^[a-zA-Z]:\//.test(normalized)) {
      return `Patch path "${raw}" must be repo-relative (absolute drive paths are not allowed).`;
    }
    if (normalized.split("/").some((segment) => segment === ".." || segment === ".")) {
      return `Patch path "${raw}" must be repo-relative and must not contain "." or ".." segments.`;
    }
    return null;
  }
  function normalizeIncludeFileList(input) {
    let rawList = [];
    if (Array.isArray(input)) {
      rawList = input.map((item) => String(item ?? ""));
    } else if (typeof input === "string") {
      rawList = input.split(",");
    }
    const results = [];
    const seenLower = /* @__PURE__ */ new Set();
    for (const raw of rawList) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (findRepoPathIssue(trimmed) !== null) continue;
      const canonical = normalizeRepoPath(trimmed);
      if (!canonical) continue;
      const lower = canonical.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        results.push(canonical);
      }
    }
    return results;
  }

  // src/services/storage.ts
  var PAT_REGEX = /(?:ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{20,}|ghs_[a-zA-Z0-9]{20,})/;
  function sanitizeNoGithubPat(value, fieldName = "value") {
    if (!value) return "";
    if (PAT_REGEX.test(value)) {
      throw new Error(
        `[Security Guardrail] Storing a GitHub Personal Access Token in browser storage (${fieldName}) is strictly forbidden!`
      );
    }
    return value.trim();
  }
  var GM_ONLY_SECRET_KEYS = /* @__PURE__ */ new Set(["worker_secret", "account1_worker_secret"]);
  function scrubLocalSecret(key) {
    try {
      if (typeof localStorage !== "undefined" && typeof localStorage.removeItem === "function") {
        localStorage.removeItem("gemini_bridge_" + key);
      }
    } catch {
    }
  }
  function getStoredValue(key, defaultValue = "") {
    const isGmOnlySecret = GM_ONLY_SECRET_KEYS.has(key);
    if (isGmOnlySecret) {
      scrubLocalSecret(key);
    }
    try {
      if (typeof GM_getValue === "function") {
        const val = GM_getValue(key);
        if (val !== void 0 && val !== null && val !== "") {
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
      if (typeof localStorage !== "undefined") {
        const local = localStorage.getItem("gemini_bridge_" + key);
        if (local !== null && local !== void 0 && local !== "") {
          return sanitizeNoGithubPat(local, key);
        }
      }
    } catch (err) {
      console.warn(`[Gemini Bridge Storage] localStorage.getItem error for ${key}:`, err);
    }
    return defaultValue;
  }
  function sanitizeRepo(repoStr) {
    let cleaned = (repoStr || "").trim();
    cleaned = cleaned.replace(/^https?:\/\/github\.com\//i, "");
    cleaned = cleaned.replace(/^git@github\.com:/i, "");
    cleaned = cleaned.replace(/https?:?$/i, "");
    cleaned = cleaned.replace(/\.git$/i, "");
    cleaned = cleaned.replace(/\/+$/, "");
    return cleaned.trim();
  }
  function formatFullRepoName(repo, owner) {
    const cleanRepo = sanitizeRepo(repo || "");
    const cleanOwner = (owner || "").trim();
    if (!cleanRepo) return "";
    if (cleanRepo.includes("/")) return cleanRepo;
    return cleanOwner ? `${cleanOwner}/${cleanRepo}` : cleanRepo;
  }
  function setStoredValue(key, value) {
    const safeVal = sanitizeNoGithubPat(value, key);
    try {
      if (typeof GM_setValue === "function") {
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
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("gemini_bridge_" + key, safeVal);
      }
    } catch (err) {
      console.warn(`[Gemini Bridge Storage] localStorage.setItem error for ${key}:`, err);
    }
  }
  var DEFAULT_HUD_CONFIG = {
    workerUrl: "https://gemini-git-bridge.sikanda.workers.dev",
    // No bundled credential: the WORKER_SECRET is entered once in the HUD panel and kept
    // in GM storage. Shipping it in the userscript would publish it with every release.
    workerSecret: "",
    owner: "alexanderpeschkaGit",
    repo: "alexanderpeschkaGit/Portfolio_VJ_Brave_V2_0",
    branch: "main",
    targetBranch: "",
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
    ciPrettierMode: "off",
    ciRunBuild: false,
    ciRunAudit: false,
    ciPrettierPlugins: false,
    ciAutoTriggerOnCommit: false,
    ciChecksExpanded: false,
    deployMonitorExpanded: false,
    undoMode: "ref_move"
  };
  var RECENT_COMMITS_MIGRATION_KEY = "recent_commits_opt_in_migration_v1";
  function migrateRecentCommitsOptIn() {
    if (getStoredValue(RECENT_COMMITS_MIGRATION_KEY, "") === "true") {
      return;
    }
    if (getStoredValue("include_recent_commits", "") === "true") {
      setStoredValue("include_recent_commits", "false");
      if (getStoredValue("include_recent_commits", "") === "true") {
        console.warn(
          "[Gemini Bridge Storage] Could not migrate legacy include_recent_commits=true to false; retrying on next load."
        );
        return;
      }
    }
    setStoredValue(RECENT_COMMITS_MIGRATION_KEY, "true");
    if (getStoredValue(RECENT_COMMITS_MIGRATION_KEY, "") !== "true") {
      console.warn(
        "[Gemini Bridge Storage] Could not persist the recent-commits migration marker; migration will retry on next load."
      );
    }
  }
  function loadHudConfig() {
    migrateRecentCommitsOptIn();
    const readFlat = (key, fallback) => {
      const flat = getStoredValue(key, "");
      if (flat) return flat;
      const legacy = getStoredValue(`account1_${key}`, "");
      if (legacy) return legacy;
      return fallback;
    };
    const workerUrl = readFlat("worker_url", DEFAULT_HUD_CONFIG.workerUrl);
    const workerSecret = readFlat("worker_secret", DEFAULT_HUD_CONFIG.workerSecret);
    const owner = readFlat("owner", DEFAULT_HUD_CONFIG.owner);
    const repo = sanitizeRepo(readFlat("owner_repo", DEFAULT_HUD_CONFIG.repo));
    const branch = readFlat("branch", DEFAULT_HUD_CONFIG.branch);
    const targetBranch = readFlat("target_branch", DEFAULT_HUD_CONFIG.targetBranch ?? "");
    const persistStr = getStoredValue("persist_to_github", "false");
    const includePathsStr = getStoredValue("include_paths", "");
    const onlyIncludePathsStr = getStoredValue("only_include_paths", "true");
    const includeFilesStr = getStoredValue("include_files", "");
    const onlyIncludeFilesStr = getStoredValue("only_include_files", "false");
    const includeFilesRelatedStr = getStoredValue("include_files_related", "false");
    const includeRecentCommitsStr = getStoredValue("include_recent_commits", "false");
    const onlyLastCommitsStr = getStoredValue("only_last_commits", "false");
    const lastCommitsCountStr = getStoredValue("last_commits_count", String(DEFAULT_LAST_COMMITS_COUNT));
    const includeDiffsStr = getStoredValue("include_diffs", "true");
    const includeRelatedFilesStr = getStoredValue("include_related_files", "false");
    const disableRepomixIgnoreStr = getStoredValue("disable_repomixignore", "false");
    const disableRepomixIgnoreCfStr = getStoredValue("disable_repomixignore_cf", "false");
    const ciRunCheckStr = getStoredValue("ci_run_check", "true");
    const ciRunTestStr = getStoredValue("ci_run_test", "true");
    const ciPrettierModeStr = getStoredValue("ci_prettier_mode", "off");
    const ciRunBuildStr = getStoredValue("ci_run_build", "false");
    const ciRunAuditStr = getStoredValue("ci_run_audit", "false");
    const ciPrettierPluginsStr = getStoredValue("ci_prettier_plugins", "false");
    const ciAutoTriggerStr = getStoredValue("ci_auto_trigger_on_commit", "false");
    const ciChecksExpandedStr = getStoredValue("ci_checks_expanded", "false");
    const deployMonitorExpandedStr = getStoredValue("deploy_monitor_expanded", "false");
    const undoModeStr = getStoredValue("undo_mode", "ref_move");
    let includePaths = [];
    if (includePathsStr) {
      try {
        includePaths = JSON.parse(includePathsStr);
        if (!Array.isArray(includePaths)) includePaths = [];
      } catch {
        includePaths = includePathsStr.split(",").map((s) => s.trim()).filter(Boolean);
      }
    }
    let includeFiles = [];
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
    const maxAllowedChars = Math.min(2e6, limits.hardLimit);
    const maxChunkChars = Number.isFinite(parsedChars) && parsedChars >= 1e4 && parsedChars <= maxAllowedChars ? parsedChars : limits.defaultChars;
    const maxTotalKey = getMaxTotalCharsStorageKey(limits.platform);
    const maxTotalChars = maxTotalKey !== null ? clampPlatformTotalChars(getStoredValue(maxTotalKey, String(limits.defaultTotalChars ?? "")), limits.platform) : void 0;
    const onlyLastCommits = onlyLastCommitsStr === "true";
    const includeRecentCommits = includeRecentCommitsStr === "true" && !onlyLastCommits;
    const lastCommitsCount = clampLastCommitsCount(lastCommitsCountStr);
    const includeDiffs = includeDiffsStr !== "false";
    const includeRelatedFiles = includeRelatedFilesStr === "true";
    const ciPrettierMode = ciPrettierModeStr === "check" || ciPrettierModeStr === "write" ? ciPrettierModeStr : "off";
    const undoMode = undoModeStr === "revert_commit" ? "revert_commit" : "ref_move";
    return {
      workerUrl: workerUrl.replace(/\/+$/, ""),
      workerSecret,
      owner,
      repo,
      branch,
      targetBranch,
      includePaths,
      onlyIncludePaths: onlyIncludePathsStr !== "false",
      includeFiles,
      onlyIncludeFiles: onlyIncludeFilesStr === "true",
      includeFilesRelated: includeFilesRelatedStr === "true",
      persistToGitHub: persistStr === "true",
      maxChunkChars,
      ...maxTotalChars !== void 0 ? { maxTotalChars } : {},
      includeRecentCommits,
      onlyLastCommits,
      lastCommitsCount,
      includeDiffs,
      includeRelatedFiles,
      disableRepomixIgnore: disableRepomixIgnoreStr === "true",
      disableRepomixIgnoreCf: disableRepomixIgnoreCfStr === "true",
      ciRunCheck: ciRunCheckStr !== "false",
      ciRunTest: ciRunTestStr !== "false",
      ciPrettierMode,
      ciRunBuild: ciRunBuildStr === "true",
      ciRunAudit: ciRunAuditStr === "true",
      ciPrettierPlugins: ciPrettierPluginsStr === "true",
      ciAutoTriggerOnCommit: ciAutoTriggerStr === "true",
      ciChecksExpanded: ciChecksExpandedStr === "true",
      deployMonitorExpanded: deployMonitorExpandedStr === "true",
      undoMode
    };
  }
  function saveHudConfig(cfg) {
    const current = loadHudConfig();
    const updated = { ...current, ...cfg };
    if (cfg.workerUrl !== void 0) {
      setStoredValue("worker_url", sanitizeNoGithubPat(updated.workerUrl, "workerUrl"));
    }
    if (cfg.workerSecret !== void 0) {
      setStoredValue("worker_secret", sanitizeNoGithubPat(updated.workerSecret, "workerSecret"));
    }
    if (cfg.owner !== void 0) {
      setStoredValue("owner", sanitizeNoGithubPat(updated.owner, "owner"));
    }
    if (cfg.repo !== void 0) {
      setStoredValue("owner_repo", sanitizeRepo(sanitizeNoGithubPat(updated.repo, "repo")));
    }
    if (cfg.branch !== void 0) {
      setStoredValue("branch", sanitizeNoGithubPat(updated.branch, "branch"));
    }
    if (cfg.targetBranch !== void 0) {
      setStoredValue("target_branch", sanitizeNoGithubPat(updated.targetBranch || "", "targetBranch"));
    }
    if (cfg.persistToGitHub !== void 0) {
      setStoredValue("persist_to_github", updated.persistToGitHub ? "true" : "false");
    }
    if (cfg.includePaths !== void 0) {
      setStoredValue("include_paths", JSON.stringify(updated.includePaths));
    }
    if (cfg.onlyIncludePaths !== void 0) {
      setStoredValue("only_include_paths", updated.onlyIncludePaths ? "true" : "false");
    }
    if (cfg.includeFiles !== void 0) {
      const normalized = normalizeIncludeFileList(updated.includeFiles);
      setStoredValue("include_files", JSON.stringify(normalized));
      updated.includeFiles = normalized;
    }
    if (cfg.onlyIncludeFiles !== void 0) {
      setStoredValue("only_include_files", updated.onlyIncludeFiles ? "true" : "false");
    }
    if (cfg.includeFilesRelated !== void 0) {
      setStoredValue("include_files_related", updated.includeFilesRelated ? "true" : "false");
    }
    if (cfg.maxChunkChars !== void 0) {
      setStoredValue(getMaxChunkCharsStorageKey(detectClientPlatform()), String(updated.maxChunkChars));
    }
    if (cfg.maxTotalChars !== void 0) {
      const platform = detectClientPlatform();
      const maxTotalKey = getMaxTotalCharsStorageKey(platform);
      if (maxTotalKey !== null) {
        const safeTotal = clampPlatformTotalChars(cfg.maxTotalChars, platform);
        if (safeTotal !== void 0) {
          updated.maxTotalChars = safeTotal;
          setStoredValue(maxTotalKey, String(safeTotal));
        }
      } else {
        delete updated.maxTotalChars;
      }
    }
    if (cfg.includeRecentCommits !== void 0 || cfg.onlyLastCommits !== void 0) {
      const onlyLastCommits = cfg.onlyLastCommits ?? current.onlyLastCommits;
      const includeRecentCommits = onlyLastCommits ? false : cfg.includeRecentCommits ?? current.includeRecentCommits;
      updated.onlyLastCommits = onlyLastCommits;
      updated.includeRecentCommits = includeRecentCommits;
      setStoredValue("include_recent_commits", includeRecentCommits ? "true" : "false");
      setStoredValue("only_last_commits", onlyLastCommits ? "true" : "false");
    }
    if (cfg.lastCommitsCount !== void 0) {
      const lastCommitsCount = clampLastCommitsCount(cfg.lastCommitsCount);
      updated.lastCommitsCount = lastCommitsCount;
      setStoredValue("last_commits_count", String(lastCommitsCount));
    }
    if (cfg.includeDiffs !== void 0) {
      setStoredValue("include_diffs", updated.includeDiffs ? "true" : "false");
    }
    if (cfg.includeRelatedFiles !== void 0) {
      setStoredValue("include_related_files", updated.includeRelatedFiles ? "true" : "false");
    }
    if (cfg.disableRepomixIgnore !== void 0) {
      setStoredValue("disable_repomixignore", updated.disableRepomixIgnore ? "true" : "false");
    }
    if (cfg.disableRepomixIgnoreCf !== void 0) {
      setStoredValue("disable_repomixignore_cf", updated.disableRepomixIgnoreCf ? "true" : "false");
    }
    if (cfg.ciRunCheck !== void 0) {
      setStoredValue("ci_run_check", updated.ciRunCheck !== false ? "true" : "false");
    }
    if (cfg.ciRunTest !== void 0) {
      setStoredValue("ci_run_test", updated.ciRunTest !== false ? "true" : "false");
    }
    if (cfg.ciPrettierMode !== void 0) {
      const mode = updated.ciPrettierMode === "check" || updated.ciPrettierMode === "write" ? updated.ciPrettierMode : "off";
      updated.ciPrettierMode = mode;
      setStoredValue("ci_prettier_mode", mode);
    }
    if (cfg.ciRunBuild !== void 0) {
      setStoredValue("ci_run_build", updated.ciRunBuild ? "true" : "false");
    }
    if (cfg.ciRunAudit !== void 0) {
      setStoredValue("ci_run_audit", updated.ciRunAudit ? "true" : "false");
    }
    if (cfg.ciPrettierPlugins !== void 0) {
      setStoredValue("ci_prettier_plugins", updated.ciPrettierPlugins ? "true" : "false");
    }
    if (cfg.ciAutoTriggerOnCommit !== void 0) {
      setStoredValue("ci_auto_trigger_on_commit", updated.ciAutoTriggerOnCommit ? "true" : "false");
    }
    if (cfg.ciChecksExpanded !== void 0) {
      setStoredValue("ci_checks_expanded", updated.ciChecksExpanded ? "true" : "false");
    }
    if (cfg.deployMonitorExpanded !== void 0) {
      setStoredValue("deploy_monitor_expanded", updated.deployMonitorExpanded ? "true" : "false");
    }
    if (cfg.undoMode !== void 0) {
      const undoMode = updated.undoMode === "revert_commit" ? "revert_commit" : "ref_move";
      updated.undoMode = undoMode;
      setStoredValue("undo_mode", undoMode);
    }
    return updated;
  }

  // src/services/runtimeInfo.ts
  var INIT_FAILURE_ID = "gemini-edge-hud-init-error";
  function getRunningScriptVersion() {
    if (typeof GM_info === "undefined" || !GM_info || !GM_info.script) {
      return "";
    }
    return (GM_info.script.version || GM_info.script.versionString || "").trim();
  }
  function reportHudInitFailure(error) {
    console.error("[Gemini Edge HUD] Initialisation failed:", error);
    if (typeof document === "undefined") return;
    const mountParent = document.documentElement || document.body;
    if (!mountParent) return;
    if (document.getElementById(INIT_FAILURE_ID)) return;
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const version = getRunningScriptVersion();
    const box = document.createElement("div");
    box.id = INIT_FAILURE_ID;
    box.textContent = `\u26A1 Gemini Edge HUD${version ? ` v${version}` : ""} failed to initialise: ${message}`;
    box.style.cssText = [
      "position:fixed",
      "right:16px",
      "bottom:16px",
      "z-index:2147483647",
      "max-width:460px",
      "padding:10px 14px",
      "border-radius:8px",
      "background:#7f1d1d",
      "color:#fff",
      "font:12px/1.5 system-ui,sans-serif",
      "box-shadow:0 6px 24px rgba(0,0,0,.45)",
      "white-space:pre-wrap"
    ].join(";");
    mountParent.appendChild(box);
  }

  // src/services/patchOidState.ts
  var OID_REGEX = /^[0-9a-f]{40}$/i;
  function normalizeBranch(branch) {
    return (branch || "").trim().replace(/^refs\/heads\//, "");
  }
  function buildOidScope(config) {
    return `${formatFullRepoName(config.repo, config.owner).toLowerCase()}#${normalizeBranch(config.branch).toLowerCase()}`;
  }
  function resolvePatchOidState(config, stored) {
    if ((stored.headOidScope || "") !== buildOidScope(config)) {
      return { headOid: "", targetHeadOid: "", targetHeadBranch: "" };
    }
    const configuredTarget = normalizeBranch(config.targetBranch || "");
    const storedTarget = normalizeBranch(stored.targetHeadBranch || "");
    const targetIsCurrent = !!configuredTarget && storedTarget === configuredTarget && OID_REGEX.test(stored.targetHeadOid || "");
    return {
      headOid: OID_REGEX.test(stored.headOid || "") ? stored.headOid : "",
      targetHeadOid: targetIsCurrent ? stored.targetHeadOid : "",
      targetHeadBranch: targetIsCurrent ? storedTarget : ""
    };
  }
  function buildWorkerPatchRequest(config, state, payload, dryRun) {
    const targetBranch = config.targetBranch?.trim() || void 0;
    const isDistinctTarget = !!targetBranch && normalizeBranch(targetBranch) !== normalizeBranch(config.branch);
    const targetOidIsCurrent = isDistinctTarget && normalizeBranch(state.targetHeadBranch) === normalizeBranch(targetBranch) && OID_REGEX.test(state.targetHeadOid);
    return {
      repo: formatFullRepoName(config.repo, config.owner),
      branch: config.branch,
      expectedHeadOid: state.headOid,
      payload,
      targetBranch,
      expectedTargetHeadOid: targetOidIsCurrent ? state.targetHeadOid || void 0 : void 0,
      ...dryRun ? { dryRun: true } : {}
    };
  }
  function isPatchSnapshotReady(state) {
    return OID_REGEX.test(state.headOid || "");
  }
  function patchSnapshotRequiredMessage(config, commitMessage) {
    return `No repo mix snapshot for ${config.repo}@${config.branch}. Click "Load Repo Mix" first \u2014 patches are only committed against a validated HEAD OID. (Patch: "${commitMessage}")`;
  }
  function resolveConflictOidReset(response, config) {
    if (response.status !== "GIT_CONFLICT") return "none";
    if (!response.targetBranch) return "source";
    if (config) {
      const respBranch = normalizeBranch(response.targetBranch);
      const srcBranch = normalizeBranch(config.branch);
      const cfgTarget = normalizeBranch(config.targetBranch || "");
      const hasDistinctTarget = Boolean(cfgTarget) && cfgTarget !== srcBranch;
      if (!hasDistinctTarget && respBranch === srcBranch) {
        return "source";
      }
    }
    return "target";
  }
  function advancePatchOidState(config, response) {
    if (response.status !== "COMMITTED" && response.status !== "NO_CHANGES_NEEDED" && response.status !== "VALIDATED" || !response.newHeadOid && !response.resolvedSourceHeadOid) {
      return {};
    }
    const configuredTarget = config.targetBranch?.trim();
    const targetIsDistinct = !!configuredTarget && normalizeBranch(configuredTarget) !== normalizeBranch(config.branch);
    const updates = {};
    if (response.resolvedSourceHeadOid && OID_REGEX.test(response.resolvedSourceHeadOid)) {
      updates.headOid = response.resolvedSourceHeadOid;
    }
    if (response.newHeadOid && OID_REGEX.test(response.newHeadOid)) {
      if (!targetIsDistinct || response.targetBranch) {
        const effectiveBranch = normalizeBranch(response.targetBranch || config.branch);
        if (effectiveBranch === normalizeBranch(config.branch)) {
          updates.headOid = response.newHeadOid;
        } else if (!response.targetBranchPendingCreate) {
          updates.targetHeadOid = response.newHeadOid;
          updates.targetHeadBranch = effectiveBranch;
        }
      }
    }
    return updates;
  }

  // src/services/patchOidStore.ts
  function loadPatchOidState(config) {
    return resolvePatchOidState(config, {
      headOidScope: getStoredValue("head_oid_scope", ""),
      headOid: getStoredValue("head_oid", ""),
      targetHeadOid: getStoredValue("target_head_oid", ""),
      targetHeadBranch: getStoredValue("target_head_branch", "")
    });
  }
  function setSourceHeadOid(config, state, oid) {
    const previousOid = state.headOid;
    state.headOid = oid;
    setStoredValue("head_oid", oid);
    setStoredValue("head_oid_scope", buildOidScope(config));
    if (previousOid && previousOid !== oid) {
      clearTargetOidState(state);
    }
  }
  function clearPatchOidState(state) {
    state.headOid = "";
    setStoredValue("head_oid", "");
    setStoredValue("head_oid_scope", "");
    clearTargetOidState(state);
  }
  function clearTargetOidState(state) {
    state.targetHeadOid = "";
    state.targetHeadBranch = "";
    setStoredValue("target_head_oid", "");
    setStoredValue("target_head_branch", "");
  }
  function setTargetHeadOid(_config, state, branch, oid) {
    state.targetHeadOid = oid;
    state.targetHeadBranch = branch;
    setStoredValue("target_head_oid", oid);
    setStoredValue("target_head_branch", branch);
  }
  function applyPatchResponseOids(config, state, response) {
    const updates = advancePatchOidState(config, response);
    if (updates.headOid) {
      setSourceHeadOid(config, state, updates.headOid);
    }
    if (updates.targetHeadOid) {
      const branch = updates.targetHeadBranch || "";
      setTargetHeadOid(config, state, branch, updates.targetHeadOid);
    }
  }

  // src/dom/spaMountGuard.ts
  function resolveHudMountParent() {
    if (typeof document === "undefined") return null;
    const docEl = document.documentElement;
    if (docEl && typeof docEl.appendChild === "function") {
      return docEl;
    }
    const body = document.body;
    if (body && typeof body.appendChild === "function") {
      return body;
    }
    return null;
  }
  function findDocumentStyleNonce() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
      return "";
    }
    try {
      const candidates = document.querySelectorAll("style[nonce], script[nonce]");
      for (let i = 0; i < candidates.length; i += 1) {
        const el = candidates[i];
        const idlNonce = typeof el.nonce === "string" ? el.nonce.trim() : "";
        if (idlNonce) return idlNonce;
        const attrNonce = typeof el.getAttribute === "function" ? (el.getAttribute("nonce") || "").trim() : "";
        if (attrNonce) return attrNonce;
      }
    } catch {
    }
    return "";
  }
  function readCurrentHref() {
    if (typeof location !== "undefined" && typeof location.href === "string") {
      return location.href;
    }
    if (typeof window !== "undefined" && window.location && typeof window.location.href === "string") {
      return window.location.href;
    }
    return "";
  }
  function observeSpaNavigations(onNavigate) {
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
    const win = typeof window !== "undefined" ? window : void 0;
    const nav = win?.navigation;
    const hasNavApi = Boolean(nav && typeof nav.addEventListener === "function");
    if (hasNavApi) {
      nav.addEventListener("currententrychange", checkUrl);
    }
    const hist = typeof history !== "undefined" ? history : win?.history;
    let origPush = null;
    let origReplace = null;
    let wrappedPush = null;
    let wrappedReplace = null;
    if (hist && typeof hist.pushState === "function" && typeof hist.replaceState === "function") {
      origPush = hist.pushState;
      origReplace = hist.replaceState;
      wrappedPush = function(...args) {
        const result = origPush.apply(this, args);
        scheduleMicroCheck();
        return result;
      };
      wrappedReplace = function(...args) {
        const result = origReplace.apply(this, args);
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
        }
      }
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("popstate", checkUrl);
        win.removeEventListener("hashchange", checkUrl);
      }
    };
  }
  function startHudMountGuard(options) {
    const settleMs = options.settleMs ?? 60;
    const followUpMs = options.followUpMs ?? 300;
    let disposed = false;
    let isEnsuring = false;
    let scheduledHandle = null;
    let scheduledKind = null;
    let observedDocEl = null;
    let observedBody = null;
    let observedHost = null;
    const activeTimers = /* @__PURE__ */ new Set();
    const treeObserver = typeof MutationObserver === "function" ? new MutationObserver(() => {
      if (!disposed && !isEnsuring) {
        scheduleEnsure();
      }
    }) : null;
    const hostObserver = typeof MutationObserver === "function" ? new MutationObserver(() => {
      if (!disposed && !isEnsuring) {
        scheduleEnsure();
      }
    }) : null;
    const bindObservers = () => {
      if (disposed || typeof document === "undefined") return;
      const docEl = document.documentElement ?? null;
      const body = document.body ?? null;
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
            attributeFilter: ["style", "hidden", "class"]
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
      const canUseRaf = typeof requestAnimationFrame === "function" && (typeof document === "undefined" || document.hidden !== true);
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
      const timers = [];
      const scheduleSettlePass = (delayMs) => {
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
        { once: true }
      );
    });
    const onPageShow = () => scheduleEnsure();
    const onVisibilityChange = () => {
      if (typeof document === "undefined" || !document.hidden) {
        scheduleEnsure();
      }
    };
    const win = typeof window !== "undefined" ? window : void 0;
    const doc = typeof document !== "undefined" ? document : void 0;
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
        if (scheduledKind === "raf" && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(scheduledHandle);
        } else {
          clearTimeout(scheduledHandle);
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
  function createHudHostMountEnsurer(options) {
    const { host, hostCssText, hostId = "gemini-edge-hud-root", onAfterEnsure } = options;
    let expectedHostCssText = host.style.cssText;
    let expectedHostStyleAttr = typeof host.getAttribute === "function" ? host.getAttribute("style") : null;
    return function ensureMounted() {
      const mountParent = resolveHudMountParent();
      if (!mountParent) return false;
      const existing = typeof document !== "undefined" && typeof document.getElementById === "function" ? document.getElementById(hostId) : null;
      if (existing && existing !== host && typeof existing.remove === "function") {
        existing.remove();
      }
      if (typeof host.hasAttribute === "function" ? host.hasAttribute("hidden") : host.getAttribute?.("hidden") !== null) {
        host.removeAttribute?.("hidden");
      }
      const currentStyleAttr = typeof host.getAttribute === "function" ? host.getAttribute("style") : null;
      const styleTampered = host.style.cssText !== expectedHostCssText || currentStyleAttr !== expectedHostStyleAttr || host.style.display === "none" || host.style.visibility === "hidden" || host.style.opacity === "0";
      if (styleTampered) {
        host.style.cssText = hostCssText;
        if (host.style.display === "none") host.style.display = "block";
        if (host.style.visibility === "hidden") host.style.visibility = "visible";
        if (host.style.opacity === "0") host.style.opacity = "1";
        const postStyleAttr = typeof host.getAttribute === "function" ? host.getAttribute("style") : null;
        if (postStyleAttr !== expectedHostStyleAttr && typeof host.setAttribute === "function") {
          if (expectedHostStyleAttr === null) host.removeAttribute?.("style");
          else host.setAttribute("style", expectedHostStyleAttr);
        }
        expectedHostCssText = host.style.cssText;
        expectedHostStyleAttr = typeof host.getAttribute === "function" ? host.getAttribute("style") : null;
      }
      const connected = typeof host.isConnected === "boolean" ? host.isConnected : host.parentNode !== null;
      if (!connected || host.parentNode !== mountParent) {
        mountParent.appendChild(host);
      }
      onAfterEnsure?.();
      return true;
    };
  }

  // src/ui/hudChromeStyles.ts
  var HUD_CHROME_STYLES = `
  .hud-trigger {
    position: fixed; top: 72px; right: 16px; z-index: 2147483647; pointer-events: auto;
    background: linear-gradient(135deg, #0f172a, #1e293b); color: #38bdf8;
    border: 1px solid rgba(56, 189, 248, 0.5); border-radius: 28px;
    padding: 6px 8px; font-size: 13px; font-weight: 700; cursor: grab;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6); display: flex; align-items: center; gap: 6px;
    user-select: none; touch-action: none;
    transition: transform 0.2s, box-shadow 0.2s, background 0.2s, padding 0.2s, opacity 0.15s ease, visibility 0.15s ease;
  }
  .hud-trigger.dragging {
    cursor: grabbing; transition: none;
  }
  .hud-trigger:hover,
  .hud-trigger:focus-visible,
  .hud-trigger.active-state {
    padding: 8px 14px; gap: 8px;
  }
  .hud-trigger:hover {
    transform: translateY(-2px); box-shadow: 0 10px 28px rgba(56, 189, 248, 0.4);
    background: #0284c7; color: #ffffff;
  }
  .hud-trigger.expanded {
    opacity: 0; visibility: hidden; pointer-events: none; transform: none; transition: none;
  }
  .hud-trigger.expanded:hover {
    transform: none;
  }
  .hud-trigger.has-update {
    border-color: #f59e0b;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6), 0 0 14px rgba(245, 158, 11, 0.55);
  }
  .hud-trigger.has-update .hud-trigger-dot.idle {
    background: #f59e0b;
  }
  .hud-trigger-update-glyph {
    display: none; color: #fcd34d; font-size: 11px; font-weight: 800; line-height: 1;
    flex: 0 0 auto;
  }
  .hud-trigger.has-update .hud-trigger-update-glyph {
    display: inline-flex; align-items: center;
  }
  .hud-trigger-dot {
    width: 8px; height: 8px; border-radius: 999px; flex: 0 0 auto; background: #94a3b8;
  }
  .hud-trigger-dot.idle { background: #94a3b8; }
  .hud-trigger-dot.mixing { background: #38bdf8; }
  .hud-trigger-dot.patching,
  .hud-trigger-dot.merge_pending { background: #f59e0b; }
  .hud-trigger-dot.committed { background: #10b981; }
  .hud-trigger-dot.error,
  .hud-trigger-dot.preflight_failed,
  .hud-trigger-dot.git_conflict { background: #ef4444; }
  .hud-trigger-expand {
    max-width: 0; opacity: 0; overflow: hidden; white-space: nowrap;
    display: inline-flex; align-items: center; gap: 8px;
    transition: max-width 0.2s ease, opacity 0.15s ease;
  }
  .hud-trigger:hover .hud-trigger-expand,
  .hud-trigger:focus-visible .hud-trigger-expand,
  .hud-trigger.active-state .hud-trigger-expand {
    max-width: 240px; opacity: 1;
  }
  .hud-trigger-badge {
    padding: 2px 7px; border-radius: 12px; font-size: 10px; font-weight: 800;
    text-transform: uppercase; background: rgba(56, 189, 248, 0.2); color: #38bdf8;
  }
  .hud-trigger-badge.idle { background: #334155; color: #94a3b8; }
  .hud-trigger-badge.mixing { background: #0284c7; color: #ffffff; }
  .hud-trigger-badge.patching,
  .hud-trigger-badge.merge_pending { background: #d97706; color: #ffffff; }
  .hud-trigger-badge.committed { background: #059669; color: #ffffff; }
  .hud-trigger-badge.error { background: #dc2626; color: #ffffff; }

  .hud-panel {
    position: fixed; bottom: 80px; right: 24px; width: 440px; pointer-events: auto;
    max-width: calc(100vw - 48px); max-height: calc(100vh - 120px);
    background: #0f172a; border: 1px solid rgba(56, 189, 248, 0.35); border-radius: 16px;
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.75); color: #f1f5f9; z-index: 2147483647;
    display: none; flex-direction: column; overflow: hidden; animation: hudFadeIn 0.2s ease-out;
  }
  .hud-panel.open { display: flex; }
  .hud-panel.dragging { transition: none; box-shadow: 0 24px 56px rgba(0, 0, 0, 0.85); }
  @keyframes hudFadeIn {
    from { opacity: 0; transform: scale(0.97); }
    to { opacity: 1; transform: scale(1); }
  }
  .hud-header {
    padding: 14px 18px; background: #1e293b; display: flex;
    align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    cursor: grab; user-select: none; touch-action: none; transition: background 0.15s ease;
  }
  .hud-header:hover { background: #263549; }
  .hud-panel.dragging .hud-header { cursor: grabbing; }
  .hud-title {
    font-size: 14px; font-weight: 700; color: #38bdf8;
    display: flex; align-items: center; gap: 8px;
  }
  .hud-close-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 20px;
    line-height: 1; cursor: pointer; padding: 2px 6px; border-radius: 6px;
  }
  .hud-close-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-header-icon {
    background: transparent; border: 1px solid transparent; color: #94a3b8; font-size: 15px;
    line-height: 1; cursor: pointer; padding: 4px 7px; border-radius: 6px;
    transition: background 0.18s, color 0.18s, border-color 0.18s, box-shadow 0.18s;
  }
  .hud-header-icon:hover:not(:disabled) { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-header-icon:disabled { opacity: 0.45; cursor: progress; }
  .hud-header-icon.has-update {
    background: rgba(217, 119, 6, 0.24); color: #fcd34d; border-color: #f59e0b;
    box-shadow: 0 0 10px rgba(245, 158, 11, 0.45);
  }
  .hud-header-icon.has-update:hover:not(:disabled) {
    background: rgba(217, 119, 6, 0.42); color: #fef3c7; border-color: #fbbf24;
    box-shadow: 0 0 14px rgba(245, 158, 11, 0.65);
  }
  @media (prefers-reduced-motion: no-preference) {
    @keyframes hudUpdateGlow {
      0%, 100% { box-shadow: 0 0 8px rgba(245, 158, 11, 0.35); }
      50% { box-shadow: 0 0 15px rgba(245, 158, 11, 0.72); }
    }
    .hud-header-icon.has-update {
      animation: hudUpdateGlow 2.4s ease-in-out infinite;
    }
    .hud-trigger.has-update {
      animation: hudUpdateGlow 2.4s ease-in-out infinite;
    }
  }
  .hud-update-banner {
    display: none; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 10px; border-radius: 8px; font-size: 11px; line-height: 1.4; border: 1px solid transparent;
  }
  .hud-update-banner.update { background: #422006; color: #fcd34d; border-color: #d97706; }
  .hud-update-banner.ok { background: #064e3b; color: #6ee7b7; border-color: #059669; }
  .hud-update-banner.error { background: #7f1d1d; color: #fca5a5; border-color: #dc2626; }
  .hud-update-banner .hud-btn { flex: 0 0 auto; padding: 4px 10px; font-size: 11px; }
  .hud-update-banner .hud-btn-reload {
    background: #0284c7; color: #ffffff; border-color: #38bdf8;
  }
  .hud-update-banner .hud-btn-reload:hover {
    background: #0369a1; box-shadow: 0 2px 8px rgba(56, 189, 248, 0.4);
  }
  .hud-banner-dismiss-btn {
    background: transparent; border: none; color: #cbd5e1; font-size: 14px;
    line-height: 1; cursor: pointer; padding: 2px 4px; border-radius: 4px; flex: 0 0 auto;
  }
  .hud-banner-dismiss-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.15); }
`;
  var HUD_DEPLOY_MONITOR_STYLES = `
  .hud-deploy-slot { display: none; }
  .hud-deploy-monitor {
    background: #111c33; border: 1px solid #334155; border-radius: 8px;
    padding: 6px 9px; display: flex; flex-direction: column; gap: 4px;
  }
  .hud-deploy-monitor.watching { border-color: #0284c7; background: #0c2340; }
  .hud-deploy-monitor.ready { border-color: #059669; background: #052e25; }
  .hud-deploy-monitor.failed { border-color: #dc2626; background: #3f1419; }
  .hud-deploy-monitor.timeout { border-color: #d97706; background: #362009; }
  .hud-deploy-header {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px;
  }
  .hud-deploy-title-cluster { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .hud-deploy-toggle-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 11px; line-height: 1;
    cursor: pointer; padding: 2px 4px; border-radius: 4px;
  }
  .hud-deploy-toggle-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-info-sign {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; padding: 0; border-radius: 999px;
    background: transparent; border: 1px solid #475569; color: #94a3b8;
    font-size: 9.5px; font-weight: 700; line-height: 1; cursor: help; flex: 0 0 auto;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .hud-info-sign:hover,
  .hud-info-sign:focus-visible {
    color: #e2e8f0; border-color: #38bdf8; background: rgba(56, 189, 248, 0.14); outline: none;
  }
  .hud-deploy-body { display: flex; flex-direction: column; gap: 4px; }
  .hud-deploy-body.collapsed { display: none; }
  .hud-deploy-pills-row {
    display: flex; align-items: center; justify-content: space-between; gap: 4px; flex-wrap: wrap;
  }
  .hud-deploy-title {
    font-size: 11px; font-weight: 700; color: #7dd3fc; letter-spacing: 0.2px; white-space: nowrap;
  }
  .hud-deploy-monitor.ready .hud-deploy-title { color: #6ee7b7; }
  .hud-deploy-monitor.failed .hud-deploy-title { color: #fca5a5; }
  .hud-deploy-controls { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
  .hud-deploy-mini-btn {
    padding: 2px 6px; font-size: 10px; line-height: 1.3; min-height: 20px; border-radius: 5px;
    white-space: nowrap;
  }
  .hud-deploy-pills { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; }
  .hud-deploy-pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; font-weight: 600;
    padding: 2px 6px; border-radius: 5px; border: 1px solid #334155;
    background: #1e293b; color: #cbd5e1; white-space: nowrap;
  }
  .hud-deploy-pill.info { background: #0c4a6e; border-color: #0284c7; color: #bae6fd; }
  .hud-deploy-pill.success { background: #064e3b; border-color: #059669; color: #6ee7b7; }
  .hud-deploy-pill.warn { background: #422006; border-color: #d97706; color: #fcd34d; }
  .hud-deploy-pill.error { background: #7f1d1d; border-color: #dc2626; color: #fca5a5; }
  .hud-deploy-msg { font-size: 10.5px; line-height: 1.35; color: #cbd5e1; word-break: break-word; }
  .hud-deploy-msg.is-idle { display: none; }
`;

  // src/services/updateChecker.ts
  var SCRIPT_RELEASE_BASE_URL = "https://github.com/alexanderpeschkaGit/githubgeminibridge/releases";
  var SCRIPT_SOURCE_URL = `${SCRIPT_RELEASE_BASE_URL}/latest/download/gemini-bridge.user.js`;
  var LAST_EXECUTED_VERSION_KEY = "last_executed_version";
  var LAST_KNOWN_LATEST_VERSION_KEY = "script_update_latest_version";
  var LAST_KNOWN_LATEST_SHA_KEY = "script_update_latest_sha";
  var LAST_CHECK_ETAG_KEY = "script_update_etag";
  var LAST_CHECK_KEY = "script_update_last_check";
  var CHECK_INTERVAL_MS = 6 * 60 * 60 * 1e3;
  var CHECK_TIMEOUT_MS = 15e3;
  var FULL_SHA_RX = /^[0-9a-f]{40}$/i;
  var SEMVER_VERSION_RX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  function getLastExecutedVersion() {
    return getStoredValue(LAST_EXECUTED_VERSION_KEY, "");
  }
  function setLastExecutedVersion(version) {
    setStoredValue(LAST_EXECUTED_VERSION_KEY, (version || "").trim());
  }
  function getCachedLatestVersion() {
    return getStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, "").trim();
  }
  function setCachedLatestVersion(version) {
    setStoredValue(LAST_KNOWN_LATEST_VERSION_KEY, (version || "").trim());
  }
  function getCachedLatestCommitSha() {
    const sha = getStoredValue(LAST_KNOWN_LATEST_SHA_KEY, "").trim();
    return FULL_SHA_RX.test(sha) ? sha : "";
  }
  function setCachedLatestCommitSha(commitSha) {
    const trimmed = (commitSha || "").trim();
    setStoredValue(LAST_KNOWN_LATEST_SHA_KEY, FULL_SHA_RX.test(trimmed) ? trimmed : "");
  }
  function getCachedUpdateEtag() {
    return getStoredValue(LAST_CHECK_ETAG_KEY, "").trim();
  }
  function setCachedUpdateEtag(etag) {
    setStoredValue(LAST_CHECK_ETAG_KEY, (etag || "").trim());
  }
  function parseUserscriptVersion(source) {
    const block = (source || "").match(/\/\/\s*==UserScript==\r?\n([\s\S]*?)\/\/\s*==\/UserScript==/);
    if (!block) return "";
    const version = block[1].match(/^\/\/\s*@version\s+(\S+)\s*$/m);
    return version ? version[1].trim() : "";
  }
  function compareVersions(a, b) {
    const toParts = (value) => (value || "").trim().split(/[.+-]/).map((part) => {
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
  function buildUpdateUrl(version, _commitSha) {
    const cleanVer = (version || "").trim().replace(/^v/i, "");
    if (cleanVer && SEMVER_VERSION_RX.test(cleanVer)) {
      return `${SCRIPT_RELEASE_BASE_URL}/download/v${encodeURIComponent(cleanVer)}/gemini-bridge.user.js`;
    }
    return SCRIPT_SOURCE_URL;
  }
  function isUpdateCheckDue(nowMs = Date.now()) {
    const last = parseInt(getStoredValue(LAST_CHECK_KEY, "0"), 10);
    if (!Number.isFinite(last) || last <= 0) return true;
    return nowMs - last >= CHECK_INTERVAL_MS;
  }
  function parseResponseHeader(rawHeaders, headerName) {
    if (!rawHeaders) return "";
    const target = headerName.toLowerCase();
    const lines = rawHeaders.split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      if (line.slice(0, idx).trim().toLowerCase() === target) {
        return line.slice(idx + 1).trim();
      }
    }
    return "";
  }
  function readConditionalText(url, etag) {
    const cleanEtag = (etag || "").trim();
    const headers = {};
    if (cleanEtag) {
      headers["If-None-Match"] = cleanEtag;
    }
    const hasHeaders = Object.keys(headers).length > 0;
    if (typeof GM_xmlhttpRequest === "function") {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: "GET",
          url,
          timeout: CHECK_TIMEOUT_MS,
          ...hasHeaders ? { headers } : {},
          onload: (res) => {
            const responseEtag = parseResponseHeader(res.responseHeaders, "etag");
            if (res.status === 304) {
              resolve({ status: 304, notModified: true, text: "", etag: responseEtag || cleanEtag });
              return;
            }
            if (res.status >= 200 && res.status < 300) {
              resolve({ status: res.status, notModified: false, text: res.responseText, etag: responseEtag });
            } else {
              reject(new Error(`HTTP ${res.status} while fetching the published userscript`));
            }
          },
          onerror: () => reject(new Error("Network error while checking the published userscript")),
          ontimeout: () => reject(new Error("Update check timed out"))
        });
      });
    }
    if (typeof GM !== "undefined" && typeof GM.xmlHttpRequest === "function") {
      return GM.xmlHttpRequest({
        method: "GET",
        url,
        timeout: CHECK_TIMEOUT_MS,
        ...hasHeaders ? { headers } : {}
      }).then((res) => {
        const responseEtag = parseResponseHeader(res.responseHeaders, "etag");
        if (res.status === 304) {
          return { status: 304, notModified: true, text: "", etag: responseEtag || cleanEtag };
        }
        if (res.status >= 200 && res.status < 300) {
          return { status: res.status, notModified: false, text: res.responseText, etag: responseEtag };
        }
        throw new Error(`HTTP ${res.status} while fetching the published userscript`);
      });
    }
    if (typeof fetch === "function") {
      return fetch(url, hasHeaders ? { headers } : void 0).then(async (res) => {
        const responseEtag = (res.headers?.get("etag") || "").trim();
        if (res.status === 304) {
          return { status: 304, notModified: true, text: "", etag: responseEtag || cleanEtag };
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} while fetching the published userscript`);
        const text = await res.text();
        return { status: res.status, notModified: false, text, etag: responseEtag };
      });
    }
    return Promise.reject(new Error("No supported HTTP client found for the update check"));
  }
  async function fetchLatestScriptVersion() {
    const cachedEtag = getCachedUpdateEtag();
    const cachedVersion = getCachedLatestVersion();
    const res = await readConditionalText(SCRIPT_SOURCE_URL, cachedEtag && cachedVersion ? cachedEtag : void 0);
    if (res.notModified) {
      if (res.etag) {
        setCachedUpdateEtag(res.etag);
      }
      if (!cachedVersion) {
        throw new Error("Published userscript returned 304 Not Modified without a cached version");
      }
      return cachedVersion;
    }
    const version = parseUserscriptVersion(res.text);
    if (!version) throw new Error("Published userscript has no valid @version metadata block");
    setCachedLatestVersion(version);
    if (res.etag) {
      setCachedUpdateEtag(res.etag);
    } else if (cachedEtag) {
      setCachedUpdateEtag("");
    }
    return version;
  }
  function isLegacyV2Running(running, latest) {
    return /^2\./.test(running.trim()) && /^[01]\./.test(latest.trim());
  }
  function evaluateUpdateState(currentVersion, latestVersion) {
    const running = (currentVersion || "").trim();
    const latest = (latestVersion || "").trim();
    const hasUpdate = Boolean(running) && (isLegacyV2Running(running, latest) || compareVersions(latest, running) > 0);
    return {
      currentVersion: running,
      latestVersion: latest,
      hasUpdate
    };
  }
  function evaluateWorkerSkewWarning(latestVersion, workerStatus) {
    const latest = (latestVersion || "").trim();
    if (!latest || !workerStatus) return "";
    if (workerStatus.workerReachable === false) {
      return "Live Worker is unreachable \u2014 update may wait for Edge Worker deploy.";
    }
    const liveVer = (workerStatus.liveWorkerVersion || "").trim();
    if (liveVer && compareVersions(latest, liveVer) > 0) {
      return `Live Worker is still v${liveVer} (< v${latest}) \u2014 wait or retry once Worker deploys online.`;
    }
    return "";
  }
  async function checkForScriptUpdate(options = {}) {
    if (!options.force && !isUpdateCheckDue()) return null;
    const latestVersion = await fetchLatestScriptVersion();
    setStoredValue(LAST_CHECK_KEY, String(Date.now()));
    setCachedLatestVersion(latestVersion);
    return evaluateUpdateState(getRunningScriptVersion(), latestVersion);
  }

  // src/services/deployMonitor.ts
  var SELF_BRIDGE_REPO_SLUG = "alexanderpeschkaGit/githubgeminibridge";
  var DEPLOY_POLL_INTERVAL_MS = 8e3;
  var DEPLOY_INITIAL_DELAY_MS = 2500;
  var DEPLOY_MAX_POLLS = 45;
  var POST_CI_NO_BUMP_GRACE_POLLS = 2;
  var DEPLOY_CI_HANG_WARN_MS = 5 * 60 * 1e3;
  var DEPLOY_TRACKING_STATE_KEY = "self_deploy_tracking_state";
  var DEPLOY_TRACKING_TTL_MS = 10 * 60 * 1e3;
  var MAX_POLL_BACKOFF_MS = 12e4;
  function computePollBackoffDelayMs(pollIntervalMs, retryAfterMs) {
    if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
      return pollIntervalMs;
    }
    return Math.max(pollIntervalMs, Math.min(Math.ceil(retryAfterMs), MAX_POLL_BACKOFF_MS));
  }
  var fallbackTrackingStateRaw = "";
  function saveDeployTrackingSession(session) {
    const serialized = JSON.stringify(session);
    fallbackTrackingStateRaw = serialized;
    try {
      setStoredValue(DEPLOY_TRACKING_STATE_KEY, serialized);
    } catch {
    }
  }
  function clearDeployTrackingSession() {
    fallbackTrackingStateRaw = "";
    try {
      setStoredValue(DEPLOY_TRACKING_STATE_KEY, "");
    } catch {
    }
  }
  function loadDeployTrackingSession(nowMs = Date.now()) {
    try {
      const hasPersistentStorage = typeof GM_getValue === "function" || typeof localStorage !== "undefined";
      const raw = (getStoredValue(DEPLOY_TRACKING_STATE_KEY, "") || (!hasPersistentStorage ? fallbackTrackingStateRaw : "")).trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      const startedAt = typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
      if (startedAt <= 0 || nowMs - startedAt > DEPLOY_TRACKING_TTL_MS) {
        clearDeployTrackingSession();
        return null;
      }
      const validBump = parsed.expectedBump === "auto" || parsed.expectedBump === "patch" || parsed.expectedBump === "minor" || parsed.expectedBump === "major" || parsed.expectedBump === "none" ? parsed.expectedBump : void 0;
      return {
        mergeCommitOid: typeof parsed.mergeCommitOid === "string" ? parsed.mergeCommitOid.trim() : "",
        baselineWorkerVersion: typeof parsed.baselineWorkerVersion === "string" ? parsed.baselineWorkerVersion.trim() : "",
        baselineScriptVersion: typeof parsed.baselineScriptVersion === "string" ? parsed.baselineScriptVersion.trim() : "",
        ...validBump ? { expectedBump: validBump } : {},
        startedAt
      };
    } catch {
      return null;
    }
  }
  function isSelfBridgeRepo(repo, owner) {
    const full = formatFullRepoName(repo || "", owner || "").trim().toLowerCase();
    return full === SELF_BRIDGE_REPO_SLUG.toLowerCase();
  }
  function isSafeGithubRunUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const parsed = new URL(rawUrl.trim());
      return parsed.protocol === "https:" && parsed.hostname === "github.com";
    } catch {
      return false;
    }
  }
  function isCiFailure(conclusion) {
    return conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled";
  }
  function isVersionHigher(candidate, baseline) {
    const a = (candidate || "").trim();
    const b = (baseline || "").trim();
    if (!a || !b) return false;
    return compareVersions(a, b) > 0;
  }
  function evaluateDeployProgress(input) {
    const {
      ciRun,
      actionsAccess,
      actionsError,
      liveWorkerVersion,
      publishedScriptVersion,
      runningScriptVersion,
      baselineWorkerVersion,
      baselineScriptVersion,
      mergeCommitOid,
      watching,
      expectedBump,
      postCiStablePolls,
      nowMs
    } = input;
    const liveVer = (liveWorkerVersion || "").trim();
    const pubVer = (publishedScriptVersion || "").trim();
    const runVer = (runningScriptVersion || "").trim();
    const baseWorkerVer = (baselineWorkerVersion || "").trim();
    const baseScriptVer = (baselineScriptVersion || runVer).trim();
    const workerAdvanced = isVersionHigher(liveVer, baseWorkerVer);
    const scriptAdvanced = isVersionHigher(pubVer, baseScriptVer);
    const hasNewPublishedScript = isVersionHigher(pubVer, runVer);
    const scriptCaughtUpToWorker = Boolean(pubVer && liveVer && compareVersions(pubVer, liveVer) >= 0);
    const workerAheadOfPublished = Boolean(liveVer && pubVer && compareVersions(liveVer, pubVer) > 0);
    const scriptAheadOfWorker = Boolean(liveVer && pubVer && compareVersions(pubVer, liveVer) > 0);
    const runMatchesMerge = Boolean(
      mergeCommitOid && ciRun?.headSha && ciRun.headSha.toLowerCase().startsWith(mergeCommitOid.slice(0, 7).toLowerCase())
    );
    const ciCompleted = ciRun?.status === "completed";
    const ciSucceeded = ciCompleted && ciRun?.conclusion === "success";
    const ciFailed = ciCompleted && isCiFailure(ciRun?.conclusion);
    const ciRunning = Boolean(ciRun && !ciCompleted);
    const effectiveNowMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    const ciCreatedMs = ciRun?.createdAt ? Date.parse(ciRun.createdAt) : NaN;
    const ciElapsedMs = ciRunning && Number.isFinite(ciCreatedMs) && effectiveNowMs > ciCreatedMs ? effectiveNowMs - ciCreatedMs : 0;
    const ciStuck = Boolean(ciRunning && ciElapsedMs >= DEPLOY_CI_HANG_WARN_MS);
    const ciElapsedMin = Math.floor(ciElapsedMs / 6e4);
    let ciBadgeText = "CI: idle";
    let ciBadgeTone = "idle";
    if (actionsAccess === "unavailable") {
      ciBadgeText = "CI: n/a";
      ciBadgeTone = "warn";
    } else if (ciFailed) {
      ciBadgeText = `CI: ${ciRun?.conclusion || "failed"}`;
      ciBadgeTone = "error";
    } else if (ciRunning) {
      if (ciStuck) {
        ciBadgeText = `CI: ${ciElapsedMin}m \u23F3`;
        ciBadgeTone = "warn";
      } else {
        ciBadgeText = ciRun?.status === "queued" ? "CI: queued" : "CI: running";
        ciBadgeTone = "info";
      }
    } else if (ciSucceeded) {
      ciBadgeText = "CI: passed";
      ciBadgeTone = "success";
    } else if (watching) {
      ciBadgeText = "CI: waiting";
      ciBadgeTone = "info";
    }
    let workerBadgeText = liveVer ? `Worker: v${liveVer}` : "Worker: ?";
    let workerBadgeTone = liveVer ? "idle" : "warn";
    if (workerAdvanced && !scriptAheadOfWorker) {
      workerBadgeText = `Worker: v${liveVer} \u2713`;
      workerBadgeTone = "success";
    } else if (scriptAheadOfWorker) {
      workerBadgeText = watching || ciRunning ? `Worker: v${liveVer} \u23F3` : `Worker: v${liveVer} (behind)`;
      workerBadgeTone = watching || ciRunning ? "info" : "warn";
    } else if ((watching || ciRunning) && liveVer) {
      workerBadgeTone = "info";
    } else if (!watching && !ciRunning && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
      workerBadgeText = `Worker: v${liveVer} \u2713`;
      workerBadgeTone = "success";
    } else if (!watching && workerAheadOfPublished) {
      workerBadgeText = `Worker: v${liveVer} \u2713`;
      workerBadgeTone = "success";
    }
    let hudBadgeText = pubVer ? `HUD: v${pubVer}` : "HUD: ?";
    let hudBadgeTone = pubVer ? "idle" : "warn";
    if (hasNewPublishedScript) {
      hudBadgeText = `HUD: \u2B06 v${pubVer}`;
      hudBadgeTone = "warn";
    } else if (workerAheadOfPublished) {
      hudBadgeText = watching ? `HUD: v${pubVer} \u23F3` : `HUD: v${pubVer} (behind)`;
      hudBadgeTone = watching ? "info" : "warn";
    } else if (pubVer && runVer && compareVersions(pubVer, runVer) === 0) {
      hudBadgeText = `HUD: v${pubVer} \u2713`;
      hudBadgeTone = "success";
    }
    const actionsUnavailable = actionsAccess === "unavailable" && Boolean(actionsError);
    const hasAttentionState = Boolean(
      hasNewPublishedScript || ciStuck || actionsUnavailable || scriptAheadOfWorker || workerAheadOfPublished
    );
    let compactBadgeText = "Deploy: idle";
    let compactBadgeTone = "idle";
    if (hasNewPublishedScript && pubVer) {
      compactBadgeText = `Deploy: \u2B06 v${pubVer}`;
      compactBadgeTone = "warn";
    } else if (ciStuck) {
      compactBadgeText = `Deploy: CI ${ciElapsedMin}m \u23F3`;
      compactBadgeTone = "warn";
    } else if (watching || ciRunning) {
      compactBadgeText = actionsUnavailable ? "Deploy: CI n/a" : "Deploy: watching";
      compactBadgeTone = actionsUnavailable ? "warn" : "info";
    } else if (workerAheadOfPublished || scriptAheadOfWorker) {
      compactBadgeText = "Deploy: skew \u26A0";
      compactBadgeTone = "warn";
    } else if (actionsUnavailable) {
      compactBadgeText = "Deploy: CI n/a";
      compactBadgeTone = "warn";
    } else if (liveVer && runVer && compareVersions(liveVer, runVer) === 0 && (!pubVer || compareVersions(pubVer, liveVer) === 0)) {
      compactBadgeText = "Deploy: sync \u2713";
      compactBadgeTone = "success";
    }
    const baseEval = {
      compactBadgeText,
      compactBadgeTone,
      ciBadgeText,
      ciBadgeTone,
      workerBadgeText,
      workerBadgeTone,
      hudBadgeText,
      hudBadgeTone,
      hasNewPublishedScript
    };
    if (ciFailed && (!watching || runMatchesMerge || !mergeCommitOid)) {
      const stepSuffix = ciRun?.failedStepName ? ` at "${ciRun.failedStepName}"` : "";
      return {
        ...baseEval,
        phase: "failed",
        compactBadgeText: "Deploy: failed",
        compactBadgeTone: "error",
        summaryMessage: `\u274C Release workflow failed${stepSuffix}. Open Actions log to inspect.`,
        shouldStopPolling: true,
        shouldAutoExpand: true
      };
    }
    if (watching) {
      if (!ciRunning && workerAdvanced && scriptAdvanced && scriptCaughtUpToWorker) {
        return {
          ...baseEval,
          phase: "ready",
          compactBadgeText: hasNewPublishedScript && pubVer ? `Deploy: \u2B06 v${pubVer}` : "Deploy: sync \u2713",
          compactBadgeTone: hasNewPublishedScript && pubVer ? "warn" : "success",
          summaryMessage: hasNewPublishedScript ? `\u2705 Worker v${liveVer} is live & HUD v${pubVer} is ready to install!` : `\u2705 Self-deploy complete \u2014 Worker & HUD v${liveVer} are live and in sync!`,
          shouldStopPolling: true,
          shouldAutoExpand: true
        };
      }
      if (workerAdvanced && (!scriptAdvanced || !scriptCaughtUpToWorker)) {
        return {
          ...baseEval,
          phase: "watching",
          summaryMessage: `\u2705 Worker v${liveVer} live \xB7 \u23F3 waiting for GitHub Release asset\u2026`,
          shouldStopPolling: false,
          shouldAutoExpand: hasAttentionState
        };
      }
      if (ciSucceeded && runMatchesMerge && liveVer && (!pubVer || compareVersions(pubVer, liveVer) <= 0)) {
        const canConcludeNoBump = expectedBump === "none" || (!expectedBump || expectedBump === "auto") && (postCiStablePolls ?? 0) >= POST_CI_NO_BUMP_GRACE_POLLS;
        if (canConcludeNoBump) {
          return {
            ...baseEval,
            phase: "ready",
            compactBadgeText: "Deploy: sync \u2713",
            compactBadgeTone: "success",
            workerBadgeText: `Worker: v${liveVer} \u2713`,
            workerBadgeTone: "success",
            summaryMessage: `\u2705 CI deploy finished \u2014 Worker v${liveVer} live (no version bump).`,
            shouldStopPolling: true,
            shouldAutoExpand: true
          };
        }
        return {
          ...baseEval,
          phase: "watching",
          summaryMessage: `\u2699\uFE0F CI finished \u2014 waiting for Worker v${liveVer} & userscript CDN propagation\u2026`,
          shouldStopPolling: false,
          shouldAutoExpand: hasAttentionState
        };
      }
      const detail = ciStuck ? `\u26A0\uFE0F GitHub Actions has been running for ${ciElapsedMin}m (Worker deploy may be stuck) \u2014 open Logs \u2197.` : ciRunning && scriptAheadOfWorker ? `\u2699\uFE0F HUD v${pubVer} published \u2014 waiting for Worker v${liveVer} \u2192 v${pubVer} deploy\u2026` : ciRunning ? "\u2699\uFE0F GitHub Actions building bundle & deploying Edge Worker\u2026" : ciSucceeded && scriptAheadOfWorker ? `\u23F3 Userscript v${pubVer} published \u2014 waiting for Worker v${liveVer} \u2192 v${pubVer}\u2026` : actionsUnavailable ? `\u23F3 Watching Worker /health & userscript (CI API unavailable)\u2026` : "\u23F3 Waiting for GitHub Actions release-and-deploy\u2026";
      return {
        ...baseEval,
        phase: "watching",
        summaryMessage: detail,
        shouldStopPolling: false,
        shouldAutoExpand: hasAttentionState
      };
    }
    if (ciRunning) {
      const runningSummary = ciStuck ? `\u26A0\uFE0F GitHub Actions has been running for ${ciElapsedMin}m (Worker deploy may be stuck) \u2014 open Logs \u2197.` : scriptAheadOfWorker ? `\u2699\uFE0F HUD v${pubVer} published \u2014 waiting for Worker v${liveVer} \u2192 v${pubVer} deploy\u2026` : workerAheadOfPublished ? `\u2699\uFE0F Worker v${liveVer} is live while CI finishes building/publishing HUD (currently v${pubVer})\u2026` : "\u2699\uFE0F GitHub Actions release-and-deploy is currently running\u2026";
      return {
        ...baseEval,
        phase: "watching",
        summaryMessage: runningSummary,
        shouldStopPolling: false,
        shouldAutoExpand: hasAttentionState
      };
    }
    let idleSummary = "Self-dev monitor active (auto-tracks after Merge into main).";
    if (hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
      idleSummary = `\u2705 Worker v${liveVer} is live \u2014 HUD v${pubVer} ready to install.`;
    } else if (hasNewPublishedScript && pubVer) {
      idleSummary = `\u2B06 HUD v${pubVer} is ready to install${liveVer ? ` (Worker: v${liveVer})` : ""}.`;
    } else if (workerAheadOfPublished) {
      idleSummary = `\u23F3 Worker v${liveVer} is live, but published HUD is still v${pubVer} (CDN cache lag or release bundle missing \u2014 click \u21BB).`;
    } else if (scriptAheadOfWorker) {
      idleSummary = `\u26A0\uFE0F Userscript v${pubVer} is ahead of live Worker v${liveVer} (deploy still running or skipped).`;
    } else if (liveVer && runVer && compareVersions(liveVer, runVer) === 0 && (!pubVer || compareVersions(pubVer, liveVer) === 0)) {
      const shortSha = ciRun?.headSha ? ciRun.headSha.trim().slice(0, 7) : "";
      idleSummary = shortSha ? `\u2705 Self-deploy in sync (Worker & HUD v${liveVer} \xB7 CI @${shortSha}).` : `\u2705 Self-deploy in sync (Worker & HUD v${liveVer}).`;
    } else if (actionsUnavailable) {
      idleSummary = actionsError;
    }
    const readyNow = Boolean(hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0);
    return {
      ...baseEval,
      phase: readyNow ? "ready" : "idle",
      summaryMessage: idleSummary,
      shouldStopPolling: true,
      shouldAutoExpand: readyNow || hasAttentionState
    };
  }

  // src/services/applyHistoryStore.ts
  var APPLY_HISTORY_STORAGE_KEY = "apply_history_v1";
  var MAX_HISTORY_DEPTH_PER_SCOPE = 10;
  var MAX_HISTORY_SCOPES = 15;
  var OID_REGEX2 = /^[0-9a-f]{40}$/i;
  function normalizeHistoryBranchName(branch) {
    return (branch || "").trim().replace(/^refs\/heads\//, "").trim();
  }
  function resolveEffectiveTargetBranch(config, explicitBranch) {
    const explicit = normalizeHistoryBranchName(explicitBranch);
    if (explicit) return explicit;
    const target = normalizeHistoryBranchName(config.targetBranch);
    if (target) return target;
    return normalizeHistoryBranchName(config.branch);
  }
  function buildHistoryScopeKey(repo, branch, owner) {
    const fullRepo = formatFullRepoName(repo, owner).trim().toLowerCase();
    const cleanBranch = normalizeHistoryBranchName(branch).toLowerCase();
    if (!fullRepo || !cleanBranch) return "";
    return `${fullRepo}#${cleanBranch}`;
  }
  function buildConfigHistoryScopeKey(config, explicitBranch) {
    const effectiveBranch = resolveEffectiveTargetBranch(config, explicitBranch);
    return buildHistoryScopeKey(config.repo, effectiveBranch, config.owner);
  }
  function isValidOid(value) {
    return typeof value === "string" && OID_REGEX2.test(value.trim());
  }
  function sanitizeEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const candidate = raw;
    if (!isValidOid(candidate.beforeOid) || !isValidOid(candidate.afterOid)) return null;
    const beforeOid = candidate.beforeOid.trim().toLowerCase();
    const afterOid = candidate.afterOid.trim().toLowerCase();
    if (beforeOid === afterOid) return null;
    const id = typeof candidate.id === "string" && candidate.id.trim() ? candidate.id.trim() : `${beforeOid.slice(0, 7)}-${afterOid.slice(0, 7)}`;
    const commitMessage = typeof candidate.commitMessage === "string" ? candidate.commitMessage.trim() : "";
    const timestamp = typeof candidate.timestamp === "number" && Number.isFinite(candidate.timestamp) ? candidate.timestamp : 0;
    const filesChanged = typeof candidate.filesChanged === "number" && Number.isFinite(candidate.filesChanged) && candidate.filesChanged >= 0 ? Math.floor(candidate.filesChanged) : void 0;
    return {
      id,
      beforeOid,
      afterOid,
      commitMessage,
      ...filesChanged !== void 0 ? { filesChanged } : {},
      timestamp
    };
  }
  function sanitizeScope(raw) {
    if (!raw || typeof raw !== "object") return null;
    const candidate = raw;
    const headOid = isValidOid(candidate.headOid) ? candidate.headOid.trim().toLowerCase() : "";
    const undoStack = Array.isArray(candidate.undoStack) ? candidate.undoStack.map(sanitizeEntry).filter((item) => item !== null).slice(-MAX_HISTORY_DEPTH_PER_SCOPE) : [];
    const redoStack = Array.isArray(candidate.redoStack) ? candidate.redoStack.map(sanitizeEntry).filter((item) => item !== null).slice(-MAX_HISTORY_DEPTH_PER_SCOPE) : [];
    if (!headOid || undoStack.length === 0 && redoStack.length === 0) {
      return null;
    }
    const updatedAt = typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0;
    return { headOid, undoStack, redoStack, updatedAt };
  }
  function loadHistoryMap() {
    try {
      const raw = getStoredValue(APPLY_HISTORY_STORAGE_KEY, "");
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const result = {};
      for (const [key, value] of Object.entries(parsed)) {
        const cleanKey = key.trim().toLowerCase();
        if (!cleanKey) continue;
        const sanitized = sanitizeScope(value);
        if (sanitized) {
          result[cleanKey] = sanitized;
        }
      }
      return result;
    } catch {
      return {};
    }
  }
  function saveHistoryMap(map) {
    const entries = Object.entries(map).filter(([, scope]) => scope.undoStack.length > 0 || scope.redoStack.length > 0).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_HISTORY_SCOPES);
    const trimmed = {};
    for (const [key, value] of entries) {
      trimmed[key] = value;
    }
    try {
      setStoredValue(APPLY_HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
    }
  }
  function emptyScope() {
    return { headOid: "", undoStack: [], redoStack: [], updatedAt: 0 };
  }
  function loadScopedApplyHistory(scopeKey) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized) return emptyScope();
    const map = loadHistoryMap();
    return map[normalized] || emptyScope();
  }
  function getApplyHistorySummary(scopeKey) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    const scope = loadScopedApplyHistory(normalized);
    return {
      scopeKey: normalized,
      headOid: scope.headOid,
      undoCount: scope.undoStack.length,
      redoCount: scope.redoStack.length,
      nextUndo: scope.undoStack.length > 0 ? scope.undoStack[scope.undoStack.length - 1] : null,
      nextRedo: scope.redoStack.length > 0 ? scope.redoStack[scope.redoStack.length - 1] : null
    };
  }
  function recordAppliedCommit(scopeKey, input) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized || !isValidOid(input.beforeOid) || !isValidOid(input.afterOid)) {
      return null;
    }
    const beforeOid = input.beforeOid.trim().toLowerCase();
    const afterOid = input.afterOid.trim().toLowerCase();
    if (beforeOid === afterOid) return null;
    const now = input.nowMs ?? Date.now();
    const map = loadHistoryMap();
    const existing = map[normalized] || emptyScope();
    const entry = {
      id: `${now.toString(36)}-${afterOid.slice(0, 7)}`,
      beforeOid,
      afterOid,
      commitMessage: (input.commitMessage || "").trim() || `Commit ${afterOid.slice(0, 7)}`,
      ...input.filesChanged !== void 0 ? { filesChanged: input.filesChanged } : {},
      timestamp: now
    };
    const nextScope = {
      headOid: afterOid,
      undoStack: [...existing.undoStack, entry].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
      redoStack: [],
      updatedAt: now
    };
    map[normalized] = nextScope;
    saveHistoryMap(map);
    return nextScope;
  }
  function commitUndoTransition(scopeKey, entryId, newHeadOid, nowMs = Date.now()) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized || !isValidOid(newHeadOid)) return null;
    const map = loadHistoryMap();
    const existing = map[normalized];
    if (!existing || existing.undoStack.length === 0) return null;
    const top = existing.undoStack[existing.undoStack.length - 1];
    if (top.id !== entryId) return null;
    const nextScope = {
      headOid: newHeadOid.trim().toLowerCase(),
      undoStack: existing.undoStack.slice(0, -1),
      redoStack: [...existing.redoStack, top].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
      updatedAt: nowMs
    };
    map[normalized] = nextScope;
    saveHistoryMap(map);
    return nextScope;
  }
  function commitRedoTransition(scopeKey, entryId, newHeadOid, nowMs = Date.now()) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized || !isValidOid(newHeadOid)) return null;
    const map = loadHistoryMap();
    const existing = map[normalized];
    if (!existing || existing.redoStack.length === 0) return null;
    const top = existing.redoStack[existing.redoStack.length - 1];
    if (top.id !== entryId) return null;
    const nextScope = {
      headOid: newHeadOid.trim().toLowerCase(),
      undoStack: [...existing.undoStack, top].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
      redoStack: existing.redoStack.slice(0, -1),
      updatedAt: nowMs
    };
    map[normalized] = nextScope;
    saveHistoryMap(map);
    return nextScope;
  }
  function syncExternalCommitInHistory(scopeKey, input) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized || !isValidOid(input.newOid)) return null;
    const newOid = input.newOid.trim().toLowerCase();
    const map = loadHistoryMap();
    const existing = map[normalized];
    if (!existing || !existing.headOid || existing.headOid === newOid) {
      return null;
    }
    if (!isValidOid(input.previousOid)) {
      return null;
    }
    const previousOid = input.previousOid.trim().toLowerCase();
    if (previousOid !== existing.headOid) {
      return null;
    }
    const now = input.nowMs ?? Date.now();
    const entry = {
      id: `${now.toString(36)}-${newOid.slice(0, 7)}`,
      beforeOid: existing.headOid,
      afterOid: newOid,
      commitMessage: (input.commitMessage || "").trim() || "style: prettier auto-format (CI)",
      timestamp: now
    };
    const nextScope = {
      headOid: newOid,
      undoStack: [...existing.undoStack, entry].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
      redoStack: [],
      updatedAt: now
    };
    map[normalized] = nextScope;
    saveHistoryMap(map);
    return nextScope;
  }
  function clearHistoryScope(scopeKey) {
    const normalized = (scopeKey || "").trim().toLowerCase();
    if (!normalized) return;
    const map = loadHistoryMap();
    if (!(normalized in map)) return;
    delete map[normalized];
    saveHistoryMap(map);
  }

  // src/services/workerClient.ts
  function isV2ErrorPayload(data) {
    if (!data || typeof data !== "object") {
      return false;
    }
    const payload = data;
    if (payload.success === false) {
      return false;
    }
    return typeof payload.status === "string" || typeof payload.errorMessage === "string" || Array.isArray(payload.errors);
  }
  function shouldResolveV2Error(status, data, resolveV2Errors = true) {
    return resolveV2Errors && status >= 400 && status < 500 && isV2ErrorPayload(data);
  }
  async function gmRequestJson(url, method, secret, body, options) {
    const resolveV2Errors = options?.resolveV2Errors ?? true;
    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${secret}`,
      "x-bridge-secret": secret
    };
    let payloadString;
    if (body !== void 0) {
      headers["Content-Type"] = "application/json";
      payloadString = typeof body === "string" ? body : JSON.stringify(body);
    }
    if (typeof GM_xmlhttpRequest === "function") {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method,
          url,
          headers,
          data: payloadString,
          onload: (res) => {
            try {
              const data = JSON.parse(res.responseText);
              if (res.status >= 200 && res.status < 300) {
                resolve(data);
              } else if (shouldResolveV2Error(res.status, data, resolveV2Errors)) {
                resolve(data);
              } else {
                const errMsg = data?.error || data?.errorMessage || `HTTP ${res.status}: ${res.responseText}`;
                reject(new Error(errMsg));
              }
            } catch (err) {
              if (res.status >= 200 && res.status < 300) {
                resolve(res.responseText);
              } else {
                reject(new Error(`HTTP ${res.status}: ${res.responseText}`));
              }
            }
          },
          onerror: (err) => {
            reject(new Error(`Network error calling Cloudflare Worker: ${err?.statusText || err || "Unknown error"}`));
          },
          ontimeout: () => {
            reject(new Error("Request to Cloudflare Worker timed out"));
          }
        });
      });
    }
    if (typeof GM !== "undefined" && typeof GM.xmlHttpRequest === "function") {
      const res = await GM.xmlHttpRequest({
        method,
        url,
        headers,
        data: payloadString
      });
      try {
        const data = JSON.parse(res.responseText);
        if (res.status >= 200 && res.status < 300) {
          return data;
        }
        if (shouldResolveV2Error(res.status, data, resolveV2Errors)) {
          return data;
        }
        throw new Error(data?.error || data?.errorMessage || `HTTP ${res.status}: ${res.responseText}`);
      } catch (e) {
        if (res.status >= 200 && res.status < 300) {
          return res.responseText;
        }
        throw e;
      }
    }
    if (typeof fetch === "function") {
      const res = await fetch(url, {
        method,
        headers,
        body: payloadString
      });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      if (res.ok) {
        return data;
      }
      if (shouldResolveV2Error(res.status, data, resolveV2Errors)) {
        return data;
      }
      throw new Error(data?.error || data?.errorMessage || `HTTP ${res.status}: ${text}`);
    }
    throw new Error("No supported HTTP client found (GM_xmlhttpRequest, GM.xmlHttpRequest, or fetch)");
  }
  async function checkWorkerHealth(cfg, options) {
    const suffix = options?.bustCache ? `?t=${Date.now()}` : "";
    const url = `${cfg.workerUrl}/health${suffix}`;
    return gmRequestJson(url, "GET", cfg.workerSecret, void 0, {
      resolveV2Errors: false
    });
  }
  async function requestRepoMix(cfg, req) {
    const url = `${cfg.workerUrl}/api/mix`;
    const clientPlatform = req?.clientPlatform ?? detectClientPlatform();
    const limits = getPlatformMixLimits(clientPlatform);
    const effectiveIncludeFiles = req?.includeFiles ?? cfg.includeFiles;
    const onlyFiles = req?.onlyIncludeFiles ?? cfg.onlyIncludeFiles ?? false;
    const onlyLast = req?.onlyLastCommits ?? cfg.onlyLastCommits;
    let maxTotalChars;
    if (limits.defaultTotalChars !== void 0) {
      if (req?.maxTotalChars !== void 0) {
        maxTotalChars = clampPlatformTotalChars(req.maxTotalChars, clientPlatform);
      } else if (cfg.maxTotalChars !== void 0) {
        const clamped = clampPlatformTotalChars(cfg.maxTotalChars, clientPlatform);
        if (clamped !== void 0 && clamped !== limits.defaultTotalChars) {
          maxTotalChars = clamped;
        }
      }
    }
    const payload = {
      repo: formatFullRepoName(req?.repo || cfg.repo, cfg.owner),
      branch: req?.branch || cfg.branch,
      includePaths: req?.includePaths || (cfg.includePaths.length > 0 ? cfg.includePaths : void 0),
      onlyIncludePaths: req?.onlyIncludePaths ?? cfg.onlyIncludePaths ?? true,
      includeFiles: effectiveIncludeFiles && effectiveIncludeFiles.length > 0 ? effectiveIncludeFiles : void 0,
      onlyIncludeFiles: onlyFiles,
      ...onlyFiles ? { includeFilesRelated: req?.includeFilesRelated ?? cfg.includeFilesRelated ?? false } : req?.includeFilesRelated !== void 0 ? { includeFilesRelated: req.includeFilesRelated } : {},
      persistToGitHub: req?.persistToGitHub ?? cfg.persistToGitHub,
      clientPlatform,
      maxChunkChars: req?.maxChunkChars ?? (cfg.maxChunkChars !== limits.defaultChars ? cfg.maxChunkChars : void 0),
      ...maxTotalChars !== void 0 ? { maxTotalChars } : {},
      maxChunkBytes: req?.maxChunkBytes,
      maxChunkTokens: req?.maxChunkTokens,
      splitOutput: req?.splitOutput,
      includeRecentCommits: req?.includeRecentCommits ?? cfg.includeRecentCommits,
      onlyLastCommits: onlyLast,
      recentCommitsCount: onlyLast ? req?.recentCommitsCount ?? cfg.lastCommitsCount : req?.recentCommitsCount,
      includeDiffs: onlyLast ? req?.includeDiffs ?? cfg.includeDiffs : req?.includeDiffs,
      includeRelatedFiles: onlyLast ? req?.includeRelatedFiles ?? cfg.includeRelatedFiles : req?.includeRelatedFiles,
      enableContinuation: req?.enableContinuation ?? true,
      disableRepomixIgnore: req?.disableRepomixIgnore ?? cfg.disableRepomixIgnore,
      disableRepomixIgnoreCf: req?.disableRepomixIgnoreCf ?? cfg.disableRepomixIgnoreCf
    };
    return gmRequestJson(url, "POST", cfg.workerSecret, payload);
  }
  async function requestWorkerPatch(cfg, req) {
    const url = `${cfg.workerUrl}/api/patch`;
    return gmRequestJson(url, "POST", cfg.workerSecret, req);
  }
  async function requestBranchMerge(cfg, req) {
    const url = `${cfg.workerUrl}/api/merge`;
    const payload = {
      repo: formatFullRepoName(req?.repo || cfg.repo, cfg.owner),
      baseBranch: (req?.baseBranch ?? cfg.branch ?? "").trim(),
      targetBranch: (req?.targetBranch ?? cfg.targetBranch ?? "").trim(),
      ...req?.title !== void 0 ? { title: req.title } : {},
      ...req?.bump !== void 0 ? { bump: req.bump } : {},
      ...req?.dryRun !== void 0 ? { dryRun: req.dryRun } : {},
      ...req?.deleteBranch !== void 0 ? { deleteBranch: req.deleteBranch } : {}
    };
    return gmRequestJson(url, "POST", cfg.workerSecret, payload);
  }
  async function requestHistoryStep(cfg, req) {
    const url = `${cfg.workerUrl}/api/history`;
    const payload = {
      ...req,
      repo: formatFullRepoName(req.repo || cfg.repo, cfg.owner),
      branch: (req.branch || "").trim()
    };
    return gmRequestJson(url, "POST", cfg.workerSecret, payload);
  }
  async function requestReleaseStatus(cfg, req) {
    const url = `${cfg.workerUrl}/api/release-status`;
    const trimmedEtag = typeof req?.etag === "string" ? req.etag.trim() : "";
    const payload = {
      repo: formatFullRepoName(req?.repo || cfg.repo, cfg.owner),
      ...req?.branch ? { branch: req.branch.trim() } : {},
      ...req?.workflowFile ? { workflowFile: req.workflowFile.trim() } : {},
      ...req?.headSha ? { headSha: req.headSha.trim() } : {},
      ...req?.includePublishedScript !== void 0 ? { includePublishedScript: req.includePublishedScript } : {},
      ...trimmedEtag ? { etag: trimmedEtag } : {}
    };
    return gmRequestJson(url, "POST", cfg.workerSecret, payload);
  }
  async function requestCiChecks(cfg, req) {
    const url = `${cfg.workerUrl}/api/ci-checks`;
    const { etag, ...restReq } = req;
    const trimmedEtag = typeof etag === "string" ? etag.trim() : "";
    const payload = {
      ...restReq,
      repo: formatFullRepoName(req.repo || cfg.repo, cfg.owner),
      ...req.branch ? { branch: req.branch.trim() } : {},
      ...trimmedEtag ? { etag: trimmedEtag } : {}
    };
    return gmRequestJson(url, "POST", cfg.workerSecret, payload);
  }
  var OID_REGEX3 = /^[0-9a-f]{40}$/i;
  function parseRepoSlug(repo) {
    const cleaned = (repo || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/^git@github\.com:/i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error(`Invalid repository "${repo}": expected "owner/name".`);
    }
    return { owner: parts[0], name: parts[1] };
  }
  function buildBranchHeadRequestBody(repo, branch) {
    const { owner, name } = parseRepoSlug(repo);
    const branchName = (branch || "").trim().replace(/^refs\/heads\//, "");
    if (!branchName) {
      throw new Error("Cannot resolve a HEAD OID without a branch name.");
    }
    return {
      repo: `${owner}/${name}`,
      branch: branchName
    };
  }
  function extractBranchHeadOid(payload) {
    if (!payload || typeof payload !== "object") {
      return "";
    }
    const res = payload;
    if (res.status !== "OK") {
      return "";
    }
    const oid = typeof res.headOid === "string" ? res.headOid.trim() : "";
    return OID_REGEX3.test(oid) ? oid : "";
  }
  async function requestBranchHead(cfg, repo, branch) {
    const body = buildBranchHeadRequestBody(formatFullRepoName(repo, cfg.owner), branch);
    const payload = await gmRequestJson(
      `${cfg.workerUrl}/api/branch-head`,
      "POST",
      cfg.workerSecret,
      body,
      { resolveV2Errors: true }
    );
    if (payload && payload.status && payload.status !== "OK") {
      throw new Error(payload.errorMessage || `Branch "${body.branch}" could not be resolved in ${body.repo}.`);
    }
    const oid = extractBranchHeadOid(payload);
    if (!oid) {
      throw new Error(payload?.errorMessage || `Branch "${body.branch}" was not found in ${body.repo}.`);
    }
    return oid;
  }
  async function requestLegacyCommit(cfg, req) {
    const url = `${cfg.workerUrl}/push`;
    return gmRequestJson(url, "POST", cfg.workerSecret, req, {
      resolveV2Errors: false
    });
  }

  // src/ui/hudHistoryAction.ts
  var OID_REGEX4 = /^[0-9a-f]{40}$/i;
  function capturePreApplyBranchOid(config, state) {
    const sourceBranch = normalizeHistoryBranchName(config.branch);
    const targetBranch = resolveEffectiveTargetBranch(config);
    if (targetBranch && targetBranch !== sourceBranch && state.targetHeadOid && normalizeHistoryBranchName(state.targetHeadBranch) === targetBranch) {
      return state.targetHeadOid;
    }
    return state.headOid || "";
  }
  function recordCommittedApplyInHistory(config, res, fallbackBeforeOid, commitMessage, filesChanged) {
    if (res.status !== "COMMITTED" || !res.newHeadOid || !OID_REGEX4.test(res.newHeadOid)) {
      return;
    }
    const beforeOid = res.previousHeadOid && OID_REGEX4.test(res.previousHeadOid) ? res.previousHeadOid : fallbackBeforeOid;
    if (!beforeOid || !OID_REGEX4.test(beforeOid)) {
      return;
    }
    const effectiveBranch = resolveEffectiveTargetBranch(config, res.targetBranch);
    const scopeKey = buildConfigHistoryScopeKey(config, effectiveBranch);
    if (!scopeKey) return;
    try {
      recordAppliedCommit(scopeKey, {
        beforeOid,
        afterOid: res.newHeadOid,
        commitMessage,
        filesChanged
      });
    } catch {
    }
  }
  function applyHistoryOidToHud(config, state, branch, newHeadOid) {
    const cleanSource = normalizeHistoryBranchName(config.branch);
    const cleanTarget = normalizeHistoryBranchName(branch);
    if (!cleanTarget || cleanTarget === cleanSource) {
      setSourceHeadOid(config, state, newHeadOid);
      return;
    }
    state.targetHeadOid = newHeadOid;
    state.targetHeadBranch = cleanTarget;
    setStoredValue("target_head_oid", newHeadOid);
    setStoredValue("target_head_branch", cleanTarget);
  }
  function resolveUndoMode(config) {
    return config.undoMode === "revert_commit" ? "revert_commit" : "ref_move";
  }
  function syncHistoryButtons(dom, config, state) {
    const isBusy = state.status === "MIXING" || state.status === "PATCHING";
    const branch = resolveEffectiveTargetBranch(config);
    const fullRepo = formatFullRepoName(config.repo, config.owner);
    const scopeLabel = fullRepo && branch ? `${fullRepo}@${branch}` : branch || "current branch";
    const scopeKey = buildConfigHistoryScopeKey(config, branch);
    const summary = getApplyHistorySummary(scopeKey);
    const undoMode = resolveUndoMode(config);
    const undoModeLabel = undoMode === "revert_commit" ? "revert commit" : "ref reset";
    if (dom.undoModeBtn) {
      const isRevert = undoMode === "revert_commit";
      dom.undoModeBtn.disabled = isBusy;
      dom.undoModeBtn.setAttribute("aria-pressed", isRevert ? "true" : "false");
      dom.undoModeBtn.classList?.toggle("revert-commit", isRevert);
      dom.undoModeBtn.title = isBusy ? "Busy \u2014 wait for current operation to finish" : isRevert ? "Undo Mode: Safe Revert Commit (non-destructive forward commit \u2014 click to switch to Fast Ref Reset)" : "Undo Mode: Fast Ref Reset (force-moves ref \u2014 click to switch to Safe Revert Commit)";
    }
    if (dom.undoApplyBtn) {
      const entry = summary.nextUndo;
      const canUndo = Boolean(!isBusy && entry && summary.headOid);
      dom.undoApplyBtn.disabled = !canUndo;
      const tip = entry ? `Undo via ${undoModeLabel}: "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} \u2192 ${entry.beforeOid.slice(0, 7)})` : `Nothing to undo for ${scopeLabel} (mode: ${undoModeLabel})`;
      dom.undoApplyBtn.title = isBusy ? "Busy \u2014 wait for current operation to finish" : tip;
      dom.undoApplyBtn.setAttribute("aria-label", entry ? `Undo last apply: ${entry.commitMessage}` : "Undo last apply");
    }
    if (dom.redoApplyBtn) {
      const entry = summary.nextRedo;
      const canRedo = Boolean(!isBusy && entry && summary.headOid);
      dom.redoApplyBtn.disabled = !canRedo;
      const tip = entry ? `Redo "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} \u2192 ${entry.afterOid.slice(0, 7)})` : `Nothing to redo for ${scopeLabel}`;
      dom.redoApplyBtn.title = isBusy ? "Busy \u2014 wait for current operation to finish" : tip;
      dom.redoApplyBtn.setAttribute("aria-label", entry ? `Redo apply: ${entry.commitMessage}` : "Redo apply");
    }
    if (dom.queueHistoryMeta) {
      const parts = [];
      if (summary.undoCount > 0) parts.push(`\u21A9 ${summary.undoCount}`);
      if (summary.redoCount > 0) parts.push(`\u21AA ${summary.redoCount}`);
      dom.queueHistoryMeta.textContent = parts.join(" \xB7 ");
      dom.queueHistoryMeta.style.display = parts.length > 0 ? "inline" : "none";
      dom.queueHistoryMeta.title = parts.length > 0 ? `Apply history on ${scopeLabel}: ${summary.undoCount} undo, ${summary.redoCount} redo` : "";
    }
  }
  async function executeHudHistoryStep(direction, { config, state, openPanel, updateState, requestStep = requestHistoryStep }) {
    if (state.status === "MIXING" || state.status === "PATCHING") {
      return false;
    }
    const branch = resolveEffectiveTargetBranch(config);
    const fullRepo = formatFullRepoName(config.repo, config.owner);
    const scopeKey = buildConfigHistoryScopeKey(config, branch);
    const summary = getApplyHistorySummary(scopeKey);
    const entry = direction === "undo" ? summary.nextUndo : summary.nextRedo;
    if (!branch || !fullRepo || !entry || !summary.headOid) {
      return false;
    }
    openPanel();
    const targetOid = direction === "undo" ? entry.beforeOid : entry.afterOid;
    const verb = direction === "undo" ? "Undoing" : "Redoing";
    updateState({
      status: "PATCHING",
      statusMessage: `\u23F3 ${verb} "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} \u2192 ${targetOid.slice(0, 7)})...`,
      lastErrors: []
    });
    try {
      const res = await requestStep(config, {
        repo: fullRepo,
        branch,
        direction,
        expectedHeadOid: summary.headOid,
        targetOid,
        commitMessage: entry.commitMessage,
        preferredMode: resolveUndoMode(config)
      });
      if (res.status === "UPDATED" && res.newHeadOid) {
        if (direction === "undo") {
          commitUndoTransition(scopeKey, entry.id, res.newHeadOid);
        } else {
          commitRedoTransition(scopeKey, entry.id, res.newHeadOid);
        }
        applyHistoryOidToHud(config, state, res.branch || branch, res.newHeadOid);
        const shortNew = res.newHeadOid.slice(0, 7);
        const modeDetail = res.mode === "revert_commit" ? direction === "undo" ? `via revert commit ${shortNew}` : `via reapply commit ${shortNew}` : `moved ref to ${shortNew}`;
        const icon = direction === "undo" ? "\u21A9" : "\u21AA";
        const pastTense = direction === "undo" ? "Undid" : "Redid";
        updateState({
          status: "COMMITTED",
          headOid: state.headOid,
          targetHeadOid: state.targetHeadOid,
          targetHeadBranch: state.targetHeadBranch,
          retryCount: 0,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: void 0,
          statusMessage: `${icon} ${pastTense} "${entry.commitMessage}" on ${res.branch || branch} (${modeDetail}).`
        });
        return true;
      }
      if (res.status === "NO_CHANGES_NEEDED") {
        updateState({
          status: "IDLE",
          statusMessage: `\u2139\uFE0F Branch "${branch}" is already at ${targetOid.slice(0, 7)}.`
        });
        return true;
      }
      if (res.status === "GIT_CONFLICT") {
        updateState({
          status: "GIT_CONFLICT",
          statusMessage: `\u26A0\uFE0F ${res.errorMessage || `Branch "${branch}" moved externally; ${direction} aborted.`}`
        });
        return false;
      }
      updateState({
        status: "ERROR",
        statusMessage: `\u274C ${direction === "undo" ? "Undo" : "Redo"} failed: ${res.errorMessage || "Unknown worker error."}`
      });
      return false;
    } catch (err) {
      updateState({
        status: "ERROR",
        statusMessage: `\u274C ${direction === "undo" ? "Undo" : "Redo"} error: ${err?.message || String(err)}`
      });
      return false;
    }
  }

  // src/ui/hudCiChecksDom.ts
  function createEl(tag, className, textContent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textContent !== void 0) el.textContent = textContent;
    return el;
  }
  var HUD_CI_CHECKS_STYLES = `
  .hud-ci-checks-slot { display: block; }
  .hud-ci-title-cluster { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .hud-ci-toggle-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 11px; line-height: 1;
    cursor: pointer; padding: 2px 4px; border-radius: 4px;
  }
  .hud-ci-toggle-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-ci-checks-body { display: flex; flex-direction: column; gap: 4px; }
  .hud-ci-checks-body.collapsed { display: none; }
  .hud-ci-secondary-actions {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
  }
  .hud-ci-secondary-right { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
  .hud-ci-checks-toggles { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; }
  .hud-ci-more-btn {
    padding: 1px 6px; font-size: 10px; line-height: 1.3; min-height: 18px; border-radius: 5px;
    white-space: nowrap;
  }
  .hud-ci-more-row {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-left: 2px;
  }
  .hud-ci-more-row.collapsed { display: none; }
  .hud-ci-prettier-select {
    padding: 2px 5px; font-size: 10px; font-weight: 600; border-radius: 5px;
    background: #1e293b; color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
  }
  .hud-ci-repair-btn {
    padding: 4px 8px; font-size: 10.5px; align-self: flex-start;
  }
  .hud-deploy-monitor.warn { border-color: #d97706; background: #362009; }
  .hud-deploy-monitor.warn .hud-deploy-title { color: #fcd34d; }
  .hud-ci-workflow-highlight {
    background: rgba(217, 119, 6, 0.24); color: #fcd34d; border-color: #f59e0b;
    box-shadow: 0 0 10px rgba(245, 158, 11, 0.35);
  }
  .hud-ci-workflow-highlight:hover {
    background: rgba(217, 119, 6, 0.42); color: #fef3c7; border-color: #fbbf24;
  }
`;
  var DEFAULT_CI_MSG = "Select checks (check / test / build / audit / prettier) and click \u25B6\uFE0F Run.";
  function setCiStatusTooltip(ciPill, summary) {
    ciPill.title = summary ? `CI status \u2014 ${summary}` : "CI status";
  }
  function setCiMessage(refs, text) {
    const nextText = text || DEFAULT_CI_MSG;
    const isIdle = !text || nextText === DEFAULT_CI_MSG;
    refs.msgEl.textContent = nextText;
    refs.msgEl.className = isIdle ? "hud-deploy-msg is-idle" : "hud-deploy-msg";
    refs.msgEl.style.display = isIdle ? "none" : "block";
  }
  var WORKFLOW_BTN_BASE_CLASS = "hud-btn hud-btn-secondary hud-deploy-mini-btn";
  function buildHudCiChecksDom(slot, config) {
    const card = createEl("div", "hud-deploy-monitor idle");
    const topRow = createEl("div", "hud-deploy-header");
    const titleCluster = createEl("div", "hud-ci-title-cluster");
    const titleEl = createEl("span", "hud-deploy-title", "\u{1F9EA} CI");
    titleEl.title = "GitHub Actions Quality Checks: dispatch or inspect CI workflows for the active branch";
    const controls = createEl("div", "hud-deploy-controls");
    const ciPill = createEl("span", "hud-deploy-pill idle", "CI: idle");
    setCiStatusTooltip(ciPill, DEFAULT_CI_MSG);
    const makeActionBtn = (className, label, title, ariaLabel) => {
      const btn = createEl("button", className, label);
      btn.type = "button";
      btn.title = title;
      if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
      return btn;
    };
    const toggleBtn = makeActionBtn(
      "hud-ci-toggle-btn",
      "\u25B8",
      "Expand or collapse CI checks options",
      "Toggle CI checks details"
    );
    const runBtn = makeActionBtn(
      "hud-btn hud-btn-primary hud-deploy-mini-btn",
      "\u25B6\uFE0F Run",
      "Trigger selected GitHub Actions checks (workflow_dispatch)",
      "Run selected GitHub Actions checks"
    );
    const checkBtn = makeActionBtn(
      WORKFLOW_BTN_BASE_CLASS,
      "\u21BB",
      "Refresh latest GitHub Actions check status",
      "Refresh GitHub Actions status"
    );
    const openRunBtn = makeActionBtn(WORKFLOW_BTN_BASE_CLASS, "Logs \u2197", "Open GitHub Actions workflow run in browser");
    openRunBtn.style.display = "none";
    const templateBtn = makeActionBtn(
      WORKFLOW_BTN_BASE_CLASS,
      "\u{1F4CB} +Workflow",
      "Queue .github/workflows/bridge-checks.yml patch for this repository",
      "Add bridge-checks workflow template to patch queue"
    );
    const infoBtn = makeActionBtn("hud-info-sign", "i", DEFAULT_CI_MSG, DEFAULT_CI_MSG);
    titleCluster.append(toggleBtn, titleEl, infoBtn);
    controls.append(ciPill, runBtn, checkBtn);
    topRow.append(titleCluster, controls);
    const togglesRow = createEl("div", "hud-ci-checks-toggles");
    const makeCheckboxToggle = (labelText, tooltip, initial) => {
      const label = createEl("label", "hud-inline-check");
      label.title = tooltip;
      const input = createEl("input");
      input.type = "checkbox";
      input.checked = initial;
      input.setAttribute("aria-label", labelText);
      label.append(input, createEl("span", void 0, labelText));
      return { label, input };
    };
    const { label: checkLabel, input: runCheckInput } = makeCheckboxToggle(
      "check",
      "Run static checks / typecheck / lint (Node, Python, Go, Rust)",
      config.ciRunCheck !== false
    );
    const { label: testLabel, input: runTestInput } = makeCheckboxToggle(
      "test",
      "Run unit / regression tests (Node, Python, Go, Rust)",
      config.ciRunTest !== false
    );
    const { label: buildLabel, input: runBuildInput } = makeCheckboxToggle(
      "build",
      "Run optional build / compile check (Node, Python, Go, Rust)",
      config.ciRunBuild === true
    );
    const { label: auditLabel, input: runAuditInput } = makeCheckboxToggle(
      "audit",
      "Run optional secret scan and dependency audit",
      config.ciRunAudit === true
    );
    const { label: pluginsLabel, input: prettierPluginsInput } = makeCheckboxToggle(
      "+plugins",
      "Enable optional Prettier plugins (Shell/PHP/XML/Java) when matching files exist",
      config.ciPrettierPlugins === true
    );
    const { label: autoLabel, input: autoTriggerInput } = makeCheckboxToggle(
      "Auto on Apply",
      "Automatically trigger selected checks after Apply / Apply All commits",
      config.ciAutoTriggerOnCommit === true
    );
    const prettierSelect = createEl("select", "hud-ci-prettier-select");
    prettierSelect.title = "Prettier mode: Off, Check (--check), or Write & Auto-Commit (--write)";
    prettierSelect.setAttribute("aria-label", "Prettier check mode");
    const prettierOptions = [
      { value: "off", label: "Prettier: Off" },
      { value: "check", label: "Prettier: Check" },
      { value: "write", label: "Prettier: Write" }
    ];
    for (const opt of prettierOptions) {
      const optEl = createEl("option", void 0, opt.label);
      optEl.value = opt.value;
      prettierSelect.appendChild(optEl);
    }
    prettierSelect.value = config.ciPrettierMode === "check" || config.ciPrettierMode === "write" ? config.ciPrettierMode : "off";
    const moreBtn = makeActionBtn(
      "hud-btn hud-btn-secondary hud-ci-more-btn",
      "More \u25B8",
      "Show or hide optional build & audit checks",
      "Toggle optional build and audit checks"
    );
    moreBtn.setAttribute("aria-expanded", "false");
    togglesRow.append(checkLabel, testLabel, prettierSelect, pluginsLabel, moreBtn);
    const moreRow = createEl("div", "hud-ci-more-row collapsed");
    moreRow.style.display = "none";
    moreRow.append(buildLabel, auditLabel);
    let moreOpen = false;
    const syncControlVisibility = () => {
      const prettierActive = prettierSelect.value === "check" || prettierSelect.value === "write";
      pluginsLabel.style.display = prettierActive ? "inline-flex" : "none";
      const activeMoreCount = (runBuildInput.checked ? 1 : 0) + (runAuditInput.checked ? 1 : 0);
      const arrow = moreOpen ? "\u25BE" : "\u25B8";
      moreBtn.textContent = activeMoreCount > 0 ? `More (${activeMoreCount}) ${arrow}` : `More ${arrow}`;
      moreBtn.setAttribute("aria-expanded", String(moreOpen));
      moreRow.className = moreOpen ? "hud-ci-more-row" : "hud-ci-more-row collapsed";
      moreRow.style.display = moreOpen ? "flex" : "none";
    };
    moreBtn.onclick = () => {
      moreOpen = !moreOpen;
      syncControlVisibility();
    };
    syncControlVisibility();
    const secondaryRow = createEl("div", "hud-ci-secondary-actions");
    const secondaryRight = createEl("div", "hud-ci-secondary-right");
    secondaryRight.append(openRunBtn, templateBtn);
    secondaryRow.append(autoLabel, secondaryRight);
    const msgEl = createEl("div", "hud-deploy-msg is-idle", DEFAULT_CI_MSG);
    msgEl.style.display = "none";
    const repairBtn = makeActionBtn(
      "hud-btn hud-btn-primary hud-ci-repair-btn",
      "\u{1F527} Send CI Failure to Chat",
      "Insert #solve CI failure repair prompt into chat composer (manual send)"
    );
    repairBtn.style.display = "none";
    const bodyEl = createEl("div", "hud-ci-checks-body collapsed");
    bodyEl.append(togglesRow, moreRow, secondaryRow, msgEl, repairBtn);
    card.append(topRow, bodyEl);
    slot.textContent = "";
    slot.appendChild(card);
    return {
      card,
      titleEl,
      infoBtn,
      ciPill,
      toggleBtn,
      runBtn,
      checkBtn,
      openRunBtn,
      templateBtn,
      moreBtn,
      moreRow,
      pluginsLabel,
      syncControlVisibility,
      runCheckInput,
      runTestInput,
      runBuildInput,
      runAuditInput,
      prettierPluginsInput,
      autoTriggerInput,
      prettierSelect,
      msgEl,
      repairBtn,
      bodyEl
    };
  }
  function bindCiCheckConfigInputs(refs, config) {
    refs.runCheckInput.onchange = () => {
      config.ciRunCheck = saveHudConfig({ ciRunCheck: refs.runCheckInput.checked }).ciRunCheck;
    };
    refs.runTestInput.onchange = () => {
      config.ciRunTest = saveHudConfig({ ciRunTest: refs.runTestInput.checked }).ciRunTest;
    };
    refs.runBuildInput.onchange = () => {
      config.ciRunBuild = saveHudConfig({ ciRunBuild: refs.runBuildInput.checked }).ciRunBuild;
      refs.syncControlVisibility();
    };
    refs.runAuditInput.onchange = () => {
      config.ciRunAudit = saveHudConfig({ ciRunAudit: refs.runAuditInput.checked }).ciRunAudit;
      refs.syncControlVisibility();
    };
    refs.prettierSelect.onchange = () => {
      const val = refs.prettierSelect.value === "check" || refs.prettierSelect.value === "write" ? refs.prettierSelect.value : "off";
      config.ciPrettierMode = saveHudConfig({ ciPrettierMode: val }).ciPrettierMode;
      refs.syncControlVisibility();
    };
    refs.prettierPluginsInput.onchange = () => {
      config.ciPrettierPlugins = saveHudConfig({
        ciPrettierPlugins: refs.prettierPluginsInput.checked
      }).ciPrettierPlugins;
    };
    refs.autoTriggerInput.onchange = () => {
      config.ciAutoTriggerOnCommit = saveHudConfig({
        ciAutoTriggerOnCommit: refs.autoTriggerInput.checked
      }).ciAutoTriggerOnCommit;
    };
  }
  function resolveCiBranchPair(dom, config) {
    return {
      baseBranch: ((dom.branchInput?.value ?? config.branch) || "main").trim().replace(/^refs\/heads\//, "") || "main",
      targetBranch: ((dom.targetBranchInput?.value ?? config.targetBranch) || "").trim().replace(/^refs\/heads\//, "")
    };
  }
  function resolveCiActiveBranch(dom, config) {
    const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
    return targetBranch || baseBranch;
  }
  function resolveCiKnownBranchOid(dom, config, state, branch) {
    const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
    if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
      return state.targetHeadBranch === targetBranch ? state.targetHeadOid : "";
    }
    return branch === baseBranch ? state.headOid || "" : "";
  }
  function resolveCiActiveRepo(dom, config) {
    return formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
  }
  function setCiWorkflowHighlight(templateBtn, highlighted) {
    templateBtn.className = highlighted ? `${WORKFLOW_BTN_BASE_CLASS} hud-ci-workflow-highlight` : WORKFLOW_BTN_BASE_CLASS;
  }
  function setCiRunLinkButton(openRunBtn, run) {
    const safeUrl = run?.htmlUrl && isSafeGithubRunUrl(run.htmlUrl) ? run.htmlUrl : "";
    openRunBtn.style.display = safeUrl ? "inline-flex" : "none";
    return safeUrl;
  }
  function applyCiCardPhaseStyle(card, titleEl, phase, polling, pollCount, maxPolls) {
    const mapped = phase === "running" ? "watching" : phase === "passed" ? "ready" : phase === "failed" ? "failed" : phase === "warn" ? "warn" : "idle";
    card.className = `hud-deploy-monitor ${mapped}`;
    titleEl.textContent = polling ? `\u{1F9EA} CI (${pollCount}/${maxPolls})` : "\u{1F9EA} CI";
  }
  function applyCiExpandedState(bodyEl, toggleBtn, expanded) {
    bodyEl.className = expanded ? "hud-ci-checks-body" : "hud-ci-checks-body collapsed";
    toggleBtn.textContent = expanded ? "\u25BE" : "\u25B8";
    toggleBtn.setAttribute("aria-expanded", String(expanded));
  }
  function buildCiDispatchChecks(config) {
    return {
      runCheck: config.ciRunCheck !== false,
      runTest: config.ciRunTest !== false,
      prettierMode: config.ciPrettierMode ?? "off",
      runBuild: config.ciRunBuild === true,
      runAudit: config.ciRunAudit === true,
      prettierPlugins: config.ciPrettierPlugins === true
    };
  }
  function syncCiBranchOidIfMoved(dom, config, state, updateState, branch, newOid, previousOid, commitMessage) {
    const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
    if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
      setTargetHeadOid(config, state, targetBranch, newOid);
    } else if (branch === baseBranch) {
      setSourceHeadOid(config, state, newOid);
      if (dom.oidBadge) dom.oidBadge.textContent = newOid;
    }
    const effectiveMessage = commitMessage ?? (config.ciPrettierMode === "write" ? "style: prettier auto-format (CI)" : void 0);
    if (effectiveMessage) {
      const scopeKey = buildHistoryScopeKey(resolveCiActiveRepo(dom, config), branch);
      syncExternalCommitInHistory(scopeKey, {
        previousOid,
        newOid,
        commitMessage: effectiveMessage
      });
    }
    syncHistoryButtons(dom, config, state);
    updateState({});
  }
  function resetCiIdleUi(refs, maxPolls, reason) {
    refs.openRunBtn.style.display = "none";
    refs.repairBtn.style.display = "none";
    setCiWorkflowHighlight(refs.templateBtn, false);
    refs.runBtn.disabled = false;
    refs.checkBtn.disabled = false;
    refs.ciPill.className = "hud-deploy-pill idle";
    refs.ciPill.textContent = "CI: idle";
    const nextMsg = reason || DEFAULT_CI_MSG;
    setCiMessage(refs, nextMsg);
    setCiStatusTooltip(refs.ciPill, nextMsg);
    applyCiCardPhaseStyle(refs.card, refs.titleEl, "idle", false, 0, maxPolls);
  }

  // src/ui/hudDiffStyles.ts
  var HUD_DIFF_VIEW_STYLES = `
  .hud-queue-title-left {
    display: inline-flex; align-items: center; gap: 8px; min-width: 0;
  }
  .hud-export-queue-btn {
    padding: 2px 8px; font-size: 10px; line-height: 1.3; white-space: nowrap; flex-shrink: 0;
  }
  .hud-export-queue-btn.active {
    border-color: #38bdf8; color: #7dd3fc; background: rgba(14, 116, 144, 0.28);
  }
  .hud-patch-queue.has-expanded-diff {
    max-height: none;
  }
  .hud-patch-item {
    background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 6px 10px;
    display: flex; flex-direction: column; align-items: stretch; font-size: 11px; gap: 6px;
  }
  .hud-patch-item-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;
  }
  .hud-patch-item-actions {
    display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; flex-shrink: 0;
  }
  .hud-item-mini-btn {
    padding: 3px 6px; font-size: 10px; white-space: nowrap; flex-shrink: 0;
  }
  .hud-item-mini-btn.active {
    border-color: #38bdf8; color: #7dd3fc; background: rgba(14, 116, 144, 0.28);
  }
  .hud-patch-delta-line {
    display: flex; align-items: center; gap: 4px; font-size: 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .hud-delta-add { color: #6ee7b7; }
  .hud-delta-del { color: #fca5a5; }
  .hud-diff-drawer {
    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
    padding: 8px; display: flex; flex-direction: column; gap: 8px;
  }
  .hud-diff-batch-card {
    background: #0f172a; border: 1px solid #38bdf8; border-radius: 6px;
    padding: 8px; display: flex; flex-direction: column; gap: 8px;
  }
  .hud-diff-toolbar {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
  }
  .hud-diff-seg-group {
    display: inline-flex; align-items: center; border: 1px solid #334155; border-radius: 6px;
    background: #182234; padding: 2px; gap: 2px;
  }
  .hud-diff-seg-btn {
    background: transparent; border: none; border-radius: 4px; color: #94a3b8;
    font-size: 10px; font-weight: 600; padding: 3px 8px; cursor: pointer; white-space: nowrap;
  }
  .hud-diff-seg-btn.active {
    background: #0284c7; color: #ffffff;
  }
  .hud-diff-tool-actions {
    display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap;
  }
  .hud-diff-tool-btn {
    padding: 3px 7px; font-size: 10px; white-space: nowrap;
  }
  .hud-diff-summary-line {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #94a3b8;
  }
  .hud-diff-files-list {
    display: flex; flex-direction: column; gap: 6px; max-height: 230px; overflow-y: auto;
  }
  .hud-diff-file-block {
    border: 1px solid #334155; border-radius: 6px; background: #0b1220; overflow: hidden;
  }
  .hud-diff-file-header {
    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    background: #182234; border: none; border-bottom: 1px solid #334155;
    padding: 5px 8px; cursor: pointer; color: #e2e8f0; text-align: left; font-size: 10px;
  }
  .hud-diff-file-header[aria-expanded="false"] {
    border-bottom: none;
  }
  .hud-diff-file-left {
    display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
  }
  .hud-diff-action-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9px; font-weight: 700; letter-spacing: 0.4px; flex-shrink: 0;
  }
  .hud-diff-action-tag.create { color: #6ee7b7; }
  .hud-diff-action-tag.modify { color: #7dd3fc; }
  .hud-diff-action-tag.delete { color: #fca5a5; }
  .hud-diff-file-path {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    color: #e2e8f0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  }
  .hud-diff-file-right {
    display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px;
  }
  .hud-diff-source-tag {
    color: #64748b;
  }
  .hud-diff-meta-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9px; font-weight: 600; padding: 1px 5px; border-radius: 4px;
    border: 1px solid #334155; white-space: nowrap;
  }
  .hud-diff-meta-tag.eol {
    color: #7dd3fc; border-color: rgba(56, 189, 248, 0.45); background: rgba(14, 116, 144, 0.22);
  }
  .hud-diff-meta-tag.truncated {
    color: #fcd34d; border-color: rgba(245, 158, 11, 0.45); background: rgba(180, 83, 9, 0.22);
  }
  .hud-diff-code {
    margin: 0; padding: 4px 0; overflow-x: auto; max-height: 170px; overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; line-height: 1.45;
  }
  .hud-diff-line {
    display: grid; grid-template-columns: 28px 28px minmax(0, 1fr); gap: 6px;
    padding: 0 8px; white-space: pre;
  }
  .hud-diff-line.add { background: rgba(16, 185, 129, 0.14); color: #a7f3d0; }
  .hud-diff-line.del { background: rgba(239, 68, 68, 0.14); color: #fecaca; }
  .hud-diff-line.context { color: #cbd5e1; }
  .hud-diff-line.hunk {
    background: rgba(56, 189, 248, 0.08); color: #7dd3fc;
    grid-template-columns: minmax(0, 1fr); padding: 2px 8px;
  }
  .hud-diff-line.meta {
    color: #94a3b8; grid-template-columns: minmax(0, 1fr); padding: 1px 8px;
  }
  .hud-diff-line.meta.eol {
    background: rgba(14, 116, 144, 0.18); color: #7dd3fc; padding: 2px 8px;
  }
  .hud-diff-line.meta.truncated {
    background: rgba(180, 83, 9, 0.18); color: #fcd34d; padding: 2px 8px;
  }
  .hud-diff-ln {
    color: #64748b; text-align: right; user-select: none;
  }
  .hud-diff-json-pre {
    margin: 0; padding: 8px; border: 1px solid #334155; border-radius: 6px; background: #0b1220;
    color: #e2e8f0; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10px; line-height: 1.45; max-height: 220px; overflow: auto; white-space: pre;
  }
  .hud-check-diff-wrap {
    margin-top: 8px; border-top: 1px solid rgba(148, 163, 184, 0.25); padding-top: 8px;
    display: flex; flex-direction: column; gap: 6px;
  }
  .hud-check-diff-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  .hud-diff-collapse-toggle {
    background: transparent; border: none; padding: 0; color: #e2e8f0; cursor: pointer;
    font-size: 11px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px;
  }
  .hud-diff-collapse-meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #cbd5e1;
  }
`;

  // src/ui/hudMergeConfirm.ts
  function createEl2(tag, className, textContent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textContent !== void 0) el.textContent = textContent;
    return el;
  }
  var HUD_BRANCH_AND_MERGE_STYLES = `
  .hud-branch-grid {
    display: grid; grid-template-columns: minmax(0, 0.62fr) minmax(0, 1.38fr); gap: 10px; align-items: start;
  }
  .hud-target-branch-combo {
    display: flex; align-items: stretch; gap: 4px; width: 100%; min-width: 0;
  }
  .hud-target-branch-combo .hud-input { flex: 1; min-width: 0; padding: 7px 8px; }
  .hud-target-clear-btn,
  .hud-target-adopt-btn {
    flex: 0 0 auto; padding: 0; font-size: 13px; line-height: 1; font-weight: 700;
    border-radius: 6px; color: #94a3b8; background: #1e293b; border: 1px solid #334155;
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    transition: background 0.18s, color 0.18s, border-color 0.18s, opacity 0.18s;
  }
  .hud-target-clear-btn { width: 22px; }
  .hud-target-adopt-btn { width: 24px; color: #cbd5e1; }
  .hud-target-clear-btn:hover:not(:disabled),
  .hud-target-adopt-btn:hover:not(:disabled) {
    background: #334155; color: #ffffff; border-color: #475569;
  }
  .hud-target-clear-btn:disabled,
  .hud-target-adopt-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .hud-merge-btn {
    flex: 0 0 auto; width: 28px; min-width: 28px; padding: 0; font-size: 13px; line-height: 1;
    white-space: nowrap; background: rgba(2, 132, 199, 0.24); color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.55); border-radius: 7px;
  }
  .hud-merge-btn:hover:not(:disabled) {
    background: #0284c7; color: #ffffff; border-color: #38bdf8;
    box-shadow: 0 2px 10px rgba(56, 189, 248, 0.35);
  }
  .hud-merge-btn.confirm-open:not(:disabled) {
    background: #0284c7; color: #ffffff; border-color: #7dd3fc;
    box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.28);
  }
  .hud-merge-btn:disabled {
    background: #1e293b; color: #64748b; border-color: #334155; opacity: 0.45; box-shadow: none;
  }
  .hud-merge-bump-select {
    flex: 0 0 auto; width: 58px; max-width: 62px; min-width: 0; padding: 5px 2px;
    font-size: 10.5px; font-weight: 600; border-radius: 7px; background: #1e293b;
    color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
    transition: border-color 0.2s, opacity 0.2s;
  }
  .hud-merge-bump-select:focus {
    border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2);
  }
  .hud-merge-bump-select:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-merge-confirm-bar {
    display: none; flex-direction: column; gap: 6px; padding: 8px 10px;
    border-radius: 8px; background: #172033; border: 1px solid rgba(245, 158, 11, 0.55);
    color: #e2e8f0; font-size: 11px; line-height: 1.35;
  }
  .hud-merge-confirm-bar.open { display: flex; }
  .hud-merge-confirm-summary {
    font-weight: 700; color: #f8fafc; word-break: break-word;
  }
  .hud-merge-confirm-option {
    display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
    font-size: 11px; font-weight: 600; color: #cbd5e1; user-select: none;
  }
  .hud-merge-confirm-option input { margin: 0; cursor: pointer; }
  .hud-merge-confirm-warn {
    font-size: 10.5px; color: #fcd34d; background: rgba(120, 53, 15, 0.55);
    border: 1px solid rgba(217, 119, 6, 0.55); border-radius: 6px; padding: 5px 8px;
  }
  .hud-merge-confirm-warn.safe {
    color: #7dd3fc; background: rgba(12, 74, 110, 0.45);
    border-color: rgba(2, 132, 199, 0.55);
  }
  .hud-merge-confirm-actions {
    display: flex; align-items: center; justify-content: flex-end; gap: 6px;
  }
  .hud-merge-confirm-exec-btn,
  .hud-merge-confirm-cancel-btn {
    padding: 4px 10px; font-size: 11px;
  }
`;
  var VALID_BUMP_VALUES = ["auto", "patch", "minor", "major", "none"];
  var BUMP_LABELS = {
    auto: "Auto",
    patch: "Patch",
    minor: "Minor",
    major: "Major",
    none: "No Bump"
  };
  function normalizeBranchForMergeUi(value) {
    return (value || "").trim().replace(/^refs\/heads\//, "").trim();
  }
  function normalizeMergeBumpSelection(value) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    return VALID_BUMP_VALUES.includes(normalized) ? normalized : "auto";
  }
  function formatMergeBumpLabel(bump) {
    return BUMP_LABELS[normalizeMergeBumpSelection(bump)];
  }
  function isMergeButtonEnabled(config, status) {
    if (status === "MIXING" || status === "PATCHING") {
      return false;
    }
    const base = normalizeBranchForMergeUi(config.branch);
    const target = normalizeBranchForMergeUi(config.targetBranch);
    return Boolean(base && target && target !== base);
  }
  function isAdoptTargetButtonEnabled(config, status) {
    if (status === "MIXING" || status === "PATCHING") {
      return false;
    }
    const base = normalizeBranchForMergeUi(config.branch);
    const target = normalizeBranchForMergeUi(config.targetBranch);
    return Boolean(target && target !== base);
  }
  function buildMergeButtonTooltip(params) {
    const { baseBranch, targetBranch, bump, isBusy } = params;
    if (isBusy) {
      return "Busy \u2014 wait for current operation to finish";
    }
    if (!targetBranch) {
      return "Set a Target Branch different from Branch to Squash & Merge";
    }
    if (!baseBranch) {
      return "Set a Base Branch different from Target Branch to Squash & Merge";
    }
    if (targetBranch === baseBranch) {
      return `Target Branch "${targetBranch}" matches Branch "${baseBranch}" \u2014 set a different Target Branch to Squash & Merge`;
    }
    const bumpLabel = formatMergeBumpLabel(bump);
    return `Squash & Merge "${targetBranch}" \u2192 "${baseBranch}" (${bumpLabel}) \u2014 opens confirmation (deletes Target Branch on GitHub by default)`;
  }
  function buildAdoptTargetTooltip(params) {
    const { baseBranch, targetBranch, isBusy } = params;
    if (isBusy) {
      return "Busy \u2014 wait for current operation to finish";
    }
    if (!targetBranch) {
      return "Set a Target Branch first to adopt it as active Branch";
    }
    if (targetBranch === baseBranch) {
      return `Branch is already "${baseBranch}"`;
    }
    return `Adopt Target Branch "${targetBranch}" as active Branch${baseBranch ? ` (replaces "${baseBranch}")` : ""}`;
  }
  function buildMergeConfirmSummaryText(targetBranch, baseBranch, bump) {
    return `\u{1F500} Squash & Merge "${targetBranch}" \u2192 "${baseBranch}" \xB7 Bump: ${formatMergeBumpLabel(bump)}`;
  }
  function buildMergeConfirmWarningText(targetBranch, deleteBranch) {
    return deleteBranch ? `\u26A0\uFE0F Target Branch "${targetBranch}" will be deleted on GitHub after merge.` : `\u2139\uFE0F Target Branch "${targetBranch}" will be kept on GitHub after merge.`;
  }
  function buildMergeConfirmScopeKey(repo, baseBranch, targetBranch) {
    return `${repo.trim().toLowerCase()}|${normalizeBranchForMergeUi(baseBranch)}|${normalizeBranchForMergeUi(targetBranch)}`;
  }
  function buildHudMergeConfirmBar() {
    const mergeConfirmBar = createEl2("div", "hud-merge-confirm-bar");
    mergeConfirmBar.setAttribute("role", "region");
    mergeConfirmBar.setAttribute("aria-label", "Confirm Squash and Merge");
    mergeConfirmBar.style.display = "none";
    const mergeConfirmSummary = createEl2("div", "hud-merge-confirm-summary", "");
    const optionLabel = createEl2("label", "hud-merge-confirm-option");
    const mergeDeleteBranchCheck = createEl2("input");
    mergeDeleteBranchCheck.type = "checkbox";
    mergeDeleteBranchCheck.checked = true;
    optionLabel.appendChild(mergeDeleteBranchCheck);
    optionLabel.appendChild(createEl2("span", void 0, "Delete Target Branch after merge"));
    const mergeConfirmWarning = createEl2("div", "hud-merge-confirm-warn", "");
    const actionsRow = createEl2("div", "hud-merge-confirm-actions");
    const mergeConfirmCancelBtn = createEl2("button", "hud-btn hud-btn-secondary hud-merge-confirm-cancel-btn", "Cancel");
    mergeConfirmCancelBtn.type = "button";
    mergeConfirmCancelBtn.title = "Cancel merge confirmation (Esc)";
    const mergeConfirmExecBtn = createEl2(
      "button",
      "hud-btn hud-btn-primary hud-merge-confirm-exec-btn",
      "\u{1F500} Confirm Merge"
    );
    mergeConfirmExecBtn.type = "button";
    mergeConfirmExecBtn.title = "Execute Squash & Merge via Edge Worker";
    actionsRow.appendChild(mergeConfirmCancelBtn);
    actionsRow.appendChild(mergeConfirmExecBtn);
    mergeConfirmBar.appendChild(mergeConfirmSummary);
    mergeConfirmBar.appendChild(optionLabel);
    mergeConfirmBar.appendChild(mergeConfirmWarning);
    mergeConfirmBar.appendChild(actionsRow);
    return {
      mergeConfirmBar,
      mergeConfirmSummary,
      mergeDeleteBranchCheck,
      mergeConfirmWarning,
      mergeConfirmExecBtn,
      mergeConfirmCancelBtn
    };
  }
  var activeDocumentConfirmEscapeHandler = null;
  function dismissMergeConfirmBarDom(dom) {
    const bar = dom.mergeConfirmBar;
    if (!bar) return;
    bar.style.display = "none";
    bar.classList?.remove("open");
    bar.removeAttribute?.("data-confirm-scope");
    dom.mergeBranchBtn?.classList?.remove("confirm-open");
    dom.mergeBranchBtn?.setAttribute?.("aria-expanded", "false");
  }
  function createHudMergeConfirmController(deps) {
    const { dom, onConfirm } = deps;
    let pending = null;
    const isOpen = () => Boolean(pending && dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== "none");
    const syncWarningUi = () => {
      if (!pending || !dom.mergeConfirmWarning || !dom.mergeDeleteBranchCheck) return;
      const willDelete = dom.mergeDeleteBranchCheck.checked !== false;
      dom.mergeConfirmWarning.textContent = buildMergeConfirmWarningText(pending.targetBranch, willDelete);
      dom.mergeConfirmWarning.className = willDelete ? "hud-merge-confirm-warn" : "hud-merge-confirm-warn safe";
    };
    const dismiss = () => {
      pending = null;
      dismissMergeConfirmBarDom(dom);
    };
    const open = (params) => {
      if (!dom.mergeConfirmBar) return;
      pending = { ...params };
      if (dom.mergeDeleteBranchCheck) {
        dom.mergeDeleteBranchCheck.checked = true;
      }
      if (dom.mergeConfirmSummary) {
        dom.mergeConfirmSummary.textContent = buildMergeConfirmSummaryText(
          params.targetBranch,
          params.baseBranch,
          params.bump
        );
      }
      syncWarningUi();
      dom.mergeConfirmBar.setAttribute?.(
        "data-confirm-scope",
        buildMergeConfirmScopeKey(params.repo, params.baseBranch, params.targetBranch)
      );
      dom.mergeConfirmBar.classList?.add("open");
      dom.mergeConfirmBar.style.display = "flex";
      dom.mergeBranchBtn?.classList?.add("confirm-open");
      dom.mergeBranchBtn?.setAttribute?.("aria-expanded", "true");
    };
    const updateBump = (bump) => {
      if (!pending || !isOpen()) return;
      pending.bump = bump;
      if (dom.mergeConfirmSummary) {
        dom.mergeConfirmSummary.textContent = buildMergeConfirmSummaryText(
          pending.targetBranch,
          pending.baseBranch,
          bump
        );
      }
    };
    if (dom.mergeDeleteBranchCheck) {
      const onCheckChange = () => syncWarningUi();
      dom.mergeDeleteBranchCheck.onchange = onCheckChange;
      dom.mergeDeleteBranchCheck.addEventListener?.("change", onCheckChange);
    }
    if (dom.mergeConfirmCancelBtn) {
      dom.mergeConfirmCancelBtn.onclick = () => {
        dismiss();
      };
    }
    if (dom.mergeConfirmExecBtn) {
      dom.mergeConfirmExecBtn.onclick = async () => {
        if (!isOpen() || !pending) return;
        const snapshot = {
          ...pending,
          deleteBranch: dom.mergeDeleteBranchCheck ? dom.mergeDeleteBranchCheck.checked !== false : true
        };
        dismiss();
        await onConfirm(snapshot);
      };
    }
    if (activeDocumentConfirmEscapeHandler && typeof document !== "undefined" && document.removeEventListener) {
      document.removeEventListener("keydown", activeDocumentConfirmEscapeHandler);
      activeDocumentConfirmEscapeHandler = null;
    }
    const handleEscape = (event) => {
      if (event.key !== "Escape") return;
      if (!isOpen()) return;
      event.stopPropagation?.();
      dismiss();
    };
    dom.shadowRoot?.addEventListener?.("keydown", handleEscape);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      activeDocumentConfirmEscapeHandler = handleEscape;
      document.addEventListener("keydown", handleEscape);
    }
    return {
      isOpen,
      open,
      dismiss,
      updateBump
    };
  }

  // src/services/repoHistory.ts
  var HISTORY_KEY = "repo_history_v1";
  var LEGACY_ACCOUNT1_HISTORY_KEY = "repo_history_v1_account1";
  var MAX_ENTRIES = 4;
  function normalizeEntry(entry) {
    const cleanedRepo = sanitizeRepo(entry.repo || "");
    const slashIdx = cleanedRepo.indexOf("/");
    const derivedOwner = slashIdx > 0 ? cleanedRepo.slice(0, slashIdx).trim() : "";
    const pureRepo = slashIdx > 0 ? cleanedRepo.slice(slashIdx + 1).trim() : cleanedRepo;
    return {
      owner: (entry.owner || "").trim() || derivedOwner,
      repo: pureRepo,
      branch: (entry.branch || "").trim(),
      targetBranch: (entry.targetBranch || "").trim() || void 0
    };
  }
  function repoKey(e) {
    const n = normalizeEntry(e);
    return `${n.owner.toLowerCase()}|||${n.repo.toLowerCase()}`;
  }
  function loadRepoHistory() {
    try {
      const raw = getStoredValue(HISTORY_KEY, "") || getStoredValue(LEGACY_ACCOUNT1_HISTORY_KEY, "");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out = [];
      const seen = /* @__PURE__ */ new Set();
      for (const p of parsed) {
        if (!p) continue;
        const n = normalizeEntry(p);
        if (!n.repo) continue;
        const key = repoKey(n);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(n);
      }
      return out.slice(0, MAX_ENTRIES);
    } catch {
      return [];
    }
  }
  function saveRepoHistory(entries) {
    try {
      const cleaned = entries.map(normalizeEntry).filter((e) => e.repo).slice(0, MAX_ENTRIES);
      setStoredValue(HISTORY_KEY, JSON.stringify(cleaned));
    } catch {
    }
  }
  function pushRepoHistory(entry) {
    const n = normalizeEntry(entry);
    if (!n.repo) return loadRepoHistory();
    const current = loadRepoHistory();
    const key = repoKey(n);
    const filtered = current.filter((e) => repoKey(e) !== key);
    const next = [n, ...filtered].slice(0, MAX_ENTRIES);
    saveRepoHistory(next);
    return next;
  }
  function recordFromConfig(cfg) {
    return pushRepoHistory({
      owner: cfg.owner || "",
      repo: cfg.repo || "",
      branch: cfg.branch || "",
      targetBranch: cfg.targetBranch || ""
    });
  }

  // src/services/chatRepoContextDom.ts
  var DEFAULT_MAX_DOM_CHARS = 12e4;
  var EXCLUDED_TAG_NAMES = /* @__PURE__ */ new Set([
    "NAV",
    "ASIDE",
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "PRE",
    "CODE-BLOCK",
    "MS-CODE-BLOCK",
    "TEXTAREA",
    "INPUT",
    "SVG",
    "CANVAS",
    "IFRAME",
    "MS-CODE-EDITOR",
    "MS-FILE-VIEWER",
    "MS-DIFF-VIEWER",
    "MS-FILE-TREE",
    "MS-APP-PREVIEW",
    "MS-CONSOLE-PANEL"
  ]);
  var EXCLUDED_CLASS_NAMES = /* @__PURE__ */ new Set(["monaco-editor", "cm-editor", "code-block", "code-container"]);
  var SPECIFIC_CONVERSATION_SELECTOR = [
    "chat-window",
    "infinite-scroller",
    "user-query",
    "model-response",
    "message-content",
    "[data-message-author-role]",
    "ms-chat-session",
    "ms-chat-turn",
    "ms-prompt-renderer",
    ".chat-session-content",
    ".turn-content",
    "ms-system-instructions"
  ].join(", ");
  var FALLBACK_CONVERSATION_SELECTOR = "main";
  function isExcludedElement(node) {
    if (!node || typeof node !== "object") return false;
    const el = node;
    if (el.id === "gemini-edge-hud-root") return true;
    if (typeof el.tagName === "string" && EXCLUDED_TAG_NAMES.has(el.tagName.toUpperCase())) return true;
    const classStr = `${typeof el.className === "string" ? el.className : ""} ${typeof el.getAttribute === "function" ? el.getAttribute("class") || "" : ""}`.trim();
    if (classStr && classStr.split(/\s+/).some((cls) => EXCLUDED_CLASS_NAMES.has(cls.toLowerCase()))) return true;
    if (typeof el.getAttribute === "function") {
      const role = (el.getAttribute("role") || "").trim().toLowerCase();
      if (role === "navigation" || role === "code" || role === "textbox") return true;
      const contentEditable = (el.getAttribute("contenteditable") || "").trim().toLowerCase();
      if (contentEditable === "true" || contentEditable === "plaintext-only") return true;
      if ((el.getAttribute("aria-label") || "").toLowerCase().includes("sidebar")) return true;
    }
    return false;
  }
  function appendText(raw, chunks, state) {
    if (!raw || state.len >= state.max) return;
    const remaining = state.max - state.len;
    const prefix = chunks.length > 0 ? "\n" : "";
    if (remaining <= prefix.length) {
      state.len = state.max;
      return;
    }
    const slice = raw.slice(0, remaining - prefix.length);
    if (prefix) chunks.push(prefix);
    chunks.push(slice);
    state.len += prefix.length + slice.length;
  }
  function collectNodeText(node, chunks, state) {
    if (!node || state.len >= state.max) return;
    if (typeof node === "string") {
      appendText(node, chunks, state);
      return;
    }
    const el = node;
    if (el.nodeType === 3) {
      if (el.nodeValue) appendText(el.nodeValue, chunks, state);
      return;
    }
    if (isExcludedElement(el)) return;
    const kids = el.childNodes?.length ? el.childNodes : el.children?.length ? el.children : null;
    if (kids) {
      if (typeof el.nodeType !== "number" && el.textContent) appendText(el.textContent, chunks, state);
      for (let i = 0; i < kids.length && state.len < state.max; i++) collectNodeText(kids[i], chunks, state);
      return;
    }
    if (el.textContent) appendText(el.textContent, chunks, state);
  }
  function collectConversationTextFromDom(root, maxChars = DEFAULT_MAX_DOM_CHARS) {
    const safeMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_DOM_CHARS;
    const searchRoot = root ?? (typeof document !== "undefined" ? document.body || document.documentElement : null);
    if (!searchRoot) return "";
    const chunks = [];
    const state = { len: 0, max: safeMax };
    const filterValid = (nodes) => nodes.filter((el) => {
      for (let cur = el; cur; cur = cur === searchRoot ? null : cur.parentNode) {
        if (isExcludedElement(cur)) return false;
      }
      return true;
    });
    let valid = [];
    if (typeof searchRoot.querySelectorAll === "function") {
      valid = filterValid(Array.from(searchRoot.querySelectorAll(SPECIFIC_CONVERSATION_SELECTOR)));
      if (valid.length === 0) {
        valid = filterValid(Array.from(searchRoot.querySelectorAll(FALLBACK_CONVERSATION_SELECTOR)));
      }
    }
    if (valid.length > 0) {
      const validSet = new Set(valid);
      for (const container of valid) {
        let nested = false;
        for (let cur = container.parentNode; cur; cur = cur.parentNode)
          if (validSet.has(cur)) {
            nested = true;
            break;
          }
        if (!nested && state.len < state.max) collectNodeText(container, chunks, state);
      }
      return chunks.join("");
    }
    collectNodeText(searchRoot, chunks, state);
    return chunks.join("");
  }

  // src/services/chatRepoContext.ts
  var CONVO_REPO_MAP_KEY = "convo_repo_map_v1";
  var MAX_CONVO_BINDINGS = 100;
  var CONVO_BINDING_TTL_MS = 90 * 24 * 60 * 60 * 1e3;
  var MIN_BARE_REPO_LEN = 6;
  var SLUG_RE = "([A-Za-z0-9][A-Za-z0-9-]{0,38}\\/[A-Za-z0-9._-]{1,100})";
  var SOURCE_RANK = {
    conversation_binding: 4,
    bridge_signature: 3,
    known_repo_mention: 2,
    github_url: 1
  };
  var NON_REPO_GITHUB_OWNERS = new Set(
    "settings features orgs topics login marketplace sponsors explore search issues pulls notifications pricing about security docs enterprise apps collections events trending new signup join contact site solutions resources team mobile codespaces copilot actions packages discussions users organizations repositories account sessions logout".split(
      " "
    )
  );
  var PLACEHOLDER_REPO_SLUGS = new Set(
    "owner/repo your-owner/your-repo username/reponame user/repo org/repo my-org/my-repo example/repo foo/bar".split(" ")
  );
  var REJECTED_CONVO_SEGMENTS = /* @__PURE__ */ new Set(["new", "new_chat", "create"]);
  function normalizeCandidateSlug(raw) {
    const cleaned = sanitizeRepo(raw || "").replace(/[.,;:!?)\]>'"`]+$/, "");
    const parts = cleaned.split("/");
    if (parts.length !== 2) return "";
    const [owner, repo] = parts;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) return "";
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === "." || repo === "..") return "";
    const full = `${owner}/${repo}`;
    if (NON_REPO_GITHUB_OWNERS.has(owner.toLowerCase()) || PLACEHOLDER_REPO_SLUGS.has(full.toLowerCase())) return "";
    return full;
  }
  function extractStableConversationKey(href) {
    const raw = href !== void 0 ? href : typeof window !== "undefined" ? window.location?.href || "" : "";
    if (!raw) return "";
    let url;
    try {
      url = new URL(raw);
    } catch {
      return "";
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    if (!path) return "";
    if (host === "gemini.google.com" || host.endsWith(".gemini.google.com")) {
      const appM = path.match(/^(?:\/u\/\d+)?\/app\/([^/?#]+)$/);
      if (appM && !REJECTED_CONVO_SEGMENTS.has(appM[1].toLowerCase())) return `gemini:app:${appM[1]}`;
      const gemM = path.match(/^(?:\/u\/\d+)?\/gem\/([^/?#]+)\/([^/?#]+)$/);
      if (gemM && !REJECTED_CONVO_SEGMENTS.has(gemM[2].toLowerCase())) return `gemini:gem:${gemM[1]}:${gemM[2]}`;
      return "";
    }
    if (host === "aistudio.google.com" || host.endsWith(".aistudio.google.com")) {
      const promptM = path.match(/^(?:\/app)?\/prompts\/([^/?#]+)$/);
      if (promptM && !REJECTED_CONVO_SEGMENTS.has(promptM[1].toLowerCase())) return `aistudio:prompts:${promptM[1]}`;
      const driveM = path.match(/^\/apps\/drive\/([^/?#]+)$/);
      if (driveM && !REJECTED_CONVO_SEGMENTS.has(driveM[1].toLowerCase())) return `aistudio:apps:drive:${driveM[1]}`;
      const appM = path.match(/^\/apps\/([^/?#]+)$/);
      if (appM && appM[1].toLowerCase() !== "drive" && !REJECTED_CONVO_SEGMENTS.has(appM[1].toLowerCase())) {
        return `aistudio:apps:${appM[1]}`;
      }
    }
    return "";
  }
  function loadConvoRepoMap(nowMs) {
    const raw = getStoredValue(CONVO_REPO_MAP_KEY, "");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const valid = {};
      for (const [key, entry] of Object.entries(parsed)) {
        if (!key || !entry || typeof entry !== "object") continue;
        if (typeof entry.repo !== "string" || typeof entry.updatedAt !== "number") continue;
        if (!Number.isFinite(entry.updatedAt) || nowMs - entry.updatedAt > CONVO_BINDING_TTL_MS) continue;
        const slug = normalizeCandidateSlug(entry.repo);
        if (slug) valid[key] = { repo: slug, updatedAt: entry.updatedAt };
      }
      return valid;
    } catch {
      return {};
    }
  }
  function getConversationRepo(convoKey, nowMs = Date.now()) {
    const key = (convoKey !== void 0 ? convoKey : extractStableConversationKey()).trim();
    return key ? loadConvoRepoMap(nowMs)[key]?.repo || "" : "";
  }
  function recordConversationRepo(repoFullName, owner, convoKey, nowMs = Date.now()) {
    sanitizeNoGithubPat(repoFullName || "", "repo");
    sanitizeNoGithubPat(owner || "", "owner");
    const key = (convoKey !== void 0 ? convoKey : extractStableConversationKey()).trim();
    if (!key) return;
    const slug = normalizeCandidateSlug(formatFullRepoName(repoFullName, owner));
    if (!slug) return;
    const map = loadConvoRepoMap(nowMs);
    map[key] = { repo: slug, updatedAt: nowMs };
    const bounded = {};
    for (const [k, v] of Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_CONVO_BINDINGS)) {
      bounded[k] = v;
    }
    setStoredValue(CONVO_REPO_MAP_KEY, JSON.stringify(bounded));
  }
  function overlapsSpan(spans, start, end) {
    return spans.some(([s, e]) => start < e && end > s);
  }
  function addScore(buckets, slug, source, weight, index) {
    const key = slug.toLowerCase();
    const cur = buckets.get(key);
    if (!cur) {
      buckets.set(key, {
        repo: slug,
        source,
        score: weight,
        matches: 1,
        lastIndex: index
      });
      return;
    }
    cur.score += weight;
    cur.matches += 1;
    if (index > cur.lastIndex) {
      cur.lastIndex = index;
      cur.repo = slug;
    }
    if (SOURCE_RANK[source] > SOURCE_RANK[cur.source]) cur.source = source;
  }
  function stripFencedCodeBlocks(raw) {
    if (!raw) return "";
    return raw.replace(/(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\1[ \t]*(?=\n|$)/g, "\n").replace(/(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*$/, "\n");
  }
  function collectKnownRepoSet(knownOwner, repoHistory) {
    const knownOwners = /* @__PURE__ */ new Set();
    const knownFullRepos = /* @__PURE__ */ new Map();
    const bareCandidates = /* @__PURE__ */ new Map();
    const primaryOwner = (knownOwner || "").trim().toLowerCase();
    if (primaryOwner) knownOwners.add(primaryOwner);
    for (const entry of repoHistory || []) {
      const full = normalizeCandidateSlug(formatFullRepoName(entry.repo, entry.owner));
      if (!full) continue;
      const [o, r] = full.split("/");
      knownOwners.add(o.toLowerCase());
      knownFullRepos.set(full.toLowerCase(), full);
      if (r.length >= MIN_BARE_REPO_LEN) {
        const k = r.toLowerCase();
        bareCandidates.set(k, (bareCandidates.get(k) || /* @__PURE__ */ new Set()).add(full));
      }
    }
    return { primaryOwner, knownOwners, knownFullRepos, bareCandidates };
  }
  function extractRepoCandidatesFromText(text, options) {
    const scanText = stripFencedCodeBlocks(text);
    if (!scanText.trim()) return [];
    const buckets = /* @__PURE__ */ new Map();
    const claimed = [];
    const recordMatch = (rawSlug, idx, fullMatch, source, weight, target, resolve) => {
      const slug = normalizeCandidateSlug(rawSlug);
      if (!slug) return;
      const finalSlug = resolve ? resolve(slug) : slug;
      if (!finalSlug) return;
      const start = idx + fullMatch.indexOf(rawSlug);
      const end = start + rawSlug.length;
      if (overlapsSpan(claimed, start, end)) return;
      claimed.push([start, end]);
      addScore(target, finalSlug, source, weight, start);
    };
    const tier2Regexes = [
      new RegExp(`\\btargeting\\s+${SLUG_RE}@[^\\s)\\],;]+`, "gi"),
      new RegExp(`\\brepository\\s+["'\`]${SLUG_RE}["'\`]`, "gi"),
      new RegExp(`\\[RepoMix\\s+Continuation:[^\\]]*\\bfor\\s+${SLUG_RE}`, "gi"),
      new RegExp(`(?:^|[\\s(*_>-])(?:Repository|Repo)\\*{0,2}\\s*:\\s*\\*{0,2}["'\`]?${SLUG_RE}["'\`]?`, "gim"),
      new RegExp(`<repository\\b[^>]*\\brepo=["']${SLUG_RE}["'][^>]*>`, "gi"),
      new RegExp(`<repository_summary\\b[^>]*\\brepo=["']${SLUG_RE}["'][^>]*>`, "gi")
    ];
    for (const re of tier2Regexes) {
      for (let m = re.exec(scanText); m !== null; m = re.exec(scanText))
        recordMatch(m[1], m.index, m[0], "bridge_signature", 10, buckets);
    }
    const { primaryOwner, knownOwners, knownFullRepos, bareCandidates } = collectKnownRepoSet(
      options?.knownOwner,
      options?.repoHistory
    );
    const ghUrlRegex = new RegExp(
      `(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/${SLUG_RE}(?=$|[\\s/?#"'\\x60),.;:\\]>])`,
      "gi"
    );
    if (knownOwners.size > 0 || knownFullRepos.size > 0) {
      const resolveKnown = (slug) => {
        const [o] = slug.split("/");
        const lf = slug.toLowerCase();
        return knownOwners.has(o.toLowerCase()) || knownFullRepos.has(lf) ? knownFullRepos.get(lf) || slug : null;
      };
      const bareOwnerRepoRe = new RegExp(`(?<![A-Za-z0-9._/-])${SLUG_RE}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_-])`, "gi");
      for (const re of [new RegExp(ghUrlRegex.source, "gi"), bareOwnerRepoRe]) {
        for (let m = re.exec(scanText); m !== null; m = re.exec(scanText))
          recordMatch(m[1], m.index, m[0], "known_repo_mention", 6, buckets, resolveKnown);
      }
      for (const [bareLower, fullSet] of bareCandidates.entries()) {
        const resolved = fullSet.size === 1 ? Array.from(fullSet)[0] : primaryOwner ? Array.from(fullSet).find((f) => f.toLowerCase().startsWith(`${primaryOwner}/`)) || "" : "";
        if (!resolved) continue;
        const escaped = bareLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const bareRe = new RegExp(`(?<![A-Za-z0-9._/-])${escaped}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_-])`, "gi");
        for (let m = bareRe.exec(scanText); m !== null; m = bareRe.exec(scanText)) {
          const start = m.index;
          const end = start + m[0].length;
          if (overlapsSpan(claimed, start, end)) continue;
          claimed.push([start, end]);
          addScore(buckets, resolved, "known_repo_mention", 3, start);
        }
      }
    }
    if (buckets.size === 0) {
      const urlBuckets = /* @__PURE__ */ new Map();
      for (let m = ghUrlRegex.exec(scanText); m !== null; m = ghUrlRegex.exec(scanText)) {
        const slug = normalizeCandidateSlug(m[1]);
        if (!slug) continue;
        const start = m.index + m[0].indexOf(m[1]);
        if (!overlapsSpan(claimed, start, start + m[1].length)) addScore(urlBuckets, slug, "github_url", 2, start);
      }
      for (const [k, v] of urlBuckets.entries()) if (v.matches >= 2) buckets.set(k, v);
    }
    return Array.from(buckets.values()).sort(
      (a, b) => b.score - a.score || SOURCE_RANK[b.source] - SOURCE_RANK[a.source] || b.lastIndex - a.lastIndex || b.matches - a.matches
    ).map((b) => ({
      repo: b.repo,
      source: b.source,
      confidence: b.source === "bridge_signature" || b.score >= 6 ? "high" : "medium",
      score: b.score,
      matches: b.matches
    }));
  }
  function reposMatch(a, b) {
    const la = a.trim().toLowerCase(), lb = b.trim().toLowerCase();
    return Boolean(
      la && lb && (la === lb || !la.includes("/") && lb.endsWith(`/${la}`) || !lb.includes("/") && la.endsWith(`/${lb}`))
    );
  }
  function detectChatRepoContext(config, options) {
    const convoKey = extractStableConversationKey(options?.href);
    const boundRepo = convoKey ? getConversationRepo(convoKey, options?.nowMs) : "";
    if (boundRepo)
      return {
        repo: boundRepo,
        source: "conversation_binding",
        confidence: "high",
        score: 100,
        matches: 1
      };
    const maxChars = options?.maxChars ?? DEFAULT_MAX_DOM_CHARS;
    const text = options?.text !== void 0 ? options.text.slice(0, maxChars) : collectConversationTextFromDom(options?.domRoot, maxChars);
    if (!text.trim()) return null;
    const repoHistory = options?.repoHistory ?? loadRepoHistory();
    const candidates = extractRepoCandidatesFromText(text, {
      knownOwner: config.owner,
      repoHistory
    });
    if (candidates.length === 0) return null;
    const top = candidates[0];
    const hudRepo = formatFullRepoName(config.repo, config.owner);
    if (hudRepo && !reposMatch(top.repo, hudRepo)) {
      const { knownOwners, knownFullRepos } = collectKnownRepoSet(config.owner, repoHistory);
      const topOwner = top.repo.split("/")[0]?.toLowerCase() || "";
      const isKnownTop = knownOwners.has(topOwner) || knownFullRepos.has(top.repo.toLowerCase());
      const hudCandidate = candidates.find(
        (c) => reposMatch(c.repo, hudRepo) && (c.source === "bridge_signature" || c.source === "known_repo_mention")
      );
      if (!isKnownTop && hudCandidate) return hudCandidate;
    }
    return top;
  }
  function evaluateRepoMismatch(config, options) {
    const convoKey = extractStableConversationKey(options?.href);
    const hudRepo = formatFullRepoName(config.repo, config.owner);
    const detected = detectChatRepoContext(config, options);
    return {
      hasMismatch: Boolean(detected && hudRepo && !reposMatch(detected.repo, hudRepo)),
      convoKey,
      hudRepo,
      detected
    };
  }

  // src/ui/hudRepoMismatchPopup.ts
  var HUD_REPO_MISMATCH_STYLES = `
  .hud-mismatch-popup {
    position: fixed; top: 16px; left: 50%; transform: translateX(-50%);
    z-index: 2147483647; pointer-events: auto;
    width: min(520px, calc(100vw - 32px));
    display: none; flex-direction: column; gap: 10px;
    padding: 14px 16px; border-radius: 12px;
    background: linear-gradient(135deg, #450a0a, #7f1d1d);
    color: #fef2f2; border: 2px solid #f59e0b;
    box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 24px rgba(239, 68, 68, 0.58);
  }
  .hud-mismatch-popup.open { display: flex; }
  .hud-mismatch-header {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
  }
  .hud-mismatch-title {
    font-size: 13px; font-weight: 800; letter-spacing: 0.4px;
    color: #fde047; text-transform: uppercase;
  }
  .hud-mismatch-close {
    background: rgba(255, 255, 255, 0.1); border: 1px solid rgba(254, 242, 242, 0.25);
    color: #fef2f2; font-size: 16px; line-height: 1; cursor: pointer;
    padding: 2px 7px; border-radius: 6px; flex: 0 0 auto;
  }
  .hud-mismatch-close:hover { background: rgba(255, 255, 255, 0.22); }
  .hud-mismatch-grid {
    display: flex; flex-direction: column; gap: 6px;
    background: rgba(15, 23, 42, 0.52); border: 1px solid rgba(245, 158, 11, 0.45);
    border-radius: 8px; padding: 8px 10px;
  }
  .hud-mismatch-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    font-size: 11px;
  }
  .hud-mismatch-row-label {
    color: #fed7aa; font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px;
    white-space: nowrap;
  }
  .hud-mismatch-repo-chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px; font-weight: 700; padding: 2px 8px; border-radius: 6px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 310px;
  }
  .hud-mismatch-repo-chip.detected {
    background: rgba(6, 78, 59, 0.85); color: #6ee7b7; border: 1px solid #10b981;
  }
  .hud-mismatch-repo-chip.selected {
    background: rgba(127, 29, 29, 0.9); color: #fecaca; border: 1px solid #ef4444;
  }
  .hud-mismatch-meta {
    display: flex; flex-direction: column; gap: 2px; font-size: 11px; line-height: 1.35;
    color: #fecaca;
  }
  .hud-mismatch-note { color: #fde68a; font-weight: 600; }
  .hud-mismatch-actions {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .hud-mismatch-switch-btn {
    flex: 1 1 auto; background: linear-gradient(135deg, #d97706, #b45309);
    color: #ffffff; border: 1px solid #fde047; border-radius: 8px;
    padding: 7px 12px; font-size: 12px; font-weight: 700; cursor: pointer;
    transition: background 0.15s ease, box-shadow 0.15s ease;
  }
  .hud-mismatch-switch-btn:hover {
    background: #b45309; box-shadow: 0 4px 14px rgba(245, 158, 11, 0.45);
  }
  .hud-mismatch-dismiss-btn {
    flex: 0 0 auto; background: rgba(15, 23, 42, 0.72); color: #e2e8f0;
    border: 1px solid rgba(226, 232, 240, 0.3); border-radius: 8px;
    padding: 7px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer;
  }
  .hud-mismatch-dismiss-btn:hover { background: rgba(30, 41, 59, 0.95); color: #ffffff; }
  .hud-mismatch-bind-btn {
    flex: 0 0 auto; background: rgba(6, 78, 59, 0.82); color: #a7f3d0;
    border: 1px solid rgba(16, 185, 129, 0.55); border-radius: 8px;
    padding: 7px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .hud-mismatch-bind-btn:hover {
    background: rgba(5, 150, 105, 0.92); color: #ffffff; border-color: #34d399;
  }
  .hud-mismatch-banner {
    display: none; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; border-radius: 8px; font-size: 11px; line-height: 1.35;
    background: #7f1d1d; color: #fef2f2; border: 1px solid #f59e0b;
  }
  .hud-mismatch-banner.open { display: flex; }
  .hud-mismatch-banner-text {
    flex: 1 1 auto; min-width: 0; word-break: break-word; font-weight: 600;
  }
  .hud-mismatch-banner-btn {
    flex: 0 0 auto; padding: 4px 9px; font-size: 11px; font-weight: 700;
    border-radius: 6px; border: 1px solid #fde047; background: #b45309; color: #ffffff;
    cursor: pointer; white-space: nowrap;
  }
  .hud-mismatch-banner-btn:hover { background: #d97706; }
  .hud-trigger.repo-mismatch {
    border-color: #ef4444;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65), 0 0 16px rgba(239, 68, 68, 0.78);
  }
  .hud-trigger.repo-mismatch .hud-trigger-dot { background: #ef4444; }
  @media (prefers-reduced-motion: no-preference) {
    @keyframes hudMismatchPulse {
      0%, 100% {
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 14px rgba(239, 68, 68, 0.5);
        border-color: #f59e0b;
      }
      50% {
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 28px rgba(239, 68, 68, 0.92);
        border-color: #ef4444;
      }
    }
    .hud-mismatch-popup.open {
      animation: hudMismatchPulse 1.8s ease-in-out infinite;
    }
    .hud-trigger.repo-mismatch {
      animation: hudMismatchPulse 1.8s ease-in-out infinite;
    }
  }
`;
  var DEFAULT_HYDRATION_DELAYS_MS = [800, 2500];
  function createEl3(tag, className, textContent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textContent !== void 0) el.textContent = textContent;
    return el;
  }
  function formatDetectionSource(source) {
    switch (source) {
      case "conversation_binding":
        return "Source: Previously bound to this conversation / app";
      case "bridge_signature":
        return "Source: Bridge prompt / RepoMix signature in this chat";
      case "known_repo_mention":
        return "Source: Known repository mention in this chat";
      case "github_url":
        return "Source: Repeated GitHub repository links in this chat";
    }
  }
  function buildDismissTupleKey(result) {
    const detected = result.detected?.repo?.toLowerCase() || "";
    return `${result.convoKey || "__dom__"}|${detected}|${result.hudRepo.toLowerCase()}`;
  }
  function resolvePanelBody(panel) {
    const queried = typeof panel.querySelector === "function" ? panel.querySelector(".hud-body") : null;
    if (queried) return queried;
    const secondChild = panel.children?.[1];
    return secondChild || panel;
  }
  function initHudRepoMismatchGuard(deps) {
    const { dom, config, onSwitchRepo } = deps;
    const runEvaluation = deps.evaluateMismatch ?? (() => evaluateRepoMismatch(config));
    const hydrationDelays = deps.hydrationDelaysMs ?? DEFAULT_HYDRATION_DELAYS_MS;
    const popup = createEl3("div", "hud-mismatch-popup");
    popup.setAttribute("role", "status");
    popup.setAttribute("aria-live", "polite");
    const header = createEl3("div", "hud-mismatch-header");
    const title = createEl3("div", "hud-mismatch-title", "\u{1F6A8} WRONG REPOSITORY SELECTED!");
    const closeBtn = createEl3("button", "hud-mismatch-close", "\xD7");
    closeBtn.type = "button";
    closeBtn.title = "Dismiss popup warning (keeps inline HUD indicator)";
    closeBtn.setAttribute("aria-label", "Dismiss repository mismatch popup");
    header.appendChild(title);
    header.appendChild(closeBtn);
    const grid = createEl3("div", "hud-mismatch-grid");
    const chatRow = createEl3("div", "hud-mismatch-row");
    chatRow.appendChild(createEl3("span", "hud-mismatch-row-label", "This Chat / App"));
    const chatRepoChip = createEl3("span", "hud-mismatch-repo-chip detected", "");
    chatRow.appendChild(chatRepoChip);
    const hudRow = createEl3("div", "hud-mismatch-row");
    hudRow.appendChild(createEl3("span", "hud-mismatch-row-label", "HUD Selected"));
    const hudRepoChip = createEl3("span", "hud-mismatch-repo-chip selected", "");
    hudRow.appendChild(hudRepoChip);
    grid.appendChild(chatRow);
    grid.appendChild(hudRow);
    const meta = createEl3("div", "hud-mismatch-meta");
    const sourceHint = createEl3("div", "hud-mismatch-source", "");
    const nonBlockingNote = createEl3("div", "hud-mismatch-note", "Warning only \u2014 actions are NOT blocked.");
    meta.appendChild(sourceHint);
    meta.appendChild(nonBlockingNote);
    const actions = createEl3("div", "hud-mismatch-actions");
    const switchBtn = createEl3("button", "hud-mismatch-switch-btn", "\u{1F504} Switch HUD");
    switchBtn.type = "button";
    const bindBtn = createEl3("button", "hud-mismatch-bind-btn", "\u{1F4CC} Always use here");
    bindBtn.type = "button";
    const dismissBtn = createEl3("button", "hud-mismatch-dismiss-btn", "\u2713 Keep Current (Dismiss)");
    dismissBtn.type = "button";
    actions.appendChild(switchBtn);
    actions.appendChild(bindBtn);
    actions.appendChild(dismissBtn);
    popup.appendChild(header);
    popup.appendChild(grid);
    popup.appendChild(meta);
    popup.appendChild(actions);
    dom.shadowRoot.appendChild(popup);
    const banner = createEl3("div", "hud-mismatch-banner");
    const bannerText = createEl3("span", "hud-mismatch-banner-text", "");
    const bannerSwitchBtn = createEl3("button", "hud-mismatch-banner-btn", "\u{1F504} Switch");
    bannerSwitchBtn.type = "button";
    banner.appendChild(bannerText);
    banner.appendChild(bannerSwitchBtn);
    const panelBody = resolvePanelBody(dom.panel);
    if (typeof panelBody.insertBefore === "function" && panelBody.firstChild) {
      panelBody.insertBefore(banner, panelBody.firstChild);
    } else {
      panelBody.appendChild(banner);
    }
    let activeResult = null;
    let dismissedTupleKey = "";
    let destroyed = false;
    const pendingTimers = [];
    const clearUi = () => {
      popup.classList.remove("open");
      banner.classList.remove("open");
      dom.trigger.classList.remove("repo-mismatch");
      dom.trigger.removeAttribute?.("data-repo-mismatch");
    };
    const applyResult = (result) => {
      activeResult = result;
      if (!result.hasMismatch || !result.detected) {
        dismissedTupleKey = "";
        clearUi();
        return;
      }
      const detectedRepo = result.detected.repo;
      const hudRepo = result.hudRepo;
      const tupleKey = buildDismissTupleKey(result);
      chatRepoChip.textContent = detectedRepo;
      chatRepoChip.title = detectedRepo;
      hudRepoChip.textContent = hudRepo;
      hudRepoChip.title = hudRepo;
      sourceHint.textContent = formatDetectionSource(result.detected.source);
      switchBtn.textContent = `\u{1F504} Switch HUD to ${detectedRepo}`;
      dismissBtn.textContent = `\u2713 Keep ${hudRepo} (Dismiss)`;
      if (result.convoKey) {
        bindBtn.style.display = "";
        bindBtn.textContent = `\u{1F4CC} Always use ${hudRepo} here`;
        bindBtn.title = `Bind ${hudRepo} to this conversation/app so this warning clears permanently`;
      } else {
        bindBtn.style.display = "none";
      }
      bannerText.textContent = `\u26A0\uFE0F Repo mismatch: this chat uses ${detectedRepo}, HUD targets ${hudRepo} (non-blocking).`;
      bannerSwitchBtn.textContent = "\u{1F504} Switch";
      bannerSwitchBtn.title = `Switch HUD repository to ${detectedRepo}`;
      banner.classList.add("open");
      dom.trigger.classList.add("repo-mismatch");
      dom.trigger.setAttribute?.("data-repo-mismatch", detectedRepo);
      if (dismissedTupleKey === tupleKey) {
        popup.classList.remove("open");
      } else {
        popup.classList.add("open");
      }
    };
    const checkNow = () => {
      if (destroyed) {
        return activeResult ?? {
          hasMismatch: false,
          convoKey: "",
          hudRepo: "",
          detected: null
        };
      }
      const result = runEvaluation();
      applyResult(result);
      return result;
    };
    const dismissCurrent = () => {
      if (activeResult?.hasMismatch && activeResult.detected) {
        dismissedTupleKey = buildDismissTupleKey(activeResult);
      }
      popup.classList.remove("open");
    };
    const triggerSwitch = () => {
      const targetRepo = activeResult?.detected?.repo;
      if (!targetRepo) return;
      dismissedTupleKey = "";
      onSwitchRepo(targetRepo);
      checkNow();
    };
    const bindCurrentRepoHere = () => {
      if (!activeResult?.convoKey) return;
      recordConversationRepo(config.repo, config.owner, activeResult.convoKey);
      dismissedTupleKey = "";
      checkNow();
    };
    switchBtn.onclick = triggerSwitch;
    bannerSwitchBtn.onclick = triggerSwitch;
    bindBtn.onclick = bindCurrentRepoHere;
    dismissBtn.onclick = dismissCurrent;
    closeBtn.onclick = dismissCurrent;
    const destroy = () => {
      destroyed = true;
      while (pendingTimers.length > 0) {
        const id = pendingTimers.pop();
        if (id !== void 0) clearTimeout(id);
      }
      clearUi();
      if (popup.parentNode) popup.parentNode.removeChild(popup);
      if (banner.parentNode) banner.parentNode.removeChild(banner);
    };
    checkNow();
    for (const delayMs of hydrationDelays) {
      if (!Number.isFinite(delayMs) || delayMs < 0) continue;
      const timer = setTimeout(() => {
        if (!destroyed) checkNow();
      }, delayMs);
      timer?.unref?.();
      pendingTimers.push(timer);
    }
    return { checkNow, dismissCurrent, destroy };
  }

  // src/ui/hudStylesAndDom.ts
  var HUD_HOST_CSS_TEXT = "all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: none !important; z-index: 2147483647 !important;";
  var HUD_STYLES = `
  :host {
    all: initial;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
${HUD_CHROME_STYLES}
  .hud-body {
    padding: 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px;
  }
  .hud-form-row { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .hud-form-grid {
    display: grid; grid-template-columns: 1fr 1fr; gap: 10px 12px; align-items: start;
  }
  .hud-scope-grid {
    display: grid; grid-template-columns: minmax(0, 1.18fr) minmax(0, 0.82fr); gap: 10px 12px; align-items: end;
  }
  .hud-label-row {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0;
  }
  .hud-label-row .hud-label {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 10px; letter-spacing: 0.2px;
  }
  .hud-inline-checks-group {
    display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto;
  }
  .hud-inline-check {
    display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; cursor: pointer;
    font-size: 10px; font-weight: 600; color: #94a3b8; white-space: nowrap; user-select: none;
  }
  .hud-inline-check input {
    margin: 0; cursor: pointer;
  }
  .hud-inline-check.disabled {
    opacity: 0.45; cursor: not-allowed;
  }
  .hud-inline-check.disabled input {
    cursor: not-allowed;
  }
  .hud-inline-check.warning {
    color: #fbbf24;
  }
  .hud-repo-owner-grid {
    display: grid; grid-template-columns: minmax(0, 1.85fr) minmax(0, 1fr); gap: 10px; align-items: start;
  }
  .hud-repo-owner-grid.single-col {
    grid-template-columns: minmax(0, 1fr);
  }
  .hud-repo-combo-wrap {
    position: relative; display: flex; flex-direction: column; gap: 4px; min-width: 0;
  }
  .hud-input-combo { display: flex; align-items: stretch; width: 100%; }
  .hud-input-combo .hud-input {
    flex: 1; min-width: 0; border-top-right-radius: 0; border-bottom-right-radius: 0;
  }
  .hud-combo-arrow {
    width: 30px; flex: 0 0 30px; display: flex; align-items: center; justify-content: center;
    background: #1e293b; border: 1px solid #334155; border-left: none;
    border-top-right-radius: 8px; border-bottom-right-radius: 8px;
    color: #94a3b8; cursor: pointer; font-size: 11px; line-height: 1; padding: 0;
    transition: background 0.2s, color 0.2s, border-color 0.2s; user-select: none;
  }
  .hud-combo-arrow:hover:not(:disabled) { background: #334155; color: #f8fafc; }
  .hud-combo-arrow:focus { outline: none; border-color: #38bdf8; }
  .hud-combo-arrow:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-repo-menu {
    position: absolute; top: calc(100% + 4px); left: 0; right: 0;
    max-height: 180px; overflow-y: auto; z-index: 40; background: #0f172a;
    border: 1px solid #38bdf8; border-radius: 8px; box-shadow: 0 10px 25px rgba(0, 0, 0, 0.6);
    display: flex; flex-direction: column; padding: 4px; gap: 2px;
  }
  .hud-repo-menu-item {
    width: 100%; text-align: left; background: transparent; border: none;
    border-radius: 4px; color: #e2e8f0; font-family: monospace; font-size: 11px;
    padding: 6px 8px; cursor: pointer; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; transition: background 0.15s, color 0.15s;
  }
  .hud-repo-menu-item:hover { background: #1e293b; color: #38bdf8; }
  .hud-repo-menu-item:focus { outline: none; background: #1e293b; color: #38bdf8; }
  .hud-toggles-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: nowrap; }
  .hud-toggle-cluster { display: inline-flex; align-items: center; gap: 8px; }
  .hud-commits-count {
    width: 56px; min-width: 56px; padding: 4px 6px; font-size: 11px;
  }
  .hud-only-options-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-left: 4px; }
  .hud-ignore-toggles-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .hud-retry-pill { font-size: 10px; color: #94a3b8; white-space: nowrap; }
  .hud-label {
    font-size: 11px; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px;
  }
  .hud-input {
    background: #1e293b; border: 1px solid #334155; border-radius: 8px;
    padding: 7px 10px; color: #f8fafc; font-size: 12px; font-family: monospace;
    outline: none; transition: border-color 0.2s;
  }
  .hud-input:focus { border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2); }
  .hud-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    padding: 8px 14px; border-radius: 8px; font-size: 12px; font-weight: 600;
    cursor: pointer; border: 1px solid transparent; transition: all 0.2s; user-select: none;
  }
  .hud-btn-primary {
    background: linear-gradient(135deg, #0284c7, #0369a1); color: #ffffff; border-color: #38bdf8;
  }
  .hud-btn-primary:hover:not(:disabled) {
    background: #0284c7; box-shadow: 0 4px 14px rgba(2, 132, 199, 0.4);
  }
  .hud-btn:disabled { opacity: 0.45; cursor: not-allowed; box-shadow: none; }
  .hud-btn-primary:disabled { background: #334155; border-color: #475569; color: #94a3b8; }
  .hud-btn-secondary { background: #1e293b; color: #cbd5e1; border-color: #334155; }
  .hud-btn-secondary:hover { background: #334155; color: #ffffff; }
  .hud-badge-oid {
    background: #022c22; border: 1px solid #059669; color: #6ee7b7;
    font-family: monospace; font-size: 11px; padding: 4px 8px; border-radius: 6px;
    word-break: break-all; display: inline-block;
  }
  .hud-status-box {
    padding: 10px 12px; border-radius: 8px; font-size: 12px; line-height: 1.4;
    border: 1px solid transparent; word-break: break-word; flex-shrink: 0;
  }
  .hud-status-box.info { background: #0c4a6e; color: #7dd3fc; border-color: #0284c7; }
  .hud-status-box.success { background: #064e3b; color: #6ee7b7; border-color: #059669; }
  .hud-status-box.warn { background: #78350f; color: #fde68a; border-color: #d97706; }
  .hud-status-box.error { background: #7f1d1d; color: #fca5a5; border-color: #dc2626; }
  .hud-status-box.idle { background: #1e293b; color: #94a3b8; border-color: #334155; }
  .hud-next-batch-btn {
    margin-top: 8px; padding: 5px 10px; font-size: 11px; border-color: #10b981; color: #a7f3d0; background: rgba(6, 78, 59, 0.65);
  }
  .hud-next-batch-btn:hover:not(:disabled) { background: #047857; color: #ffffff; }
  .hud-wrong-repo-warning {
    margin-top: 8px; padding: 6px 8px; border-radius: 6px; font-size: 11px; line-height: 1.35;
    background: #78350f; color: #fde68a; border: 1px solid #d97706;
  }
  .hud-repair-btn-caution { border-color: #d97706; color: #fde68a; }
  .hud-toggle-label {
    display: flex; align-items: center; gap: 8px; cursor: pointer;
    font-size: 12px; font-weight: 600; color: #cbd5e1;
  }
  .hud-toggle-label.disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-patch-queue {
    border: 1px solid #334155; border-radius: 8px; background: #182234; padding: 8px;
    min-height: 76px; max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px;
    flex-shrink: 0;
  }
  .hud-patch-item-title {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e2e8f0; flex: 1; min-width: 0;
  }
  .hud-patch-item-meta {
    display: flex; flex-direction: column; gap: 2px; overflow: hidden; flex: 1; min-width: 0;
  }
  .hud-queue-header-wrap {
    display: flex; flex-direction: column; gap: 6px; margin-top: 4px;
  }
  .hud-queue-title-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .hud-queue-history-meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #94a3b8; white-space: nowrap;
  }
  .hud-queue-actions-row {
    display: flex; align-items: center; gap: 6px; flex-wrap: nowrap;
  }
  .hud-btn-icon-sm {
    padding: 3px 7px; font-size: 12px; line-height: 1.2; min-width: 26px; flex: 0 0 auto;
  }
  .hud-undo-mode-btn.revert-commit {
    background: rgba(16, 185, 129, 0.18); border-color: #10b981; color: #6ee7b7;
  }
  .hud-patch-item-sub {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; color: #94a3b8;
  }
${HUD_DEPLOY_MONITOR_STYLES}
${HUD_BRANCH_AND_MERGE_STYLES}
${HUD_CI_CHECKS_STYLES}
${HUD_REPO_MISMATCH_STYLES}
${HUD_DIFF_VIEW_STYLES}
`;
  var HUD_SHADOW_STYLES = HUD_STYLES;
  function createHudElement(tag, className, textContent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textContent !== void 0) el.textContent = textContent;
    return el;
  }

  // src/services/aiStudioContextGuard.ts
  var HUD_ROOT_ID = "gemini-edge-hud-root";
  var FALLBACK_AISTUDIO_SESSION_KEY = "aistudio:session:active";
  var TURN_SELECTORS = "ms-chat-turn, .chat-turn-container, [data-turn-role]";
  var TOKEN_CANDIDATE_SELECTORS = 'ms-token-count, [class*="token-count" i], [class*="tokenCount"], [aria-label*="token" i], .token-count, header span, header div, aside span, aside div, span, div';
  var TOKEN_READOUT_REGEX = /(\d[\d,\s._]*(?:\.\d+)?)\s*([kKmM])?\s*\/\s*(\d[\d,\s._]*(?:\.\d+)?)\s*([kKmM])?\s*tokens?\b/i;
  var MAX_TOKEN_SCAN_NODES = 400;
  var MAX_TOKEN_NODE_TEXT_CHARS = 160;
  var sessionMixUsageByConversation = /* @__PURE__ */ new Map();
  function resolvePlatformForHref(href, platform) {
    if (platform) return platform;
    if (href) {
      try {
        return detectClientPlatform(new URL(href).hostname);
      } catch {
      }
    }
    return detectClientPlatform();
  }
  function resolveSessionKey(href, platform) {
    if (resolvePlatformForHref(href, platform) !== "aistudio") {
      return null;
    }
    const stable = extractStableConversationKey(href).trim();
    return stable || FALLBACK_AISTUDIO_SESSION_KEY;
  }
  function isInsideHudRoot(node) {
    let cur = node;
    while (cur) {
      if (cur.id === HUD_ROOT_ID) return true;
      cur = cur.parentNode ?? cur.host ?? null;
    }
    return false;
  }
  function hasAncestorInSet(node, set) {
    let cur = node?.parentNode ?? null;
    while (cur) {
      if (set.has(cur)) return true;
      cur = cur?.parentNode ?? null;
    }
    return false;
  }
  function parseTokenMagnitude(rawNumber, suffix) {
    const cleaned = rawNumber.replace(/[,\s_]+/g, "");
    const base = Number(cleaned);
    if (!Number.isFinite(base) || base < 0) return void 0;
    const mult = suffix?.toLowerCase() === "m" ? 1e6 : suffix?.toLowerCase() === "k" ? 1e3 : 1;
    return Math.round(base * mult);
  }
  function formatAiStudioTotalBudgetLabel(chars) {
    const estTokK = Math.max(1, Math.round(estimateMixTokens(chars, "aistudio") / 1e3));
    return `Max Total Chars (AI Studio \xB7 ~${estTokK}k tok)`;
  }
  function inspectAiStudioChatHistory(root, href, platform) {
    if (resolvePlatformForHref(href, platform) !== "aistudio") {
      return { existingTurnCount: 0 };
    }
    const searchRoot = root !== void 0 ? root : typeof document !== "undefined" ? document : null;
    if (!searchRoot || typeof searchRoot.querySelectorAll !== "function") {
      return { existingTurnCount: 0 };
    }
    let rawTurns = [];
    try {
      rawTurns = searchRoot.querySelectorAll(TURN_SELECTORS);
    } catch {
      rawTurns = [];
    }
    const outsideHudTurns = [];
    const turnSet = /* @__PURE__ */ new Set();
    for (let i = 0; i < rawTurns.length; i += 1) {
      const el = rawTurns[i];
      if (!el || isInsideHudRoot(el)) continue;
      outsideHudTurns.push(el);
      turnSet.add(el);
    }
    let existingTurnCount = 0;
    for (const el of outsideHudTurns) {
      if (!hasAncestorInSet(el, turnSet)) {
        existingTurnCount += 1;
      }
    }
    let domTokenText;
    let domUsedTokens;
    let domLimitTokens;
    try {
      const tokenNodes = searchRoot.querySelectorAll(TOKEN_CANDIDATE_SELECTORS);
      const limit = Math.min(tokenNodes.length, MAX_TOKEN_SCAN_NODES);
      for (let i = 0; i < limit; i += 1) {
        const node = tokenNodes[i];
        if (!node || isInsideHudRoot(node)) continue;
        const aria = typeof node.getAttribute === "function" ? node.getAttribute("aria-label") || "" : "";
        const rawText = `${aria} ${node.textContent || ""}`.trim();
        if (!rawText || rawText.length > MAX_TOKEN_NODE_TEXT_CHARS) continue;
        const match = TOKEN_READOUT_REGEX.exec(rawText);
        if (!match) continue;
        const used = parseTokenMagnitude(match[1], match[2]);
        const cap = parseTokenMagnitude(match[3], match[4]);
        if (used !== void 0 && cap !== void 0 && cap > 0) {
          domTokenText = match[0].replace(/\s+/g, " ").trim();
          domUsedTokens = used;
          domLimitTokens = cap;
          break;
        }
      }
    } catch {
    }
    return {
      existingTurnCount,
      ...domTokenText !== void 0 ? { domTokenText } : {},
      ...domUsedTokens !== void 0 ? { domUsedTokens } : {},
      ...domLimitTokens !== void 0 ? { domLimitTokens } : {}
    };
  }
  function recordAiStudioMixInjection(injectedChars, href, platform) {
    const key = resolveSessionKey(href, platform);
    if (!key) {
      return { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
    }
    const safeChars = Number.isFinite(injectedChars) ? Math.max(0, Math.floor(injectedChars)) : 0;
    const prev = sessionMixUsageByConversation.get(key) ?? { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
    const nextChars = prev.injectedChars + safeChars;
    const next = {
      mixCount: prev.mixCount + 1,
      injectedChars: nextChars,
      injectedTokens: estimateMixTokens(nextChars, "aistudio")
    };
    sessionMixUsageByConversation.set(key, next);
    return { ...next };
  }
  function getAiStudioSessionMixUsage(href, platform) {
    const key = resolveSessionKey(href, platform);
    if (!key) {
      return { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
    }
    const current = sessionMixUsageByConversation.get(key);
    return current ? { ...current } : { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
  }
  function selectContinuationBatch(queue, limits, maxTotalChars) {
    if (!queue || queue.length === 0) return [];
    if (limits.defaultTotalChars === void 0) {
      return queue.slice(0, limits.maxParts);
    }
    const budget = clampPlatformTotalChars(maxTotalChars ?? limits.defaultTotalChars, limits.platform) ?? limits.defaultTotalChars;
    const maxCount = Math.min(queue.length, limits.maxParts);
    const batch = [];
    let accumulatedChars = 0;
    for (let i = 0; i < maxCount; i += 1) {
      const part = queue[i];
      const partChars = part.stats?.charCount ?? part.xmlContent.length;
      if (batch.length > 0 && accumulatedChars + partChars > budget) {
        break;
      }
      batch.push(part);
      accumulatedChars += partChars;
    }
    return batch;
  }

  // src/ui/hudDomTypes.ts
  function shouldShowOwnerField(repoValue) {
    return !(repoValue || "").trim().includes("/");
  }
  function syncRepoOwnerVisibility(repoOwnerGrid, ownerRow, repoValue) {
    const showOwner = shouldShowOwnerField(repoValue);
    if (ownerRow) {
      ownerRow.style.display = showOwner ? "" : "none";
    }
    if (repoOwnerGrid) {
      if (repoOwnerGrid.classList && typeof repoOwnerGrid.classList.toggle === "function") {
        repoOwnerGrid.classList.toggle("single-col", !showOwner);
      } else {
        const tokens = (repoOwnerGrid.className || "").split(/\s+/).filter(Boolean);
        const hasSingle = tokens.includes("single-col");
        if (!showOwner && !hasSingle) {
          tokens.push("single-col");
        } else if (showOwner && hasSingle) {
          tokens.splice(tokens.indexOf("single-col"), 1);
        }
        repoOwnerGrid.className = tokens.join(" ");
      }
    }
    return showOwner;
  }

  // src/ui/hudDomSections.ts
  function buildHudHostShellSection(config) {
    const existing = document.getElementById("gemini-edge-hud-root");
    if (existing) {
      existing.remove();
    }
    const mountParent = resolveHudMountParent();
    if (!mountParent) {
      throw new Error("buildHudDomTree requires documentElement or body to mount HUD host");
    }
    const host = createHudElement("div");
    host.id = "gemini-edge-hud-root";
    host.style.cssText = HUD_HOST_CSS_TEXT;
    mountParent.appendChild(host);
    const shadowRoot = host.attachShadow({ mode: "open" });
    const styleEl = createHudElement("style");
    const cspNonce = findDocumentStyleNonce();
    if (cspNonce) {
      styleEl.nonce = cspNonce;
      styleEl.setAttribute("nonce", cspNonce);
    }
    styleEl.textContent = HUD_STYLES;
    shadowRoot.appendChild(styleEl);
    try {
      const adoptedTarget = shadowRoot;
      if (typeof CSSStyleSheet === "function" && Array.isArray(adoptedTarget.adoptedStyleSheets)) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(HUD_STYLES);
        adoptedTarget.adoptedStyleSheets = [sheet];
      }
    } catch {
    }
    const trigger = createHudElement("div", "hud-trigger");
    trigger.tabIndex = 0;
    trigger.setAttribute("role", "button");
    trigger.setAttribute("aria-label", "Toggle Gemini Edge HUD");
    trigger.setAttribute("aria-expanded", "false");
    const initialFullRepo = formatFullRepoName(config.repo, config.owner);
    trigger.title = initialFullRepo ? `Gemini Edge HUD (${initialFullRepo}${config.branch ? ` @ ${config.branch}` : ""})` : "Gemini Edge HUD";
    const triggerIcon = createHudElement("span", void 0, "\u26A1");
    const triggerDot = createHudElement("span", "hud-trigger-dot idle");
    const triggerUpdateGlyph = createHudElement("span", "hud-trigger-update-glyph", "\u2B06");
    triggerUpdateGlyph.setAttribute("aria-hidden", "true");
    const triggerExpand = createHudElement("span", "hud-trigger-expand");
    const triggerLabel = createHudElement("span", void 0, "Gemini Edge HUD");
    const triggerBadge = createHudElement("span", "hud-trigger-badge idle", "IDLE");
    triggerExpand.appendChild(triggerLabel);
    triggerExpand.appendChild(triggerBadge);
    trigger.appendChild(triggerIcon);
    trigger.appendChild(triggerDot);
    trigger.appendChild(triggerUpdateGlyph);
    trigger.appendChild(triggerExpand);
    shadowRoot.appendChild(trigger);
    const panel = createHudElement("div", "hud-panel");
    const header = createHudElement("div", "hud-header");
    header.title = "Click to minimize panel, drag to move (Alt+Click to re-dock)";
    const title = createHudElement("div", "hud-title", "\u26A1 Cloudflare Edge HUD");
    const updateCheckBtn = createHudElement("button", "hud-header-icon", "\u27F3");
    updateCheckBtn.type = "button";
    updateCheckBtn.title = "Check published userscript version";
    updateCheckBtn.setAttribute("aria-label", "Check published userscript version");
    const closeBtn = createHudElement("button", "hud-close-btn", "\xD7");
    closeBtn.type = "button";
    closeBtn.title = "Close Panel";
    closeBtn.setAttribute("aria-label", "Close Panel");
    header.appendChild(title);
    header.appendChild(updateCheckBtn);
    header.appendChild(closeBtn);
    panel.appendChild(header);
    const body = createHudElement("div", "hud-body");
    const updateBanner = createHudElement("div", "hud-update-banner");
    const updateBannerText = createHudElement("span", void 0, "");
    const updateBannerBtn = createHudElement("button", "hud-btn hud-btn-primary", "\u2B06 Update");
    updateBanner.appendChild(updateBannerText);
    updateBanner.appendChild(updateBannerBtn);
    body.appendChild(updateBanner);
    const deployMonitorSlot = createHudElement("div", "hud-deploy-slot");
    deployMonitorSlot.style.display = "none";
    body.appendChild(deployMonitorSlot);
    const ciChecksSlot = createHudElement("div", "hud-ci-checks-slot");
    body.appendChild(ciChecksSlot);
    return {
      host,
      shadowRoot,
      trigger,
      triggerDot,
      triggerUpdateGlyph,
      triggerBadge,
      panel,
      header,
      title,
      updateCheckBtn,
      updateBanner,
      updateBannerText,
      updateBannerBtn,
      deployMonitorSlot,
      ciChecksSlot,
      closeBtn,
      body,
      initialFullRepo
    };
  }
  function buildHudRepoFormSection(body, config, state, initialFullRepo) {
    const repoOwnerGrid = createHudElement("div", "hud-repo-owner-grid");
    const repoComboWrap = createHudElement("div", "hud-repo-combo-wrap");
    const repoLabel = createHudElement("span", "hud-label", "GitHub Repository");
    repoLabel.title = "GitHub Repository (owner/repo or repo name)";
    const inputCombo = createHudElement("div", "hud-input-combo");
    const repoInput = createHudElement("input", "hud-input");
    repoInput.value = config.repo;
    repoInput.placeholder = "owner/repo or repo name";
    const repoTooltip = initialFullRepo ? `Repository: ${initialFullRepo}` : "GitHub Repository (owner/repo or repo name)";
    repoInput.title = repoTooltip;
    inputCombo.title = repoTooltip;
    const repoHistoryBtn = createHudElement("button", "hud-combo-arrow", "\u25BE");
    repoHistoryBtn.type = "button";
    repoHistoryBtn.title = "Recent Repositories";
    inputCombo.appendChild(repoInput);
    inputCombo.appendChild(repoHistoryBtn);
    const repoHistoryMenu = createHudElement("div", "hud-repo-menu");
    repoHistoryMenu.style.display = "none";
    repoComboWrap.appendChild(repoLabel);
    repoComboWrap.appendChild(inputCombo);
    repoComboWrap.appendChild(repoHistoryMenu);
    repoOwnerGrid.appendChild(repoComboWrap);
    const ownerRow = createHudElement("div", "hud-form-row");
    const ownerLabel = createHudElement("span", "hud-label", "GitHub Owner");
    ownerLabel.title = "GitHub Owner (default for bare repo names)";
    const ownerInput = createHudElement("input", "hud-input");
    ownerInput.value = config.owner;
    ownerRow.appendChild(ownerLabel);
    ownerRow.appendChild(ownerInput);
    repoOwnerGrid.appendChild(ownerRow);
    syncRepoOwnerVisibility(repoOwnerGrid, ownerRow, config.repo);
    body.appendChild(repoOwnerGrid);
    const branchGrid = createHudElement("div", "hud-branch-grid");
    const branchRow = createHudElement("div", "hud-form-row");
    const branchLabel = createHudElement("span", "hud-label", "Branch");
    const branchInput = createHudElement("input", "hud-input");
    branchInput.value = config.branch;
    branchRow.appendChild(branchLabel);
    branchRow.appendChild(branchInput);
    const targetBranchRow = createHudElement("div", "hud-form-row");
    const targetBranchLabel = createHudElement("span", "hud-label", "Target Branch (optional)");
    const targetBranchCombo = createHudElement("div", "hud-target-branch-combo");
    const targetBranchInput = createHudElement("input", "hud-input");
    targetBranchInput.placeholder = "Same as mix branch (or e.g. preview, feature/...)";
    targetBranchInput.value = config.targetBranch || "";
    const initialBase = normalizeBranchForMergeUi(config.branch);
    const initialTarget = normalizeBranchForMergeUi(config.targetBranch);
    const initialBusy = state.status === "MIXING" || state.status === "PATCHING";
    const targetBranchClearBtn = createHudElement("button", "hud-target-clear-btn", "\xD7");
    targetBranchClearBtn.type = "button";
    targetBranchClearBtn.title = "Clear Target Branch (reset to base branch)";
    targetBranchClearBtn.setAttribute("aria-label", "Clear Target Branch");
    targetBranchClearBtn.style.display = initialTarget ? "inline-flex" : "none";
    targetBranchClearBtn.disabled = initialBusy;
    const initialCanAdopt = isAdoptTargetButtonEnabled(
      { branch: initialBase, targetBranch: initialTarget },
      state.status
    );
    const targetBranchAdoptBtn = createHudElement("button", "hud-target-adopt-btn", "\u2190");
    targetBranchAdoptBtn.type = "button";
    targetBranchAdoptBtn.setAttribute("aria-label", "Adopt Target Branch as active Branch");
    targetBranchAdoptBtn.disabled = !initialCanAdopt;
    targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
      baseBranch: initialBase,
      targetBranch: initialTarget,
      isBusy: initialBusy
    });
    const initialCanMerge = isMergeButtonEnabled({ branch: initialBase, targetBranch: initialTarget }, state.status);
    const mergeBumpSelect = createHudElement("select", "hud-merge-bump-select");
    mergeBumpSelect.setAttribute("aria-label", "Release version bump for Squash and Merge");
    mergeBumpSelect.title = "Release bump tag: Auto (CI default), Minor, Major, Patch, or No Bump";
    const bumpOptions = [
      { value: "auto", label: "Auto" },
      { value: "minor", label: "Minor" },
      { value: "major", label: "Major" },
      { value: "patch", label: "Patch" },
      { value: "none", label: "No Bump" }
    ];
    for (const opt of bumpOptions) {
      const optEl = createHudElement("option", void 0, opt.label);
      optEl.value = opt.value;
      mergeBumpSelect.appendChild(optEl);
    }
    mergeBumpSelect.value = "auto";
    mergeBumpSelect.disabled = !initialCanMerge;
    const mergeBranchBtn = createHudElement("button", "hud-btn hud-merge-btn", "\u{1F500}");
    mergeBranchBtn.type = "button";
    mergeBranchBtn.setAttribute("aria-label", "Squash and merge target branch into base branch");
    mergeBranchBtn.setAttribute("aria-expanded", "false");
    mergeBranchBtn.disabled = !initialCanMerge;
    mergeBranchBtn.title = buildMergeButtonTooltip({
      baseBranch: initialBase,
      targetBranch: initialTarget,
      bump: "auto",
      isBusy: initialBusy
    });
    targetBranchCombo.appendChild(targetBranchInput);
    targetBranchCombo.appendChild(targetBranchClearBtn);
    targetBranchCombo.appendChild(targetBranchAdoptBtn);
    targetBranchCombo.appendChild(mergeBumpSelect);
    targetBranchCombo.appendChild(mergeBranchBtn);
    targetBranchRow.appendChild(targetBranchLabel);
    targetBranchRow.appendChild(targetBranchCombo);
    branchGrid.appendChild(branchRow);
    branchGrid.appendChild(targetBranchRow);
    body.appendChild(branchGrid);
    const mergeConfirm = buildHudMergeConfirmBar();
    body.appendChild(mergeConfirm.mergeConfirmBar);
    const scopeGrid = createHudElement("div", "hud-scope-grid");
    const pathsRow = createHudElement("div", "hud-form-row");
    const pathsHeader = createHudElement("div", "hud-label-row");
    const pathsLabel = createHudElement("span", "hud-label", "Include Paths");
    pathsLabel.title = "Include Paths (comma-separated, optional; prefix with ! to exclude)";
    const onlyIncludePathsLabel = createHudElement("label", "hud-inline-check");
    const onlyIncludePathsCheck = createHudElement("input");
    onlyIncludePathsCheck.type = "checkbox";
    onlyIncludePathsCheck.checked = config.onlyIncludePaths !== false;
    onlyIncludePathsLabel.title = onlyIncludePathsCheck.checked ? "Exclusive folder filter: mix only files inside Include Paths (intersects Only Last Commits)" : "Additive folders: add positive Include Paths on top of repo / Only Last Commits";
    onlyIncludePathsLabel.appendChild(onlyIncludePathsCheck);
    onlyIncludePathsLabel.appendChild(createHudElement("span", void 0, "Only these folders"));
    pathsHeader.appendChild(pathsLabel);
    pathsHeader.appendChild(onlyIncludePathsLabel);
    const includePathsInput = createHudElement("input", "hud-input");
    includePathsInput.placeholder = "e.g. src/, packages/edge-worker/";
    includePathsInput.value = (config.includePaths || []).join(", ");
    pathsRow.appendChild(pathsHeader);
    pathsRow.appendChild(includePathsInput);
    const limits = getActivePlatformLimits();
    const maxChunkRow = createHudElement("div", "hud-form-row");
    const maxChunkLabel = createHudElement(
      "span",
      "hud-label",
      `Max Chunk Chars (${limits.label}: ${limits.defaultChars.toLocaleString()}, Max ${limits.maxParts} Parts)`
    );
    const maxChunkCharsInput = createHudElement("input", "hud-input");
    maxChunkCharsInput.type = "number";
    maxChunkCharsInput.min = "10000";
    maxChunkCharsInput.max = String(limits.hardLimit);
    maxChunkCharsInput.value = String(config.maxChunkChars || limits.defaultChars);
    maxChunkRow.appendChild(maxChunkLabel);
    maxChunkRow.appendChild(maxChunkCharsInput);
    scopeGrid.appendChild(pathsRow);
    scopeGrid.appendChild(maxChunkRow);
    body.appendChild(scopeGrid);
    let maxTotalCharsLabel;
    let maxTotalCharsInput;
    if (limits.defaultTotalChars !== void 0) {
      const effectiveTotal = clampPlatformTotalChars(config.maxTotalChars ?? limits.defaultTotalChars, limits.platform) ?? limits.defaultTotalChars;
      const maxTotalRow = createHudElement("div", "hud-form-row");
      maxTotalCharsLabel = createHudElement("span", "hud-label", formatAiStudioTotalBudgetLabel(effectiveTotal));
      maxTotalCharsLabel.title = "Cumulative AI Studio context budget across all primary RepoMix parts (~3.2 chars/token; recommended <= 2,800,000 chars / ~875k tok for 1M-window chats)";
      maxTotalCharsInput = createHudElement("input", "hud-input");
      maxTotalCharsInput.type = "number";
      maxTotalCharsInput.min = String(limits.minTotalChars ?? 2e5);
      maxTotalCharsInput.max = String(limits.maxTotalCharsLimit ?? 64e5);
      maxTotalCharsInput.step = "100000";
      maxTotalCharsInput.value = String(effectiveTotal);
      maxTotalRow.appendChild(maxTotalCharsLabel);
      maxTotalRow.appendChild(maxTotalCharsInput);
      body.appendChild(maxTotalRow);
    }
    const includeFilesRow = createHudElement("div", "hud-form-row");
    const includeFilesHeader = createHudElement("div", "hud-label-row");
    const includeFilesLabel = createHudElement("span", "hud-label", "Additional Files (comma-separated, exact paths)");
    includeFilesLabel.title = "Additional Files (comma-separated, exact paths)";
    const initialEmptyFilesWarning = config.onlyIncludeFiles === true && (!config.includeFiles || config.includeFiles.length === 0);
    const onlyIncludeFilesLabel = createHudElement(
      "label",
      initialEmptyFilesWarning ? "hud-inline-check warning" : "hud-inline-check"
    );
    const onlyIncludeFilesCheck = createHudElement("input");
    onlyIncludeFilesCheck.type = "checkbox";
    onlyIncludeFilesCheck.checked = config.onlyIncludeFiles === true;
    onlyIncludeFilesLabel.title = initialEmptyFilesWarning ? '\u26A0\uFE0F Additional Files is empty \u2014 "Only these files" has no effect until you enter at least one exact file path' : onlyIncludeFilesCheck.checked ? 'Mix only Additional Files (or union with Include Paths if "Only these folders" is also checked)' : "Additive files: force-include Additional Files alongside the rest of the mix (bypasses .repomixignore)";
    onlyIncludeFilesLabel.appendChild(onlyIncludeFilesCheck);
    onlyIncludeFilesLabel.appendChild(createHudElement("span", void 0, "Only these files"));
    const includeFilesChecksGroup = createHudElement("div", "hud-inline-checks-group");
    const includeFilesRelatedDisabled = !onlyIncludeFilesCheck.checked;
    const includeFilesRelatedLabel = createHudElement(
      "label",
      includeFilesRelatedDisabled ? "hud-inline-check disabled" : "hud-inline-check"
    );
    const includeFilesRelatedCheck = createHudElement("input");
    includeFilesRelatedCheck.type = "checkbox";
    includeFilesRelatedCheck.checked = config.includeFilesRelated === true;
    includeFilesRelatedCheck.disabled = includeFilesRelatedDisabled;
    includeFilesRelatedLabel.title = includeFilesRelatedDisabled ? 'Enable "Only these files" first to also include co-located tests & package manifests for Additional Files' : initialEmptyFilesWarning ? "\u26A0\uFE0F Additional Files is empty \u2014 enter at least one exact file path so related tests & manifests can be resolved" : includeFilesRelatedCheck.checked ? "Also includes co-located tests, conventional tests & ancestor manifests related to Additional Files" : "Include co-located tests, conventional tests & ancestor manifests related to Additional Files";
    includeFilesRelatedLabel.appendChild(includeFilesRelatedCheck);
    includeFilesRelatedLabel.appendChild(createHudElement("span", void 0, "+ Related files"));
    includeFilesChecksGroup.appendChild(onlyIncludeFilesLabel);
    includeFilesChecksGroup.appendChild(includeFilesRelatedLabel);
    includeFilesHeader.appendChild(includeFilesLabel);
    includeFilesHeader.appendChild(includeFilesChecksGroup);
    const includeFilesInput = createHudElement("input", "hud-input");
    includeFilesInput.placeholder = "e.g. README.md, shared/types.ts";
    includeFilesInput.value = (config.includeFiles || []).join(", ");
    includeFilesRow.appendChild(includeFilesHeader);
    includeFilesRow.appendChild(includeFilesInput);
    body.appendChild(includeFilesRow);
    const workerUrlRow = createHudElement("div", "hud-form-row");
    const workerUrlLabel = createHudElement("span", "hud-label", "Worker URL");
    workerUrlLabel.title = "Worker URL (Edge Worker Endpoint)";
    const workerUrlInput = createHudElement("input", "hud-input");
    workerUrlInput.type = "url";
    workerUrlInput.placeholder = "https://<your-worker>.workers.dev";
    workerUrlInput.value = config.workerUrl;
    workerUrlInput.style.minWidth = "0";
    workerUrlRow.appendChild(workerUrlLabel);
    workerUrlRow.appendChild(workerUrlInput);
    body.appendChild(workerUrlRow);
    const secretGrid = createHudElement("div", "hud-form-grid");
    const secretRow = createHudElement("div", "hud-form-row");
    const secretLabel = createHudElement("span", "hud-label", "Worker Secret (WORKER_SECRET)");
    const secretInput = createHudElement("input", "hud-input");
    secretInput.type = "password";
    secretInput.value = config.workerSecret;
    secretRow.appendChild(secretLabel);
    secretRow.appendChild(secretInput);
    const oidRow = createHudElement("div", "hud-form-row");
    const oidLabel = createHudElement("span", "hud-label", "Head OID (Optimistic Concurrency)");
    const oidBadge = createHudElement("div", "hud-badge-oid", state.headOid || "(Not mixed yet)");
    oidRow.appendChild(oidLabel);
    oidRow.appendChild(oidBadge);
    secretGrid.appendChild(secretRow);
    secretGrid.appendChild(oidRow);
    body.appendChild(secretGrid);
    return {
      repoOwnerGrid,
      ownerRow,
      inputCombo,
      repoInput,
      repoHistoryBtn,
      repoHistoryMenu,
      ownerInput,
      branchInput,
      targetBranchInput,
      targetBranchClearBtn,
      targetBranchAdoptBtn,
      mergeBranchBtn,
      mergeBumpSelect,
      ...mergeConfirm,
      includePathsInput,
      onlyIncludePathsCheck,
      onlyIncludePathsLabel,
      includeFilesInput,
      onlyIncludeFilesCheck,
      onlyIncludeFilesLabel,
      includeFilesRelatedCheck,
      includeFilesRelatedLabel,
      maxChunkCharsInput,
      ...maxTotalCharsInput ? { maxTotalCharsInput, maxTotalCharsLabel } : {},
      workerUrlInput,
      secretInput,
      oidBadge
    };
  }

  // src/ui/hudDomTree.ts
  function buildHudMixTogglesAndQueueSection(body, config, state) {
    const actionRow = createHudElement("div");
    actionRow.style.cssText = "display: flex; gap: 8px;";
    const mixBtn = createHudElement("button", "hud-btn hud-btn-primary", "\u{1F4E6} Load Repo Mix (/api/mix)");
    mixBtn.style.flex = "1";
    actionRow.appendChild(mixBtn);
    const continueMixBtn = createHudElement("button", "hud-btn hud-btn-secondary", "\u23ED\uFE0F Next Parts");
    continueMixBtn.type = "button";
    continueMixBtn.style.display = "none";
    actionRow.appendChild(continueMixBtn);
    const batchFormulaBtn = createHudElement("button", "hud-btn hud-btn-secondary", "\u{1F9E9} Batch Formula");
    batchFormulaBtn.title = "Insert optimal V2 integratable batch prompt formula into chat";
    actionRow.appendChild(batchFormulaBtn);
    body.appendChild(actionRow);
    const togglesRow = createHudElement("div", "hud-toggles-row");
    const togglesCluster = createHudElement("div", "hud-toggle-cluster");
    const recentCommitsLabel = createHudElement("label", "hud-toggle-label");
    recentCommitsLabel.title = "Include volatile files & last commits in RepoMix";
    const recentCommitsCheck = createHudElement("input");
    recentCommitsCheck.type = "checkbox";
    recentCommitsCheck.checked = config.includeRecentCommits === true;
    const recentCommitsText = createHudElement("span", void 0, "\u{1F552} Last Commits");
    recentCommitsLabel.appendChild(recentCommitsCheck);
    recentCommitsLabel.appendChild(recentCommitsText);
    const onlyLastCommitsLabel = createHudElement("label", "hud-toggle-label");
    onlyLastCommitsLabel.title = "Include only files changed by the last N commits in RepoMix";
    const onlyLastCommitsCheck = createHudElement("input");
    onlyLastCommitsCheck.type = "checkbox";
    onlyLastCommitsCheck.checked = config.onlyLastCommits === true;
    const onlyLastCommitsText = createHudElement("span", void 0, "\u{1F552} Only Last Commits");
    onlyLastCommitsLabel.appendChild(onlyLastCommitsCheck);
    onlyLastCommitsLabel.appendChild(onlyLastCommitsText);
    const lastCommitsCountInput = createHudElement("input", "hud-input hud-commits-count");
    lastCommitsCountInput.type = "number";
    lastCommitsCountInput.min = String(MIN_LAST_COMMITS_COUNT);
    lastCommitsCountInput.max = String(MAX_LAST_COMMITS_COUNT);
    lastCommitsCountInput.value = String(config.lastCommitsCount);
    lastCommitsCountInput.disabled = config.onlyLastCommits !== true;
    togglesCluster.appendChild(recentCommitsLabel);
    togglesCluster.appendChild(onlyLastCommitsLabel);
    togglesCluster.appendChild(lastCommitsCountInput);
    const retryIndicator = createHudElement(
      "span",
      "hud-retry-pill",
      state.retryCount > 0 ? `Repair #${state.retryCount}` : ""
    );
    retryIndicator.style.display = state.retryCount > 0 ? "inline-block" : "none";
    togglesRow.appendChild(togglesCluster);
    togglesRow.appendChild(retryIndicator);
    body.appendChild(togglesRow);
    const onlyDisabled = config.onlyLastCommits !== true;
    const onlyOptionsRow = createHudElement("div", "hud-only-options-row");
    const onlyLabelClass = onlyDisabled ? "hud-toggle-label disabled" : "hud-toggle-label";
    const includeDiffsLabel = createHudElement("label", onlyLabelClass);
    includeDiffsLabel.title = "Include capped commit diff in Part 1 (Only Last Commits mode)";
    const includeDiffsCheck = createHudElement("input");
    includeDiffsCheck.type = "checkbox";
    includeDiffsCheck.checked = config.includeDiffs !== false;
    includeDiffsCheck.disabled = onlyDisabled;
    includeDiffsLabel.appendChild(includeDiffsCheck);
    includeDiffsLabel.appendChild(createHudElement("span", void 0, "\u{1F4C4} Commit Diff"));
    const includeRelatedFilesLabel = createHudElement("label", onlyLabelClass);
    includeRelatedFilesLabel.title = "Also include co-located tests & package manifests (Only Last Commits mode)";
    const includeRelatedFilesCheck = createHudElement("input");
    includeRelatedFilesCheck.type = "checkbox";
    includeRelatedFilesCheck.checked = config.includeRelatedFiles === true;
    includeRelatedFilesCheck.disabled = onlyDisabled;
    includeRelatedFilesLabel.appendChild(includeRelatedFilesCheck);
    includeRelatedFilesLabel.appendChild(createHudElement("span", void 0, "\u{1F517} Related Files"));
    onlyOptionsRow.appendChild(includeDiffsLabel);
    onlyOptionsRow.appendChild(includeRelatedFilesLabel);
    body.appendChild(onlyOptionsRow);
    const ignoreTogglesRow = createHudElement("div", "hud-ignore-toggles-row");
    const disableRepomixIgnoreLabel = createHudElement("label", "hud-toggle-label");
    disableRepomixIgnoreLabel.title = config.onlyLastCommits ? "Auto-enabled in Only Last Commits mode: skips .repomixignore so changed files are not hidden (uncheck to re-apply)" : "Disable .repomixignore rules when loading Repo Mix";
    const disableRepomixIgnoreCheck = createHudElement("input");
    disableRepomixIgnoreCheck.type = "checkbox";
    disableRepomixIgnoreCheck.checked = config.disableRepomixIgnore === true;
    const disableRepomixIgnoreText = createHudElement("span", void 0, "\u{1F6AB} .repomixignore");
    disableRepomixIgnoreLabel.appendChild(disableRepomixIgnoreCheck);
    disableRepomixIgnoreLabel.appendChild(disableRepomixIgnoreText);
    const disableRepomixIgnoreCfLabel = createHudElement("label", "hud-toggle-label");
    disableRepomixIgnoreCfLabel.title = config.onlyLastCommits ? "Auto-enabled in Only Last Commits mode: skips .repomixignore.cf so changed files are not hidden (uncheck to re-apply; generated bundles stay blocked)" : "Disable .repomixignore.cf rules when loading Repo Mix";
    const disableRepomixIgnoreCfCheck = createHudElement("input");
    disableRepomixIgnoreCfCheck.type = "checkbox";
    disableRepomixIgnoreCfCheck.checked = config.disableRepomixIgnoreCf === true;
    const disableRepomixIgnoreCfText = createHudElement("span", void 0, "\u{1F6AB} .repomixignore.cf");
    disableRepomixIgnoreCfLabel.appendChild(disableRepomixIgnoreCfCheck);
    disableRepomixIgnoreCfLabel.appendChild(disableRepomixIgnoreCfText);
    ignoreTogglesRow.appendChild(disableRepomixIgnoreLabel);
    ignoreTogglesRow.appendChild(disableRepomixIgnoreCfLabel);
    body.appendChild(ignoreTogglesRow);
    const queueHeaderRow = createHudElement("div", "hud-queue-header-wrap");
    const queueTitleRow = createHudElement("div", "hud-queue-title-row");
    const queueTitleLeft = createHudElement("div", "hud-queue-title-left");
    const queueLabel = createHudElement("span", "hud-label", "Harvested Patches");
    const queueHistoryMeta = createHudElement("span", "hud-queue-history-meta", "");
    queueHistoryMeta.style.display = "none";
    queueTitleLeft.appendChild(queueLabel);
    queueTitleLeft.appendChild(queueHistoryMeta);
    const exportQueueBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-export-queue-btn", "\u{1F4E6} Export V2");
    exportQueueBtn.type = "button";
    exportQueueBtn.disabled = true;
    exportQueueBtn.title = "Inspect or export consolidated active queue as canonical V2 Patch JSON";
    exportQueueBtn.setAttribute("aria-label", "Export consolidated V2 Patch JSON");
    exportQueueBtn.setAttribute("aria-expanded", "false");
    queueTitleRow.appendChild(queueTitleLeft);
    queueTitleRow.appendChild(exportQueueBtn);
    const queueActions = createHudElement("div", "hud-queue-actions-row");
    const checkAllBtn = createHudElement("button", "hud-btn hud-btn-secondary", "\u{1F50D} Check All");
    checkAllBtn.type = "button";
    checkAllBtn.style.cssText = "padding: 3px 8px; font-size: 11px; white-space: nowrap;";
    checkAllBtn.title = "Run holistic preflight check on all queued snippets (dry-run)";
    checkAllBtn.setAttribute("aria-label", "Check All (holistic dry-run)");
    const applyAllBtn = createHudElement("button", "hud-btn hud-btn-primary", "\u26A1 Apply All");
    applyAllBtn.type = "button";
    applyAllBtn.style.cssText = "padding: 3px 8px; font-size: 11px; white-space: nowrap;";
    applyAllBtn.title = "Validate and apply all queued patches as a batch";
    applyAllBtn.setAttribute("aria-label", "Apply All");
    const undoApplyBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-btn-icon-sm", "\u21A9");
    undoApplyBtn.type = "button";
    undoApplyBtn.disabled = true;
    undoApplyBtn.title = "Nothing to undo";
    undoApplyBtn.setAttribute("aria-label", "Undo last apply");
    const redoApplyBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-btn-icon-sm", "\u21AA");
    redoApplyBtn.type = "button";
    redoApplyBtn.disabled = true;
    redoApplyBtn.title = "Nothing to redo";
    redoApplyBtn.setAttribute("aria-label", "Redo apply");
    const isRevertMode = config.undoMode === "revert_commit";
    const undoModeBtn = createHudElement(
      "button",
      isRevertMode ? "hud-btn hud-btn-secondary hud-btn-icon-sm hud-undo-mode-btn revert-commit" : "hud-btn hud-btn-secondary hud-btn-icon-sm hud-undo-mode-btn",
      "\u{1F6E1}\uFE0F"
    );
    undoModeBtn.type = "button";
    undoModeBtn.setAttribute("aria-pressed", isRevertMode ? "true" : "false");
    undoModeBtn.setAttribute("aria-label", "Toggle Undo Mode");
    undoModeBtn.title = isRevertMode ? "Undo Mode: Safe Revert Commit (non-destructive forward commit \u2014 click to switch to Fast Ref Reset)" : "Undo Mode: Fast Ref Reset (force-moves ref \u2014 click to switch to Safe Revert Commit)";
    const clearQueueBtn = createHudElement("button", "hud-btn hud-btn-secondary", "\u{1F5D1}\uFE0F Clear");
    clearQueueBtn.type = "button";
    clearQueueBtn.style.cssText = "padding: 3px 8px; font-size: 11px; white-space: nowrap; margin-left: auto;";
    clearQueueBtn.title = "Clear all harvested patches from queue";
    clearQueueBtn.setAttribute("aria-label", "Clear Queue");
    queueActions.appendChild(checkAllBtn);
    queueActions.appendChild(applyAllBtn);
    queueActions.appendChild(undoApplyBtn);
    queueActions.appendChild(redoApplyBtn);
    queueActions.appendChild(undoModeBtn);
    queueActions.appendChild(clearQueueBtn);
    queueHeaderRow.appendChild(queueTitleRow);
    queueHeaderRow.appendChild(queueActions);
    body.appendChild(queueHeaderRow);
    const patchQueueEl = createHudElement("div", "hud-patch-queue");
    const emptyQueueMsg = createHudElement("div", void 0, "No patches harvested from chat yet.");
    emptyQueueMsg.style.cssText = "color: #64748b; font-size: 11px; text-align: center; padding: 6px;";
    patchQueueEl.appendChild(emptyQueueMsg);
    body.appendChild(patchQueueEl);
    const statusBox = createHudElement("div", "hud-status-box idle", state.statusMessage);
    body.appendChild(statusBox);
    return {
      mixBtn,
      batchFormulaBtn,
      continueMixBtn,
      recentCommitsCheck,
      onlyLastCommitsCheck,
      lastCommitsCountInput,
      includeDiffsCheck,
      includeDiffsLabel,
      includeRelatedFilesCheck,
      includeRelatedFilesLabel,
      disableRepomixIgnoreCheck,
      disableRepomixIgnoreLabel,
      disableRepomixIgnoreCfCheck,
      disableRepomixIgnoreCfLabel,
      retryIndicator,
      queueHistoryMeta,
      exportQueueBtn,
      checkAllBtn,
      applyAllBtn,
      undoApplyBtn,
      redoApplyBtn,
      undoModeBtn,
      clearQueueBtn,
      patchQueueEl,
      emptyQueueMsg,
      statusBox
    };
  }
  function buildHudDomTree(config, state) {
    const shell = buildHudHostShellSection(config);
    const form = buildHudRepoFormSection(shell.body, config, state, shell.initialFullRepo);
    const controls = buildHudMixTogglesAndQueueSection(shell.body, config, state);
    shell.panel.appendChild(shell.body);
    shell.shadowRoot.appendChild(shell.panel);
    return {
      host: shell.host,
      shadowRoot: shell.shadowRoot,
      trigger: shell.trigger,
      triggerDot: shell.triggerDot,
      triggerUpdateGlyph: shell.triggerUpdateGlyph,
      triggerBadge: shell.triggerBadge,
      panel: shell.panel,
      header: shell.header,
      title: shell.title,
      updateCheckBtn: shell.updateCheckBtn,
      updateBanner: shell.updateBanner,
      updateBannerText: shell.updateBannerText,
      updateBannerBtn: shell.updateBannerBtn,
      deployMonitorSlot: shell.deployMonitorSlot,
      ciChecksSlot: shell.ciChecksSlot,
      closeBtn: shell.closeBtn,
      ...form,
      ...controls
    };
  }

  // src/ui/updateBanner.ts
  var TRANSIENT_MESSAGE_MS = 6e3;
  var TRIGGER_UPDATE_SUFFIX_RX = /\s*—\s*⬆ Update v[^\s]+ available$/;
  function toggleElementClass(el, className, enabled) {
    if (!el) return;
    if (el.classList && typeof el.classList.toggle === "function") {
      el.classList.toggle(className, enabled);
      return;
    }
    const tokens = (el.className || "").split(/\s+/).filter(Boolean);
    const exists = tokens.includes(className);
    if (enabled && !exists) {
      tokens.push(className);
    } else if (!enabled && exists) {
      const idx = tokens.indexOf(className);
      if (idx >= 0) tokens.splice(idx, 1);
    }
    el.className = tokens.join(" ");
  }
  function initHudUpdateBanner(dom, deps = {}) {
    const check = deps.check ?? checkForScriptUpdate;
    const getLastVersion = deps.getLastVersion ?? getLastExecutedVersion;
    const setLastVersion = deps.setLastVersion ?? setLastExecutedVersion;
    const getCachedLatest = deps.getCachedLatest ?? getCachedLatestVersion;
    const setCachedLatest = deps.setCachedLatest ?? setCachedLatestVersion;
    const getCachedLatestSha = deps.getCachedLatestSha ?? getCachedLatestCommitSha;
    const setCachedLatestSha = deps.setCachedLatestSha ?? setCachedLatestCommitSha;
    const getRunningVersion = deps.getRunningVersion ?? getRunningScriptVersion;
    const reload = deps.reload ?? (() => {
      try {
        if (typeof window !== "undefined" && window.location && typeof window.location.reload === "function") {
          window.location.reload();
          return;
        }
      } catch {
      }
      if (typeof location !== "undefined" && typeof location.reload === "function") {
        location.reload();
      }
    });
    let hideTimer = null;
    let currentAction = null;
    let installUrl = "";
    let installVersion = "";
    let installCommitSha = "";
    let lastNotifiedPublishedVersion = "";
    let lastWorkerStatus;
    const runningVersion = (getRunningVersion() || "").trim();
    const baseHeaderTitle = runningVersion ? `Check published userscript version (running v${runningVersion})` : "Check published userscript version";
    dom.updateCheckBtn.title = baseHeaderTitle;
    dom.updateBanner.style.display = "none";
    const setUpdateWaitingIndicator = (latestVersion) => {
      const waiting = (latestVersion || "").trim();
      const hasWaiting = Boolean(waiting);
      toggleElementClass(dom.updateCheckBtn, "has-update", hasWaiting);
      dom.updateCheckBtn.title = hasWaiting ? `Update available: v${waiting}${runningVersion ? ` (running v${runningVersion})` : ""} \u2014 click to install or re-check` : baseHeaderTitle;
      dom.updateCheckBtn.setAttribute?.(
        "aria-label",
        hasWaiting ? `Update available: v${waiting}` : "Check published userscript version"
      );
      if (dom.trigger) {
        toggleElementClass(dom.trigger, "has-update", hasWaiting);
        if (hasWaiting) {
          dom.trigger.setAttribute?.("data-update-version", waiting);
        } else {
          dom.trigger.removeAttribute?.("data-update-version");
        }
        const cleanBaseTitle = (dom.trigger.title || "Gemini Edge HUD").replace(TRIGGER_UPDATE_SUFFIX_RX, "").trim();
        dom.trigger.title = hasWaiting ? `${cleanBaseTitle} \u2014 \u2B06 Update v${waiting} available` : cleanBaseTitle;
        dom.trigger.setAttribute?.(
          "aria-label",
          hasWaiting ? `Toggle Gemini Edge HUD (update v${waiting} available)` : "Toggle Gemini Edge HUD"
        );
      }
    };
    let dismissBtn = null;
    if (typeof document !== "undefined" && typeof dom.updateBanner?.appendChild === "function") {
      dismissBtn = document.createElement("button");
      dismissBtn.className = "hud-banner-dismiss-btn";
      dismissBtn.textContent = "\xD7";
      dismissBtn.title = "Dismiss";
      dismissBtn.type = "button";
      dismissBtn.style.display = "none";
      dismissBtn.addEventListener("click", (e) => {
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
      installUrl = "";
      installVersion = "";
      installCommitSha = "";
      currentAction = null;
      if (dismissBtn) {
        dismissBtn.style.display = "none";
      }
      dom.updateBanner.style.display = "none";
    };
    const show = (message, tone, action, persistent = false) => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      currentAction = action ?? null;
      installUrl = action?.url || "";
      installVersion = action?.version || "";
      installCommitSha = action?.commitSha || "";
      dom.updateBanner.className = `hud-update-banner ${tone}`;
      dom.updateBannerText.textContent = message;
      dom.updateBannerBtn.textContent = action ? action.label : "\xD7";
      dom.updateBannerBtn.className = action?.className ? `hud-btn ${action.className}` : "hud-btn hud-btn-primary";
      dom.updateBannerBtn.title = action ? action.onClick ? action.label : "Open the Tampermonkey update page" : "Dismiss";
      if (dismissBtn) {
        dismissBtn.style.display = action ? "inline-flex" : "none";
      }
      dom.updateBanner.style.display = "flex";
      if (!persistent) {
        hideTimer = setTimeout(hide, TRANSIENT_MESSAGE_MS);
      }
    };
    const formatAvailableUpdateText = (currentVer, latestVer, workerStatus) => {
      const base = `\u2B06 HUD v${latestVer} is available (running v${currentVer}).`;
      const warning = evaluateWorkerSkewWarning(latestVer, workerStatus);
      return warning ? `${base} \u26A0\uFE0F ${warning}` : base;
    };
    const showAvailableUpdate = (currentVer, latestVer, commitSha, workerStatus) => {
      const cleanSha = (commitSha || "").trim();
      if (workerStatus !== void 0) {
        lastWorkerStatus = workerStatus;
      }
      const effectiveWorkerStatus = workerStatus !== void 0 ? workerStatus : lastWorkerStatus;
      lastNotifiedPublishedVersion = latestVer;
      setUpdateWaitingIndicator(latestVer);
      show(
        formatAvailableUpdateText(currentVer, latestVer, effectiveWorkerStatus),
        "update",
        {
          label: `\u2B06 Install v${latestVer}`,
          url: buildUpdateUrl(latestVer, cleanSha || void 0),
          version: latestVer,
          commitSha: cleanSha || void 0
        },
        true
      );
    };
    dom.updateBannerBtn.addEventListener("click", () => {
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
      hide();
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(targetUrl, "_blank", "noopener");
      }
      show(
        targetVersion ? `\u2139\uFE0F Reload this page after installing v${targetVersion} to activate it.` : "\u2139\uFE0F Reload this page after installing to activate the updated interface.",
        "ok",
        {
          label: "\u{1F504} Reload",
          className: "hud-btn-primary hud-btn-reload",
          onClick: () => {
            hide();
            reload();
          }
        },
        true
      );
    });
    const runCheck = async (force, startup = false) => {
      dom.updateCheckBtn.disabled = true;
      try {
        const info = await check(startup ? { force, startup: true } : { force });
        if (!info) return;
        if (!info.currentVersion) {
          const message = `\u26A0\uFE0F Running version unknown \u2014 published is v${info.latestVersion}. Reinstall the userscript if this persists.`;
          if (force) {
            show(message, "error", void 0, true);
          } else {
            console.warn("[Gemini Edge HUD]", message);
          }
          return;
        }
        if (info.hasUpdate) {
          if (info.commitSha) {
            setCachedLatestSha(info.commitSha);
          }
          const workerStatus = info.liveWorkerVersion !== void 0 || info.workerReachable !== void 0 || info.workerCheckError !== void 0 ? {
            liveWorkerVersion: info.liveWorkerVersion,
            workerReachable: info.workerReachable,
            workerCheckError: info.workerCheckError
          } : void 0;
          showAvailableUpdate(info.currentVersion, info.latestVersion, info.commitSha, workerStatus);
        } else {
          setCachedLatestSha("");
          setUpdateWaitingIndicator(null);
          if (force) {
            show(`\u2705 HUD is up to date (v${info.currentVersion}).`, "ok");
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[Gemini Edge HUD] Update check failed:", err);
        if (force) show(`\u26A0\uFE0F Update check failed: ${message}`, "error");
      } finally {
        dom.updateCheckBtn.disabled = false;
      }
    };
    dom.updateCheckBtn.addEventListener("click", () => {
      void runCheck(true);
    });
    if (runningVersion) {
      const lastExecuted = (getLastVersion() || "").trim();
      if (!lastExecuted) {
        setLastVersion(runningVersion);
      } else if (lastExecuted !== runningVersion) {
        setLastVersion(runningVersion);
        const isUpgrade = isLegacyV2Running(lastExecuted, runningVersion) || compareVersions(runningVersion, lastExecuted) > 0;
        if (isUpgrade) {
          show(`\u2705 Updated to v${runningVersion}.`, "ok");
        }
      }
      const cachedLatest = (getCachedLatest() || "").trim();
      if (cachedLatest) {
        const cachedState = evaluateUpdateState(runningVersion, cachedLatest);
        if (cachedState.hasUpdate) {
          const cachedSha = (getCachedLatestSha() || "").trim();
          showAvailableUpdate(cachedState.currentVersion, cachedState.latestVersion, cachedSha || void 0);
        } else {
          setCachedLatest("");
          setCachedLatestSha("");
          setUpdateWaitingIndicator(null);
        }
      }
    }
    void runCheck(false, true);
    return {
      notifyPublishedVersion: (publishedVersion, commitSha, workerStatus) => {
        const latest = (publishedVersion || "").trim();
        const sha = (commitSha || "").trim();
        if (!latest || !runningVersion) return;
        const evaluated = evaluateUpdateState(runningVersion, latest);
        if (!evaluated.hasUpdate) return;
        const cmp = lastNotifiedPublishedVersion ? compareVersions(evaluated.latestVersion, lastNotifiedPublishedVersion) : 1;
        if (cmp < 0) return;
        if (workerStatus !== void 0) {
          lastWorkerStatus = workerStatus;
        }
        setCachedLatest(latest);
        if (sha) {
          setCachedLatestSha(sha);
        } else if (cmp > 0) {
          setCachedLatestSha("");
        }
        setUpdateWaitingIndicator(evaluated.latestVersion);
        if (cmp === 0) {
          if (sha && currentAction && !currentAction.onClick && installUrl && sha !== installCommitSha) {
            const nextUrl = buildUpdateUrl(evaluated.latestVersion, sha);
            installCommitSha = sha;
            installUrl = nextUrl;
            currentAction.url = nextUrl;
          }
          if (workerStatus !== void 0 && dom.updateBanner.style.display !== "none" && currentAction && !currentAction.onClick && installVersion === evaluated.latestVersion) {
            dom.updateBannerText.textContent = formatAvailableUpdateText(
              evaluated.currentVersion,
              evaluated.latestVersion,
              workerStatus
            );
          }
          return;
        }
        showAvailableUpdate(evaluated.currentVersion, evaluated.latestVersion, sha || void 0, workerStatus);
      }
    };
  }

  // src/ui/hudDeployMonitorDom.ts
  function createDeployMonitorState() {
    return {
      polling: false,
      pollTimer: null,
      pollCount: 0,
      inFlight: false,
      cycleToken: 0,
      activeRunUrl: "",
      mergeCommitOid: "",
      expectedBump: void 0,
      postCiStablePolls: 0,
      baselineWorkerVersion: "",
      baselineScriptVersion: "",
      lastLiveWorkerVersion: "",
      lastPublishedScriptVersion: "",
      lastRunsEtag: "",
      lastRun: null,
      lastPhase: "idle",
      currentAutoExpandKey: "",
      suppressedAutoExpandKey: ""
    };
  }
  function resetDeployTrackingFields(st) {
    st.mergeCommitOid = "";
    st.expectedBump = void 0;
    st.postCiStablePolls = 0;
    st.baselineWorkerVersion = "";
    st.baselineScriptVersion = "";
    st.lastRunsEtag = "";
    st.lastRun = null;
  }
  var DEFAULT_DEPLOY_MSG = "Self-dev monitor active (auto-tracks after Merge into main).";
  function setDeploySummaryTooltip(summaryPill, summary) {
    summaryPill.title = summary ? `Self-Deploy status \u2014 ${summary}` : "Self-Deploy status";
  }
  function setDeployMessage(refs, text) {
    const nextText = text || DEFAULT_DEPLOY_MSG;
    const isIdle = !text || nextText === DEFAULT_DEPLOY_MSG;
    refs.msgEl.textContent = nextText;
    refs.msgEl.className = isIdle ? "hud-deploy-msg is-idle" : "hud-deploy-msg";
    refs.msgEl.style.display = isIdle ? "none" : "block";
  }
  function applyDeployExpandedState(bodyEl, toggleBtn, expanded) {
    bodyEl.className = expanded ? "hud-deploy-body" : "hud-deploy-body collapsed";
    toggleBtn.textContent = expanded ? "\u25BE" : "\u25B8";
    toggleBtn.setAttribute("aria-expanded", String(expanded));
  }
  function buildHudDeployMonitorDom(slot) {
    const card = createHudElement("div", "hud-deploy-monitor idle");
    const topRow = createHudElement("div", "hud-deploy-header");
    const titleCluster = createHudElement("div", "hud-deploy-title-cluster");
    const toggleBtn = createHudElement("button", "hud-deploy-toggle-btn", "\u25B8");
    toggleBtn.type = "button";
    toggleBtn.title = "Expand or collapse Self-Deploy monitor details";
    toggleBtn.setAttribute("aria-label", "Toggle Self-Deploy monitor details");
    toggleBtn.setAttribute("aria-expanded", "false");
    const titleEl = createHudElement("span", "hud-deploy-title", "\u{1F6F0}\uFE0F Self-Deploy");
    titleEl.title = "Self-Deploy Monitor: tracks GitHub Actions release, live Edge Worker /health, and published userscript";
    const infoBtn = createHudElement("button", "hud-info-sign", "i");
    infoBtn.type = "button";
    infoBtn.title = DEFAULT_DEPLOY_MSG;
    infoBtn.setAttribute("aria-label", DEFAULT_DEPLOY_MSG);
    const controls = createHudElement("div", "hud-deploy-controls");
    const summaryPill = createHudElement("span", "hud-deploy-pill idle", "Deploy: idle");
    setDeploySummaryTooltip(summaryPill, DEFAULT_DEPLOY_MSG);
    const openRunBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-deploy-mini-btn", "Logs \u2197");
    openRunBtn.type = "button";
    openRunBtn.style.display = "none";
    openRunBtn.title = "Open GitHub Actions workflow run";
    const checkBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-deploy-mini-btn", "\u21BB");
    checkBtn.type = "button";
    checkBtn.title = "Check GitHub Actions, live Worker /health, and published userscript";
    checkBtn.setAttribute("aria-label", "Check deploy status now");
    const stopBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-deploy-mini-btn", "\u25A0");
    stopBtn.type = "button";
    stopBtn.style.display = "none";
    stopBtn.title = "Stop auto-polling deploy status";
    stopBtn.setAttribute("aria-label", "Stop deploy polling");
    titleCluster.appendChild(toggleBtn);
    titleCluster.appendChild(titleEl);
    titleCluster.appendChild(infoBtn);
    controls.appendChild(summaryPill);
    controls.appendChild(checkBtn);
    controls.appendChild(stopBtn);
    topRow.appendChild(titleCluster);
    topRow.appendChild(controls);
    const pillsRowContainer = createHudElement("div", "hud-deploy-pills-row");
    const pillsRow = createHudElement("div", "hud-deploy-pills");
    const ciPill = createHudElement("span", "hud-deploy-pill idle", "CI: idle");
    ciPill.title = "GitHub Actions release-and-deploy workflow status";
    const workerPill = createHudElement("span", "hud-deploy-pill idle", "Worker: \u2014");
    workerPill.title = "Live Cloudflare Edge Worker /health version";
    const hudPill = createHudElement("span", "hud-deploy-pill idle", "HUD: \u2014");
    hudPill.title = "Published GitHub Release userscript version vs running version";
    pillsRow.appendChild(ciPill);
    pillsRow.appendChild(workerPill);
    pillsRow.appendChild(hudPill);
    pillsRowContainer.appendChild(pillsRow);
    pillsRowContainer.appendChild(openRunBtn);
    const msgEl = createHudElement("div", "hud-deploy-msg is-idle", DEFAULT_DEPLOY_MSG);
    msgEl.style.display = "none";
    const bodyEl = createHudElement("div", "hud-deploy-body collapsed");
    bodyEl.appendChild(pillsRowContainer);
    bodyEl.appendChild(msgEl);
    card.appendChild(topRow);
    card.appendChild(bodyEl);
    slot.textContent = "";
    slot.appendChild(card);
    return {
      card,
      toggleBtn,
      titleEl,
      infoBtn,
      summaryPill,
      openRunBtn,
      checkBtn,
      stopBtn,
      ciPill,
      workerPill,
      hudPill,
      msgEl,
      bodyEl
    };
  }
  function applyDeployCardAppearance(refs, phase, polling, pollCount, maxPolls) {
    refs.card.className = `hud-deploy-monitor ${phase}`;
    refs.stopBtn.style.display = polling ? "inline-flex" : "none";
    refs.titleEl.textContent = polling ? `\u{1F6F0}\uFE0F Self-Deploy (${pollCount}/${maxPolls})` : "\u{1F6F0}\uFE0F Self-Deploy";
  }
  function applyDeployEvalPills(refs, evalResult) {
    refs.summaryPill.className = `hud-deploy-pill ${evalResult.compactBadgeTone}`;
    refs.summaryPill.textContent = evalResult.compactBadgeText;
    setDeploySummaryTooltip(refs.summaryPill, evalResult.summaryMessage);
    refs.ciPill.className = `hud-deploy-pill ${evalResult.ciBadgeTone}`;
    refs.ciPill.textContent = evalResult.ciBadgeText;
    refs.workerPill.className = `hud-deploy-pill ${evalResult.workerBadgeTone}`;
    refs.workerPill.textContent = evalResult.workerBadgeText;
    refs.hudPill.className = `hud-deploy-pill ${evalResult.hudBadgeTone}`;
    refs.hudPill.textContent = evalResult.hudBadgeText;
    setDeployMessage(refs, evalResult.summaryMessage);
  }
  function applyDeployStartingPills(refs, options) {
    refs.summaryPill.className = "hud-deploy-pill info";
    refs.summaryPill.textContent = options.compactText || "Deploy: watching";
    setDeploySummaryTooltip(refs.summaryPill, options.message);
    refs.ciPill.className = "hud-deploy-pill info";
    refs.ciPill.textContent = options.ciText;
    refs.workerPill.className = "hud-deploy-pill info";
    refs.workerPill.textContent = options.workerText;
    refs.hudPill.className = "hud-deploy-pill info";
    refs.hudPill.textContent = options.hudText;
    setDeployMessage(refs, options.message);
  }
  function initDeployTrackingState(st, refs, params) {
    st.mergeCommitOid = params.mergeCommitOid;
    st.expectedBump = params.expectedBump;
    st.postCiStablePolls = 0;
    st.baselineWorkerVersion = params.baselineWorkerVersion;
    st.baselineScriptVersion = params.baselineScriptVersion;
    st.pollCount = 0;
    st.polling = true;
    applyDeployStartingPills(refs, params);
  }
  function updateDeployRunLink(refs, run) {
    const safeUrl = run?.htmlUrl && isSafeGithubRunUrl(run.htmlUrl) ? run.htmlUrl : "";
    refs.openRunBtn.style.display = safeUrl ? "inline-flex" : "none";
    return safeUrl;
  }
  function openDeployRunUrl(url) {
    if (!url || !isSafeGithubRunUrl(url)) return;
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
  function resolvePublishedScriptVersions(scriptRes, releaseData) {
    const cdnScriptVersion = scriptRes.status === "fulfilled" && typeof scriptRes.value === "string" ? scriptRes.value.trim() : "";
    const apiScriptVersion = (releaseData?.publishedScriptVersion || "").trim();
    const apiScriptCommitSha = (releaseData?.publishedScriptCommitSha || "").trim();
    const useApiScript = Boolean(
      apiScriptVersion && (!cdnScriptVersion || compareVersions(apiScriptVersion, cdnScriptVersion) > 0)
    );
    const publishedScriptVersion = useApiScript ? apiScriptVersion : cdnScriptVersion;
    const publishedScriptCommitSha = apiScriptVersion && apiScriptCommitSha && (!publishedScriptVersion || compareVersions(apiScriptVersion, publishedScriptVersion) >= 0) ? apiScriptCommitSha : "";
    return { publishedScriptVersion, publishedScriptCommitSha };
  }
  function applyDeployCycleSnapshot(st, releaseData, healthData, scriptRes, runningVer) {
    const { publishedScriptVersion, publishedScriptCommitSha } = resolvePublishedScriptVersions(scriptRes, releaseData);
    const liveWorkerVersion = (healthData?.version || releaseData?.workerVersion || "").trim();
    if (liveWorkerVersion) st.lastLiveWorkerVersion = liveWorkerVersion;
    if (publishedScriptVersion) st.lastPublishedScriptVersion = publishedScriptVersion;
    if (releaseData?.status === "OK") {
      if (typeof releaseData.etag === "string" && releaseData.etag.trim()) st.lastRunsEtag = releaseData.etag.trim();
      if (releaseData.notModified !== true) st.lastRun = releaseData.run ?? null;
    }
    const ciRun = releaseData?.status === "OK" ? releaseData.notModified === true ? st.lastRun : releaseData.run ?? null : null;
    const effectiveBaseScript = st.baselineScriptVersion || runningVer;
    const liveAdvanced = Boolean(
      liveWorkerVersion && st.baselineWorkerVersion && compareVersions(liveWorkerVersion, st.baselineWorkerVersion) > 0
    );
    const scriptAdvanced = Boolean(
      publishedScriptVersion && effectiveBaseScript && compareVersions(publishedScriptVersion, effectiveBaseScript) > 0
    );
    const ciSucceededForMerge = Boolean(
      st.polling && ciRun?.status === "completed" && ciRun?.conclusion === "success" && st.mergeCommitOid && ciRun.headSha && ciRun.headSha.toLowerCase().startsWith(st.mergeCommitOid.slice(0, 7).toLowerCase()) && !liveAdvanced && !scriptAdvanced
    );
    return {
      publishedScriptVersion,
      publishedScriptCommitSha,
      liveWorkerVersion,
      ciRun,
      effectiveBaseScript,
      ciSucceededForMerge
    };
  }
  function shouldWaitForWorkerDeploy(polling, phase, ciRun, liveWorkerVersion, publishedScriptVersion) {
    return Boolean(
      (polling || phase === "watching") && ciRun && ciRun.status !== "completed" && liveWorkerVersion && publishedScriptVersion && compareVersions(publishedScriptVersion, liveWorkerVersion) > 0
    );
  }
  function resolveImplicitBaselineScript(liveWorkerVersion, publishedScriptVersion, runningVer) {
    const scriptAheadDuringCi = Boolean(
      liveWorkerVersion && publishedScriptVersion && compareVersions(publishedScriptVersion, liveWorkerVersion) > 0
    );
    return scriptAheadDuringCi ? liveWorkerVersion : publishedScriptVersion || runningVer;
  }

  // src/ui/hudDeployMonitor.ts
  function initHudDeployMonitor(deps) {
    const { dom, config } = deps;
    const fetchRelease = deps.fetchReleaseStatus ?? requestReleaseStatus;
    const fetchHealth = deps.fetchWorkerHealth ?? checkWorkerHealth;
    const fetchScript = deps.fetchScriptVersion ?? fetchLatestScriptVersion;
    const getRunning = deps.getRunningVersion ?? getRunningScriptVersion;
    const pollIntervalMs = deps.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS;
    const initialDelayMs = deps.initialDelayMs ?? DEPLOY_INITIAL_DELAY_MS;
    const maxPolls = deps.maxPolls ?? DEPLOY_MAX_POLLS;
    const slot = dom.deployMonitorSlot;
    if (!slot) {
      return {
        syncVisibility: () => false,
        startTracking: () => {
        },
        stopPolling: () => {
        },
        checkNow: async () => {
        },
        isPolling: () => false
      };
    }
    const refs = buildHudDeployMonitorDom(slot);
    const st = createDeployMonitorState();
    let isExpanded = config.deployMonitorExpanded === true;
    const applyExpandedUi = (expanded) => {
      isExpanded = expanded;
      applyDeployExpandedState(refs.bodyEl, refs.toggleBtn, expanded);
    };
    applyExpandedUi(isExpanded);
    const maybeAutoExpand = (eventKey) => {
      st.currentAutoExpandKey = eventKey;
      if (eventKey && st.suppressedAutoExpandKey === eventKey) return;
      applyExpandedUi(true);
    };
    refs.toggleBtn.onclick = () => {
      const next = !isExpanded;
      applyExpandedUi(next);
      if (!next && st.currentAutoExpandKey) {
        st.suppressedAutoExpandKey = st.currentAutoExpandKey;
      } else if (next) {
        st.suppressedAutoExpandKey = "";
      }
      config.deployMonitorExpanded = saveHudConfig({ deployMonitorExpanded: next }).deployMonitorExpanded;
    };
    refs.infoBtn.onclick = () => {
      if (refs.msgEl.textContent === DEFAULT_DEPLOY_MSG) {
        const currentlyHidden = refs.msgEl.style.display === "none";
        if (currentlyHidden) {
          if (!isExpanded) applyExpandedUi(true);
          refs.msgEl.className = "hud-deploy-msg";
          refs.msgEl.style.display = "block";
        } else {
          refs.msgEl.className = "hud-deploy-msg is-idle";
          refs.msgEl.style.display = "none";
        }
      } else if (!isExpanded) {
        applyExpandedUi(true);
      }
    };
    const clearTimer = () => {
      if (st.pollTimer !== null) {
        clearTimeout(st.pollTimer);
        st.pollTimer = null;
      }
    };
    const applyCardAppearance = (phase) => {
      st.lastPhase = phase;
      applyDeployCardAppearance(refs, phase, st.polling, st.pollCount, maxPolls);
    };
    const setRunLink = (run) => {
      st.activeRunUrl = updateDeployRunLink(refs, run);
    };
    refs.openRunBtn.onclick = () => openDeployRunUrl(st.activeRunUrl);
    const finishPollingSession = (phase, message) => {
      clearTimer();
      clearDeployTrackingSession();
      resetDeployTrackingFields(st);
      st.polling = false;
      if (message) setDeployMessage(refs, message);
      if (phase === "timeout") {
        refs.summaryPill.className = "hud-deploy-pill warn";
        refs.summaryPill.textContent = "Deploy: timeout";
        setDeploySummaryTooltip(refs.summaryPill, message || "Deploy check timed out.");
      }
      applyCardAppearance(phase);
    };
    const stopPolling = (reason, options) => {
      clearTimer();
      if (!options?.preserveSession) clearDeployTrackingSession();
      resetDeployTrackingFields(st);
      st.cycleToken += 1;
      st.polling = false;
      st.inFlight = false;
      st.suppressedAutoExpandKey = "";
      st.currentAutoExpandKey = "";
      refs.checkBtn.disabled = false;
      const nextPhase = st.lastPhase === "watching" ? "idle" : st.lastPhase;
      if (reason) {
        setDeployMessage(refs, reason);
      }
      if (nextPhase === "idle") {
        refs.summaryPill.className = "hud-deploy-pill idle";
        refs.summaryPill.textContent = "Deploy: idle";
        setDeploySummaryTooltip(refs.summaryPill, reason || DEFAULT_DEPLOY_MSG);
      }
      applyCardAppearance(nextPhase);
    };
    const getActiveFullRepo = () => formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
    const scheduleNextPoll = (delayMs) => {
      clearTimer();
      if (!st.polling) return;
      st.pollTimer = setTimeout(() => {
        if (!st.polling) return;
        st.pollCount += 1;
        applyCardAppearance("watching");
        void runCheckCycle(true);
      }, delayMs);
    };
    const resumePersistedTrackingIfActive = () => {
      if (st.polling) return true;
      const persisted = loadDeployTrackingSession();
      if (!persisted) return false;
      const runningVer = (getRunning() || "").trim();
      const baseWorker = persisted.baselineWorkerVersion || runningVer;
      st.suppressedAutoExpandKey = "";
      initDeployTrackingState(st, refs, {
        mergeCommitOid: persisted.mergeCommitOid,
        expectedBump: persisted.expectedBump,
        baselineWorkerVersion: baseWorker,
        baselineScriptVersion: persisted.baselineScriptVersion || runningVer,
        ciText: "CI: checking",
        workerText: baseWorker ? `Worker: v${baseWorker} \u23F3` : "Worker: checking",
        hudText: runningVer ? `HUD: v${runningVer}` : "HUD: checking",
        message: "\u23F3 Resuming self-deploy monitor after reload\u2026"
      });
      maybeAutoExpand(persisted.mergeCommitOid ? `merge:${persisted.mergeCommitOid}` : "tracking");
      applyCardAppearance("watching");
      scheduleNextPoll(initialDelayMs);
      return true;
    };
    const syncVisibility = () => {
      const visible = isSelfBridgeRepo(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
      slot.style.display = visible ? "block" : "none";
      if (!visible) {
        if (st.polling) {
          stopPolling(void 0, { preserveSession: true });
        } else if (st.inFlight) {
          st.cycleToken += 1;
          st.inFlight = false;
          refs.checkBtn.disabled = false;
        }
        st.lastRunsEtag = "";
        st.lastRun = null;
      } else if (!st.polling) {
        resumePersistedTrackingIfActive();
      }
      return visible;
    };
    const resolveEventKey = (evalResult, ciRun, liveVer, pubVer) => {
      if (evalResult.phase === "failed") return `failed:${ciRun?.id || st.mergeCommitOid || "run"}`;
      if (evalResult.hasNewPublishedScript && pubVer) return `update:${pubVer}`;
      if (st.mergeCommitOid) return `merge:${st.mergeCommitOid}`;
      if (ciRun?.id) return `run:${ciRun.id}`;
      if (liveVer && pubVer && compareVersions(liveVer, pubVer) !== 0) return `skew:${liveVer}:${pubVer}`;
      if (evalResult.compactBadgeText === "Deploy: CI n/a") return "actions-unavailable";
      return st.polling || evalResult.phase === "watching" ? "tracking" : "idle";
    };
    const runCheckCycle = async (fromPoll) => {
      if (!syncVisibility() || st.inFlight) return;
      const token = st.cycleToken;
      st.inFlight = true;
      refs.checkBtn.disabled = true;
      try {
        const fullRepo = getActiveFullRepo();
        const runningVer = (getRunning() || "").trim();
        const [releaseRes, healthRes, scriptRes] = await Promise.allSettled([
          config.workerSecret ? fetchRelease(config, {
            repo: fullRepo,
            branch: "main",
            workflowFile: "release-and-deploy.yml",
            includePublishedScript: true,
            ...st.mergeCommitOid ? { headSha: st.mergeCommitOid } : {},
            ...st.lastRunsEtag ? { etag: st.lastRunsEtag } : {}
          }) : Promise.resolve(null),
          fetchHealth(config, { bustCache: true }),
          fetchScript()
        ]);
        if (token !== st.cycleToken || !syncVisibility()) return;
        const releaseData = releaseRes.status === "fulfilled" ? releaseRes.value : null;
        const healthData = healthRes.status === "fulfilled" ? healthRes.value : null;
        const snapshot = applyDeployCycleSnapshot(st, releaseData, healthData, scriptRes, runningVer);
        const { publishedScriptVersion, publishedScriptCommitSha, liveWorkerVersion, ciRun } = snapshot;
        setRunLink(ciRun);
        const currentPostCiStablePolls = snapshot.ciSucceededForMerge ? st.postCiStablePolls : 0;
        if (snapshot.ciSucceededForMerge) {
          if (fromPoll) st.postCiStablePolls += 1;
        } else {
          st.postCiStablePolls = 0;
        }
        const evalResult = evaluateDeployProgress({
          ciRun,
          actionsAccess: releaseData?.actionsAccess,
          actionsError: releaseData?.errorMessage,
          liveWorkerVersion,
          publishedScriptVersion,
          runningScriptVersion: runningVer,
          baselineWorkerVersion: st.baselineWorkerVersion,
          baselineScriptVersion: snapshot.effectiveBaseScript,
          mergeCommitOid: st.mergeCommitOid,
          watching: st.polling,
          expectedBump: st.expectedBump,
          postCiStablePolls: currentPostCiStablePolls
        });
        applyDeployEvalPills(refs, evalResult);
        const eventKey = resolveEventKey(evalResult, ciRun, liveWorkerVersion, publishedScriptVersion);
        st.currentAutoExpandKey = eventKey;
        if (evalResult.shouldAutoExpand) {
          maybeAutoExpand(eventKey);
        }
        const waitForWorker = shouldWaitForWorkerDeploy(
          st.polling,
          evalResult.phase,
          ciRun,
          liveWorkerVersion,
          publishedScriptVersion
        );
        if (evalResult.hasNewPublishedScript && publishedScriptVersion && !waitForWorker) {
          deps.onScriptUpdateDetected?.(publishedScriptVersion, publishedScriptCommitSha || void 0, {
            liveWorkerVersion: liveWorkerVersion || void 0,
            workerReachable: healthRes.status === "fulfilled" && Boolean(healthRes.value)
          });
        }
        const hasBackoff = typeof releaseData?.retryAfterMs === "number" && releaseData.retryAfterMs > 0;
        const nextDelay = computePollBackoffDelayMs(pollIntervalMs, releaseData?.retryAfterMs);
        const continueWatching = () => {
          if (hasBackoff) {
            const backoffMsg = `\u23F3 GitHub Actions rate-limited \u2014 backing off ${Math.ceil(nextDelay / 1e3)}s before next poll\u2026`;
            setDeployMessage(refs, backoffMsg);
            setDeploySummaryTooltip(refs.summaryPill, backoffMsg);
          }
          applyCardAppearance("watching");
          scheduleNextPoll(nextDelay);
        };
        if (st.polling) {
          if (evalResult.shouldStopPolling) {
            finishPollingSession(evalResult.phase);
          } else if (fromPoll && st.pollCount >= maxPolls) {
            finishPollingSession(
              "timeout",
              `\u23F1\uFE0F Deploy check timed out after ${maxPolls} polls \u2014 click \u21BB to re-check or open Logs.`
            );
            maybeAutoExpand("timeout");
          } else {
            continueWatching();
          }
        } else if (evalResult.phase === "watching" && !evalResult.shouldStopPolling) {
          st.polling = true;
          st.pollCount = 0;
          if (!st.baselineWorkerVersion && liveWorkerVersion) st.baselineWorkerVersion = liveWorkerVersion;
          if (!st.baselineScriptVersion) {
            st.baselineScriptVersion = resolveImplicitBaselineScript(
              liveWorkerVersion,
              publishedScriptVersion,
              runningVer
            );
          }
          maybeAutoExpand(eventKey);
          continueWatching();
        } else {
          applyCardAppearance(evalResult.phase);
        }
      } catch (err) {
        if (token !== st.cycleToken || !syncVisibility()) return;
        const errMsg = `\u26A0\uFE0F Deploy check error: ${err?.message || String(err)}`;
        setDeployMessage(refs, errMsg);
        refs.summaryPill.className = "hud-deploy-pill error";
        refs.summaryPill.textContent = "Deploy: error";
        setDeploySummaryTooltip(refs.summaryPill, errMsg);
        maybeAutoExpand("error");
        if (st.polling && st.pollCount < maxPolls) {
          scheduleNextPoll(pollIntervalMs);
        } else {
          stopPolling();
        }
      } finally {
        if (token === st.cycleToken) {
          st.inFlight = false;
          refs.checkBtn.disabled = false;
        }
      }
    };
    const startTracking = (options) => {
      if (!syncVisibility()) return;
      clearTimer();
      st.cycleToken += 1;
      st.inFlight = false;
      st.suppressedAutoExpandKey = "";
      refs.checkBtn.disabled = false;
      const runningVer = (getRunning() || "").trim();
      const baseScript = st.lastPublishedScriptVersion || runningVer;
      const baseWorker = st.lastLiveWorkerVersion || runningVer;
      st.lastRunsEtag = "";
      st.lastRun = null;
      setRunLink(null);
      const mergeOid = (options?.mergeCommitOid || "").trim();
      initDeployTrackingState(st, refs, {
        mergeCommitOid: mergeOid,
        expectedBump: options?.expectedBump,
        baselineWorkerVersion: baseWorker,
        baselineScriptVersion: baseScript,
        ciText: "CI: waiting",
        workerText: baseWorker ? `Worker: v${baseWorker}` : "Worker: checking",
        hudText: baseScript ? `HUD: v${baseScript}` : "HUD: checking",
        message: "\u23F3 Merge landed \u2014 watching GitHub Actions, Worker /health & userscript\u2026"
      });
      saveDeployTrackingSession({
        mergeCommitOid: st.mergeCommitOid,
        baselineWorkerVersion: st.baselineWorkerVersion,
        baselineScriptVersion: st.baselineScriptVersion,
        ...st.expectedBump ? { expectedBump: st.expectedBump } : {},
        startedAt: Date.now()
      });
      maybeAutoExpand(mergeOid ? `merge:${mergeOid}` : "tracking");
      applyCardAppearance("watching");
      scheduleNextPoll(initialDelayMs);
    };
    refs.checkBtn.onclick = () => void runCheckCycle(false);
    refs.stopBtn.onclick = () => stopPolling("\u23F9\uFE0F Deploy polling paused \u2014 click \u21BB anytime to re-check.");
    syncVisibility();
    return {
      syncVisibility,
      startTracking,
      stopPolling: (reason) => stopPolling(reason),
      checkNow: () => runCheckCycle(false),
      isPolling: () => st.polling
    };
  }

  // src/dom/injector.ts
  function findFirstVisible(selectors) {
    for (const sel of selectors) {
      if (typeof document.querySelectorAll === "function") {
        const list = document.querySelectorAll(sel);
        for (let i = 0; i < list.length; i += 1) {
          const el = list[i];
          if (el && el.offsetParent !== null) {
            return el;
          }
        }
      } else {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) {
          return el;
        }
      }
    }
    return null;
  }
  function isEditablePasteTarget(el) {
    if (!el) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) {
      return true;
    }
    const htmlEl = el;
    if (htmlEl.isContentEditable) return true;
    const ce = typeof htmlEl.getAttribute === "function" ? htmlEl.getAttribute("contenteditable") : null;
    if (ce !== null && ce !== "false") return true;
    const role = typeof htmlEl.getAttribute === "function" ? htmlEl.getAttribute("role") : null;
    return role === "textbox";
  }
  function findPromptInputElement() {
    if (typeof document === "undefined") return null;
    const geminiSelectors = [
      'rich-textarea div[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]'
    ];
    const geminiEl = findFirstVisible(geminiSelectors);
    if (geminiEl) {
      return geminiEl;
    }
    const aiStudioSelectors = [
      "ms-autosize-textarea textarea",
      "textarea[msfilecopypaste]",
      'ms-autocomplete-textarea div[role="textbox"]',
      "ms-autocomplete-textarea [contenteditable]",
      'div.prompt-textarea[role="textbox"]',
      'div[contenteditable="plaintext-only"][role="textbox"]',
      'textarea[aria-label*="prompt" i]',
      'textarea[placeholder*="prompt" i]',
      "textarea.prompt-textarea",
      "textarea"
    ];
    const aiStudioEl = findFirstVisible(aiStudioSelectors);
    if (aiStudioEl) {
      return aiStudioEl;
    }
    return document.querySelector(
      'textarea, div[contenteditable="true"], div[contenteditable="plaintext-only"], ms-autocomplete-textarea [role="textbox"]'
    );
  }
  var DEFAULT_PASTE_BATCH_SIZE = 5;
  function yieldToMainThread(fallbackDelayMs = 50) {
    return new Promise((resolve) => {
      let settled = false;
      let timerId;
      let rafId;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timerId !== void 0) {
          clearTimeout(timerId);
          timerId = void 0;
        }
        if (rafId !== void 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
          rafId = void 0;
        }
        resolve();
      };
      const canUseRaf = typeof requestAnimationFrame === "function" && (typeof document === "undefined" || document.hidden !== true);
      timerId = setTimeout(finish, canUseRaf ? fallbackDelayMs : 0);
      if (canUseRaf) {
        rafId = requestAnimationFrame(() => {
          rafId = void 0;
          if (!settled) {
            setTimeout(finish, 0);
          }
        });
      }
    });
  }
  async function injectRepoMixParts(parts, batchSize = DEFAULT_PASTE_BATCH_SIZE) {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    if (!parts || parts.length === 0) return false;
    const safeBatchSize = Number.isFinite(batchSize) && batchSize >= 1 ? Math.floor(batchSize) : DEFAULT_PASTE_BATCH_SIZE;
    const resolvePasteTarget = () => {
      const promptEl = findPromptInputElement();
      if (promptEl) return promptEl;
      const active = typeof document.activeElement !== "undefined" ? document.activeElement : null;
      return isEditablePasteTarget(active) ? active : null;
    };
    let target = resolvePasteTarget();
    if (!target) return false;
    try {
      for (let i = 0; i < parts.length; i += safeBatchSize) {
        const maybeNode = target;
        if (typeof maybeNode.isConnected === "boolean" && !maybeNode.isConnected) {
          target = resolvePasteTarget() || target;
        }
        const batch = parts.slice(i, i + safeBatchSize);
        const dataTransfer = new DataTransfer();
        for (const part of batch) {
          const file = new File([part.xmlContent], part.fileName, {
            type: "text/plain"
          });
          dataTransfer.items.add(file);
        }
        const pasteEvent = new ClipboardEvent("paste", {
          clipboardData: dataTransfer,
          bubbles: true,
          cancelable: true
        });
        target.dispatchEvent(pasteEvent);
        if (i + safeBatchSize < parts.length) {
          await yieldToMainThread();
        }
      }
      return true;
    } catch (err) {
      console.error("[Gemini Bridge Injector] Failed to inject repo mix parts:", err);
      return false;
    }
  }
  async function injectRepoMixFile(xmlContent, fileName = "repo-mix.txt") {
    return injectRepoMixParts([{ fileName, xmlContent }]);
  }
  function replaceOrAppendPromptText(existingText, promptText, replacePrefix) {
    if (replacePrefix && existingText.includes(replacePrefix)) {
      const markerIndex = existingText.indexOf(replacePrefix);
      const before = existingText.slice(0, markerIndex).trimEnd();
      return {
        nextText: before ? `${before}

${promptText}` : promptText,
        replaced: true
      };
    }
    const needsLeadingNewline = existingText.length > 0 && !/\r?\n$/.test(existingText);
    return {
      nextText: needsLeadingNewline ? `

${promptText}` : promptText,
      replaced: false
    };
  }
  function injectPromptText(promptText, autoSubmit = false, options) {
    if (typeof document === "undefined") return false;
    const inputEl = findPromptInputElement();
    if (!inputEl) {
      console.warn("[Gemini Bridge Injector] Prompt input element not found");
      return false;
    }
    inputEl.focus();
    const isTextArea = typeof HTMLTextAreaElement !== "undefined" && inputEl instanceof HTMLTextAreaElement || "value" in inputEl;
    const existingText = isTextArea ? inputEl.value : inputEl.textContent || "";
    const { nextText, replaced } = replaceOrAppendPromptText(existingText, promptText, options?.replacePrefix);
    const cleanPromptText = nextText.replace(/\u200B/g, "");
    if (replaced) {
      if (isTextArea) {
        const textarea = inputEl;
        textarea.value = cleanPromptText;
        if (typeof textarea.setSelectionRange === "function") {
          try {
            textarea.setSelectionRange(cleanPromptText.length, cleanPromptText.length);
          } catch {
          }
        } else {
          textarea.selectionStart = cleanPromptText.length;
          textarea.selectionEnd = cleanPromptText.length;
        }
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        let replacedViaExec = false;
        try {
          if (typeof document.execCommand === "function") {
            const selected = document.execCommand("selectAll", false);
            if (selected) {
              replacedViaExec = document.execCommand("insertText", false, cleanPromptText);
            }
          }
        } catch {
          replacedViaExec = false;
        }
        if (!replacedViaExec) {
          inputEl.textContent = cleanPromptText;
          const inputEvent = typeof InputEvent !== "undefined" ? new InputEvent("input", {
            bubbles: true,
            inputType: "insertReplacementText",
            data: cleanPromptText
          }) : new Event("input", { bubbles: true });
          inputEl.dispatchEvent(inputEvent);
        }
      }
    } else {
      let inserted = false;
      try {
        inserted = document.execCommand("insertText", false, cleanPromptText);
      } catch (e) {
        inserted = false;
      }
      if (!inserted) {
        if (isTextArea) {
          const textarea = inputEl;
          const start = textarea.selectionStart ?? textarea.value.length;
          const end = textarea.selectionEnd ?? textarea.value.length;
          textarea.value = textarea.value.slice(0, start) + cleanPromptText + textarea.value.slice(end);
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
          textarea.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          inputEl.textContent = (inputEl.textContent || "") + cleanPromptText;
          inputEl.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: cleanPromptText
            })
          );
        }
      }
    }
    if (autoSubmit) {
      setTimeout(() => {
        const sendButtonSelectors = [
          "button.send-button",
          'button[aria-label*="Send" i]',
          'button[aria-label*="Senden" i]',
          "ms-run-button button",
          "button.run-button",
          'button[aria-label="Run" i]'
        ];
        for (const sel of sendButtonSelectors) {
          const btn = document.querySelector(sel);
          if (btn && !btn.disabled) {
            btn.click();
            break;
          }
        }
      }, 300);
    }
    return true;
  }

  // ../../shared/promptContracts.ts
  var CANONICAL_V2_PATCH_EXAMPLE = {
    commitMessage: "feat: describe the change",
    patches: [
      {
        path: "src/example.ts",
        action: "modify",
        blocks: [
          {
            search: "export const oldValue = 1;",
            replace: "export const newValue = 2;"
          }
        ]
      },
      {
        path: "src/new-file.ts",
        action: "create",
        fullContent: "export const helper = () => true;\n"
      },
      {
        path: "src/obsolete.ts",
        action: "delete"
      }
    ]
  };
  var PLACEHOLDER_BAN_EXAMPLES = '"// ... existing code ...", "/* rest unchanged */"';
  var PLACEHOLDER_BAN_EXAMPLES_EXTENDED = '"// ... existing code ...", "/* remaining code */", or "# ... existing code ..."';
  var PLACEHOLDER_BAN_RULE_SHORT = `Never use placeholders (e.g. ${PLACEHOLDER_BAN_EXAMPLES}).`;
  var PLACEHOLDER_BAN_RULE_STRICT = `NEVER use placeholders (${PLACEHOLDER_BAN_EXAMPLES}) or unclosed brackets/JSX tags.`;
  var VERBATIM_ANCHOR_RULE = 'Every "search" string MUST include 2-4 lines of unique verbatim surrounding context. You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.';
  var PRESERVE_API_NO_UNION_REORDER_RULE = "Preserve existing API/behavior: do not rename exports, reorder union types, or change function/type signatures unless explicitly required; prefer minimal, localized edits without reordering union types.";
  var ANCHOR_CONTEXT_RULE_SELF_HEALING = "Anchor Context: Provide 2\u20134 lines of verbatim surrounding context in each search block copied directly from LIVE FILE GROUND TRUTH below so patches match unambiguously. Never reorder or alter union types in unmodified signature anchors.";
  var V2_ACTION_SHAPE_LINES = [
    '   - Existing files: { "path": "repo/relative/path.ts", "action": "modify", "blocks": [{ "search": "...", "replace": "..." }] }',
    '   - New files: { "path": "repo/relative/new.ts", "action": "create", "fullContent": "..." }',
    '   - Deleted files: { "path": "repo/relative/old.ts", "action": "delete" }'
  ];

  // src/services/bridgeChecksWorkflowSharedSteps.ts
  var DETECT_STACKS_STEP_YAML = `      - name: Detect Repository Stacks
        id: stacks
        run: |
          : > /tmp/.bridge-checks-ran
          HAS_NODE=false
          HAS_NPM_LOCK=false
          HAS_PYTHON=false
          HAS_PIP_CACHE=false
          HAS_GO=false
          HAS_GO_SUM=false
          HAS_RUST=false
          HAS_CARGO_TOML=false
          [ -f package.json ] && HAS_NODE=true
          [ -f package-lock.json ] && HAS_NPM_LOCK=true
          if [ -f pyproject.toml ] || [ -f requirements.txt ] || [ -f setup.py ] || [ -f setup.cfg ] || [ -n "$(git ls-files '*.py' | head -n 1)" ]; then
            HAS_PYTHON=true
          fi
          if [ -f requirements.txt ] || [ -f pyproject.toml ]; then
            HAS_PIP_CACHE=true
          fi
          [ -f go.mod ] && HAS_GO=true
          if [ -f go.sum ] || [ -f go.mod ]; then
            HAS_GO_SUM=true
          fi
          [ -f Cargo.toml ] && HAS_RUST=true
          [ -f Cargo.toml ] && HAS_CARGO_TOML=true
          echo "has_node=\${HAS_NODE}" >> "$GITHUB_OUTPUT"
          echo "has_npm_lock=\${HAS_NPM_LOCK}" >> "$GITHUB_OUTPUT"
          echo "has_python=\${HAS_PYTHON}" >> "$GITHUB_OUTPUT"
          echo "has_pip_cache=\${HAS_PIP_CACHE}" >> "$GITHUB_OUTPUT"
          echo "has_go=\${HAS_GO}" >> "$GITHUB_OUTPUT"
          echo "has_go_sum=\${HAS_GO_SUM}" >> "$GITHUB_OUTPUT"
          echo "has_rust=\${HAS_RUST}" >> "$GITHUB_OUTPUT"
          echo "has_cargo_toml=\${HAS_CARGO_TOML}" >> "$GITHUB_OUTPUT"
          echo "Detected stacks: node=\${HAS_NODE} (lock=\${HAS_NPM_LOCK}) python=\${HAS_PYTHON} (pip=\${HAS_PIP_CACHE}) go=\${HAS_GO} (sum=\${HAS_GO_SUM}) rust=\${HAS_RUST}"
`;
  function buildRuntimeSetupStepsYaml(extraNodeIf) {
    const nodeFallbackIf = extraNodeIf ? `steps.stacks.outputs.has_npm_lock != 'true' && (steps.stacks.outputs.has_node == 'true' || ${extraNodeIf})` : `steps.stacks.outputs.has_node == 'true' && steps.stacks.outputs.has_npm_lock != 'true'`;
    return `      - name: Setup Node.js (cached npm)
        if: \${{ steps.stacks.outputs.has_npm_lock == 'true' }}
        uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: 'npm'

      - name: Setup Node.js
        if: \${{ ${nodeFallbackIf} }}
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Cache npm packages (no lockfile)
        if: \${{ steps.stacks.outputs.has_node == 'true' && steps.stacks.outputs.has_npm_lock != 'true' }}
        uses: actions/cache@v4
        with:
          path: ~/.npm
          key: \${{ runner.os }}-npm-\${{ hashFiles('**/package.json') }}
          restore-keys: |
            \${{ runner.os }}-npm-

      - name: Setup Python (cached pip)
        if: \${{ steps.stacks.outputs.has_python == 'true' && steps.stacks.outputs.has_pip_cache == 'true' }}
        uses: actions/setup-python@v5
        with:
          python-version: '3.12'
          cache: 'pip'

      - name: Setup Python
        if: \${{ steps.stacks.outputs.has_python == 'true' && steps.stacks.outputs.has_pip_cache != 'true' }}
        uses: actions/setup-python@v5
        with:
          python-version: '3.12'

      - name: Setup Go
        if: \${{ steps.stacks.outputs.has_go == 'true' }}
        uses: actions/setup-go@v5
        with:
          go-version: 'stable'
          cache: true

      - name: Cache Rust Cargo
        if: \${{ steps.stacks.outputs.has_cargo_toml == 'true' }}
        uses: actions/cache@v4
        with:
          path: |
            ~/.cargo/bin/
            ~/.cargo/registry/index/
            ~/.cargo/registry/cache/
            ~/.cargo/git/db/
            target/
          key: \${{ runner.os }}-cargo-\${{ hashFiles('**/Cargo.lock', '**/Cargo.toml') }}
          restore-keys: |
            \${{ runner.os }}-cargo-

      - name: Setup Rust
        if: \${{ steps.stacks.outputs.has_rust == 'true' }}
        run: rustup component add clippy || true
`;
  }
  var INSTALL_DEPS_STEP_YAML = `      - name: Install Dependencies
        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            if [ -f package-lock.json ]; then
              npm ci || npm install --no-package-lock
            elif [ -f package.json ]; then
              npm install --no-package-lock
            fi
            node -e '
              const fs = require("fs");
              const path = require("path");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const rootPkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              if (rootPkg && rootPkg.workspaces) process.exit(0);
              if (!fs.existsSync("packages")) process.exit(0);
              for (const entry of fs.readdirSync("packages", { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                const pkgDir = path.join("packages", entry.name);
                const pkgPath = path.join(pkgDir, "package.json");
                if (!fs.existsSync(pkgPath)) continue;
                const subPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
                const hasDeps =
                  (subPkg.dependencies && Object.keys(subPkg.dependencies).length > 0) ||
                  (subPkg.devDependencies && Object.keys(subPkg.devDependencies).length > 0);
                if (!hasDeps) continue;
                execFileSync("npm", ["install", "--no-package-lock", "--no-audit", "--no-fund"], {
                  cwd: pkgDir,
                  stdio: "inherit",
                });
              }
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            [ -f requirements.txt ] && python -m pip install -q -r requirements.txt || true
            if [ -f pyproject.toml ] || [ -f setup.py ]; then
              python -m pip install -q -e . || true
            fi
            python -m pip install -q ruff pytest
          fi
          if [ "$HAS_GO" = "true" ]; then
            go mod download
          fi
`;
  function buildRunCheckStepYaml(ifCondition) {
    const ifLine = ifCondition ? `        if: \${{ ${ifCondition} }}
` : "";
    return `      - name: Run Check / Typecheck
${ifLine}        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
          HAS_RUST: \${{ steps.stacks.outputs.has_rust }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            node -e '
              const fs = require("fs");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              const scripts = (pkg && pkg.scripts) || {};
              const chosen = ["check", "typecheck", "lint"].find((n) => typeof scripts[n] === "string" && scripts[n].trim());
              if (!chosen) process.exit(0);
              execFileSync("npm", ["run", chosen], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:" + chosen + "\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            ruff check .
            echo "python:ruff" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_GO" = "true" ]; then
            UNFORMATTED=$(gofmt -l .)
            if [ -n "$UNFORMATTED" ]; then
              echo "Unformatted Go files:"
              echo "$UNFORMATTED"
              exit 1
            fi
            go vet ./...
            echo "go:fmt+vet" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo check --all-targets
            cargo clippy --all-targets
            echo "rust:check+clippy" >> /tmp/.bridge-checks-ran
          fi
`;
  }
  function buildRunTestsStepYaml(ifCondition) {
    const ifLine = ifCondition ? `        if: \${{ ${ifCondition} }}
` : "";
    return `      - name: Run Tests
${ifLine}        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
          HAS_RUST: \${{ steps.stacks.outputs.has_rust }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            node -e '
              const fs = require("fs");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              const scripts = (pkg && pkg.scripts) || {};
              if (typeof scripts.test !== "string" || !scripts.test.trim()) process.exit(0);
              execFileSync("npm", ["test"], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:test\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            set +e
            pytest
            PYTEST_RC=$?
            set -e
            if [ "$PYTEST_RC" -eq 0 ]; then
              echo "python:pytest" >> /tmp/.bridge-checks-ran
            elif [ "$PYTEST_RC" -ne 5 ]; then
              exit "$PYTEST_RC"
            fi
          fi
          if [ "$HAS_GO" = "true" ]; then
            go test ./...
            echo "go:test" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo test
            echo "rust:test" >> /tmp/.bridge-checks-ran
          fi
`;
  }
  var COVERAGE_SUMMARY_STEPS_YAML = `      - name: Summarize Check Coverage
        id: coverage
        run: |
          COUNT=0
          if [ -f /tmp/.bridge-checks-ran ]; then
            COUNT=$(wc -l < /tmp/.bridge-checks-ran | tr -d ' ')
          fi
          echo "executed=\${COUNT}" >> "$GITHUB_OUTPUT"
          echo "Checks executed: \${COUNT}"
          if [ -s /tmp/.bridge-checks-ran ]; then
            cat /tmp/.bridge-checks-ran
          fi

      - name: No Checks Executed Warning
        if: \${{ steps.coverage.outputs.executed == '0' }}
        run: |
          echo "::warning title=No Checks Executed::0 selected checks executed in this repository."
`;

  // src/services/bridgeChecksWorkflowDispatchSetup.ts
  var BRIDGE_CHECKS_DISPATCH_SETUP_YAML = `name: Bridge Quality Checks (Multi-Language Auto-Detect)

on:
  workflow_dispatch:
    inputs:
      run_check:
        description: 'Run static checks / typecheck / lint (Node, Python, Go, Rust)'
        required: false
        default: true
        type: boolean
      run_test:
        description: 'Run unit / regression tests (Node, Python, Go, Rust)'
        required: false
        default: true
        type: boolean
      prettier_mode:
        description: 'Prettier mode (off, check, or write \u2014 write only on workflow_dispatch)'
        required: false
        default: 'off'
        type: choice
        options:
          - 'off'
          - 'check'
          - 'write'
      run_build:
        description: 'Run optional build / compile check (Node, Python, Go, Rust)'
        required: false
        default: false
        type: boolean
      run_audit:
        description: 'Run optional secret scan and dependency audit'
        required: false
        default: false
        type: boolean
      prettier_plugins:
        description: 'Enable optional Prettier plugins (Shell/PHP/XML/Java) when matching files exist'
        required: false
        default: false
        type: boolean
  pull_request:

permissions:
  contents: read

concurrency:
  group: bridge-checks-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  quality-checks:
    name: Configurable Quality Checks
    runs-on: ubuntu-latest
    timeout-minutes: 10
    if: github.event_name == 'workflow_dispatch'
    permissions:
      contents: write

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

${DETECT_STACKS_STEP_YAML}
${buildRuntimeSetupStepsYaml("inputs.prettier_mode == 'check' || inputs.prettier_mode == 'write' || inputs.run_audit == true || inputs.run_audit == 'true'")}
${INSTALL_DEPS_STEP_YAML}
      - name: Prepare Prettier
        if: \${{ github.event_name == 'workflow_dispatch' && (inputs.prettier_mode == 'write' || inputs.prettier_mode == 'check') }}
        env:
          PRETTIER_PLUGINS: \${{ inputs.prettier_plugins }}
        run: |
          if [ ! -f .prettierignore ]; then
            cat <<'EOF' > /tmp/.bridge-prettierignore
          node_modules/
          dist/
          packages/*/dist/
          build/
          .wrangler/
          .github/workflows/
          coverage/
          package-lock.json
          *.min.*
          *.jsonc
          *.md
          gemini-bridge.user.js
          EOF
          fi
          : > /tmp/.bridge-prettier-plugin-args
          if [ "$PRETTIER_PLUGINS" = "true" ]; then
            PLUGINS=()
            [ -n "$(git ls-files '*.sh' '*.bash' '*.zsh' | head -n 1)" ] && PLUGINS+=(prettier-plugin-sh)
            [ -n "$(git ls-files '*.php' | head -n 1)" ] && PLUGINS+=(@prettier/plugin-php)
            [ -n "$(git ls-files '*.xml' '*.svg' '*.plist' '*.xaml' | head -n 1)" ] && PLUGINS+=(@prettier/plugin-xml)
            [ -n "$(git ls-files '*.java' | head -n 1)" ] && PLUGINS+=(prettier-plugin-java)
            if [ "\${#PLUGINS[@]}" -gt 0 ]; then
              mkdir -p /tmp/.bridge-prettier-plugins
              npm --prefix /tmp/.bridge-prettier-plugins install --no-save --no-audit --no-fund prettier@3.4.2 "\${PLUGINS[@]}"
              printf '%s\\n' "\${PLUGINS[@]}" > /tmp/.bridge-prettier-plugin-args
            fi
          fi

      - name: Run Prettier (Write)
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'write' }}
        run: |
          CMD=(npx --yes prettier@3.4.2)
          if [ -s /tmp/.bridge-prettier-plugin-args ] && [ -x /tmp/.bridge-prettier-plugins/node_modules/.bin/prettier ]; then
            CMD=(/tmp/.bridge-prettier-plugins/node_modules/.bin/prettier)
          elif [ -x ./node_modules/.bin/prettier ]; then
            CMD=(./node_modules/.bin/prettier)
          fi
          [ ! -f .prettierignore ] && CMD+=(--ignore-path /tmp/.bridge-prettierignore)
          if [ -s /tmp/.bridge-prettier-plugin-args ]; then
            while IFS= read -r plugin_name; do
              [ -n "$plugin_name" ] && CMD+=(--plugin "$plugin_name")
            done < /tmp/.bridge-prettier-plugin-args
          fi
          "\${CMD[@]}" --end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --write . '!.github/workflows/**' 2>&1 | tee /tmp/.bridge-prettier-write.log
          git checkout -- .github/workflows/ 2>/dev/null || true
          git diff --name-only -z -- ':(exclude).github/workflows/**' > /tmp/.bridge-prettier-files
          if [ -s /tmp/.bridge-prettier-write.log ] && ! grep -q "No matching files" /tmp/.bridge-prettier-write.log; then
            echo "prettier:write" >> /tmp/.bridge-checks-ran
          fi
`;

  // src/services/bridgeChecksWorkflowDispatchChecks.ts
  var BRIDGE_CHECKS_DISPATCH_CHECKS_YAML = `
${buildRunCheckStepYaml("inputs.run_check != false && inputs.run_check != 'false'")}
${buildRunTestsStepYaml("inputs.run_test != false && inputs.run_test != 'false'")}
      - name: Run Build
        if: \${{ inputs.run_build == true || inputs.run_build == 'true' }}
        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
          HAS_PYTHON: \${{ steps.stacks.outputs.has_python }}
          HAS_GO: \${{ steps.stacks.outputs.has_go }}
          HAS_RUST: \${{ steps.stacks.outputs.has_rust }}
        run: |
          if [ "$HAS_NODE" = "true" ]; then
            node -e '
              const fs = require("fs");
              const { execFileSync } = require("child_process");
              if (!fs.existsSync("package.json")) process.exit(0);
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              const scripts = (pkg && pkg.scripts) || {};
              if (typeof scripts.build !== "string" || !scripts.build.trim()) process.exit(0);
              execFileSync("npm", ["run", "build"], { stdio: "inherit" });
              fs.appendFileSync("/tmp/.bridge-checks-ran", "node:build\\n");
            '
          fi
          if [ "$HAS_PYTHON" = "true" ]; then
            python -m compileall -q -x '(\\.git|node_modules|\\.venv|venv|dist|build)' .
            echo "python:compileall" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_GO" = "true" ]; then
            go build ./...
            echo "go:build" >> /tmp/.bridge-checks-ran
          fi
          if [ "$HAS_RUST" = "true" ]; then
            cargo build
            echo "rust:build" >> /tmp/.bridge-checks-ran
          fi

      - name: Run Audit & Secret Scan
        if: \${{ inputs.run_audit == true || inputs.run_audit == 'true' }}
        env:
          HAS_NODE: \${{ steps.stacks.outputs.has_node }}
        run: |
          node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);
            const skipPath = /(?:^|\\/)(?:node_modules|dist|build|\\.git)\\/|package-lock\\.json$|\\.min\\./i;
            const ignoreLine = /REDACTED|example|dummy|fake|placeholder|1234567890/i;
            const rules = [
              ["Private Key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
              ["GitHub Token", /\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}\\b/],
              ["GitHub Fine-Grained PAT", /\\bgithub_pat_[A-Za-z0-9_]{30,}\\b/],
              ["AWS Access Key", /\\bAKIA[0-9A-Z]{16}\\b/],
              ["Google API Key", /\\bAIza[0-9A-Za-z_-]{35}\\b/],
              ["Stripe Live Key", /\\bsk_live_[0-9A-Za-z]{24,}\\b/],
            ];
            const hits = [];
            for (const file of files) {
              if (skipPath.test(file)) continue;
              let buf;
              try { buf = fs.readFileSync(file); } catch { continue; }
              if (buf.length > 512 * 1024 || buf.includes(0)) continue;
              const lines = buf.toString("utf8").split(/\\r?\\n/);
              for (let i = 0; i < lines.length; i += 1) {
                const line = lines[i];
                if (ignoreLine.test(line)) continue;
                for (const [label, re] of rules) {
                  if (re.test(line)) hits.push(file + ":" + (i + 1) + ": " + label);
                }
              }
            }
            if (hits.length > 0) {
              console.error("Potential secrets detected:\\n" + hits.join("\\n"));
              process.exit(1);
            }
            fs.appendFileSync("/tmp/.bridge-checks-ran", "audit:secret-scan\\n");
          '
          if [ "$HAS_NODE" = "true" ] && [ -f package-lock.json ]; then
            npm audit --audit-level=high --omit=dev
            echo "node:audit" >> /tmp/.bridge-checks-ran
          fi

      - name: Run Prettier (Check)
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'check' }}
        run: |
          CMD=(npx --yes prettier@3.4.2)
          if [ -s /tmp/.bridge-prettier-plugin-args ] && [ -x /tmp/.bridge-prettier-plugins/node_modules/.bin/prettier ]; then
            CMD=(/tmp/.bridge-prettier-plugins/node_modules/.bin/prettier)
          elif [ -x ./node_modules/.bin/prettier ]; then
            CMD=(./node_modules/.bin/prettier)
          fi
          [ ! -f .prettierignore ] && CMD+=(--ignore-path /tmp/.bridge-prettierignore)
          if [ -s /tmp/.bridge-prettier-plugin-args ]; then
            while IFS= read -r plugin_name; do
              [ -n "$plugin_name" ] && CMD+=(--plugin "$plugin_name")
            done < /tmp/.bridge-prettier-plugin-args
          fi
          "\${CMD[@]}" --end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --check . '!.github/workflows/**' 2>&1 | tee /tmp/.bridge-prettier-check.log
          if [ -s /tmp/.bridge-prettier-check.log ] && ! grep -q "No matching files" /tmp/.bridge-prettier-check.log; then
            echo "prettier:check" >> /tmp/.bridge-checks-ran
          fi

      - name: Commit & Push Prettier Changes
        if: \${{ github.event_name == 'workflow_dispatch' && inputs.prettier_mode == 'write' }}
        env:
          TARGET_BRANCH: \${{ github.ref_name }}
        run: |
          git checkout -- .github/workflows/ 2>/dev/null || true
          if [ -s /tmp/.bridge-prettier-files ]; then
            xargs -0 -r git add -- < /tmp/.bridge-prettier-files
            if ! git diff --cached --quiet; then
              git config user.name "github-actions[bot]"
              git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
              git commit -m "style: auto-format with prettier [skip ci] [no-bump]"
              git pull --rebase --autostash origin "$TARGET_BRANCH"
              git push origin "HEAD:$TARGET_BRANCH"
            fi
          fi

${COVERAGE_SUMMARY_STEPS_YAML}`;

  // src/services/bridgeChecksWorkflowPrJob.ts
  var BRIDGE_CHECKS_PR_JOB_YAML = `
  pr-checks:
    name: Pull Request Quality Checks (Read-Only)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    if: github.event_name == 'pull_request' && !contains(github.event.head_commit.message, '[skip ci]') && !contains(github.event.pull_request.title, '[skip ci]')
    permissions:
      contents: read

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

${DETECT_STACKS_STEP_YAML}
${buildRuntimeSetupStepsYaml()}
${INSTALL_DEPS_STEP_YAML}
${buildRunCheckStepYaml()}
${buildRunTestsStepYaml()}
${COVERAGE_SUMMARY_STEPS_YAML}`;

  // src/services/bridgeChecksWorkflowTemplate.ts
  var CI_CHECKS_WORKFLOW_PATH = ".github/workflows/bridge-checks.yml";
  var BRIDGE_CHECKS_WORKFLOW_YAML = BRIDGE_CHECKS_DISPATCH_SETUP_YAML + BRIDGE_CHECKS_DISPATCH_CHECKS_YAML + BRIDGE_CHECKS_PR_JOB_YAML;
  function buildBridgeChecksWorkflowPatchPayload() {
    return {
      commitMessage: "ci: add configurable bridge-checks GitHub Actions workflow",
      patches: [
        {
          path: CI_CHECKS_WORKFLOW_PATH,
          action: "create",
          fullContent: BRIDGE_CHECKS_WORKFLOW_YAML
        }
      ]
    };
  }

  // src/services/ciChecksMonitor.ts
  var CI_CHECKS_POLL_INTERVAL_MS = 6e3;
  var CI_CHECKS_INITIAL_DELAY_MS = 2500;
  var CI_CHECKS_MAX_POLLS = 35;
  var CI_FAILURE_PROMPT_HEADER_PREFIX = "#solve CI Workflow Failure Repair Prompt";
  var FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;
  function isFailureConclusion(conclusion) {
    return conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled";
  }
  function evaluateCiCheckRun(input) {
    const {
      run,
      actionsAccess,
      errorMessage,
      branch,
      baselineBranchHeadOid,
      latestBranchHeadOid,
      failedStepName,
      failureLogExcerpt,
      polling,
      prettierMode,
      workflowMissing,
      fallbackToRepoRuns,
      checksOutcome,
      coverageWarning
    } = input;
    const baseOid = (baselineBranchHeadOid || "").trim();
    const latestOid = (latestBranchHeadOid || "").trim();
    const headMoved = Boolean(
      FULL_SHA_REGEX.test(latestOid) && baseOid && FULL_SHA_REGEX.test(baseOid) && latestOid.toLowerCase() !== baseOid.toLowerCase()
    );
    const completed = run?.status === "completed";
    const succeeded = completed && run?.conclusion === "success";
    const failed = completed && isFailureConclusion(run?.conclusion);
    const running = Boolean(run && !completed);
    const stepName = (failedStepName || run?.failedStepName || "").trim();
    const missingWf = Boolean(workflowMissing);
    const missingWfSuffix = missingWf ? fallbackToRepoRuns ? ' \xB7 \u26A0\uFE0F bridge-checks.yml missing (fallback workflow shown \u2014 click "\u{1F4CB} +Workflow").' : ' \xB7 \u26A0\uFE0F bridge-checks.yml missing (click "\u{1F4CB} +Workflow").' : "";
    if (actionsAccess === "unavailable" && errorMessage) {
      return {
        phase: missingWf ? "warn" : "idle",
        badgeText: missingWf ? "CI: no workflow" : "CI: n/a",
        badgeTone: "warn",
        summaryMessage: missingWf ? `\u26A0\uFE0F .github/workflows/bridge-checks.yml is missing on ${branch} \u2014 click "\u{1F4CB} +Workflow" to queue it.` : errorMessage,
        headMoved: false,
        shouldStopPolling: true,
        canInjectRepair: false,
        highlightWorkflowButton: missingWf,
        shouldAutoExpand: true
      };
    }
    if (failed) {
      const stepSuffix = stepName ? ` at "${stepName}"` : "";
      const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : "";
      return {
        phase: "failed",
        badgeText: `CI: ${run?.conclusion || "failed"}`,
        badgeTone: "error",
        summaryMessage: `\u274C Checks failed on ${branch}${shaSuffix}${stepSuffix}. Click "\u{1F527} Send CI Failure to Chat" to repair.${missingWfSuffix}`,
        headMoved,
        ...headMoved ? { newBranchHeadOid: latestOid } : {},
        shouldStopPolling: true,
        canInjectRepair: Boolean(stepName || failureLogExcerpt || run),
        highlightWorkflowButton: missingWf,
        shouldAutoExpand: true
      };
    }
    if (running) {
      const statusLabel = run?.status === "queued" ? "CI: queued" : "CI: running";
      const shaSuffix = run?.headSha ? ` (@${run.headSha.slice(0, 7)})` : "";
      return {
        phase: "running",
        badgeText: statusLabel,
        badgeTone: "info",
        summaryMessage: `\u23F3 Running GitHub Actions checks on ${branch}${shaSuffix}\u2026${missingWfSuffix}`,
        headMoved: false,
        shouldStopPolling: false,
        canInjectRepair: false,
        highlightWorkflowButton: missingWf,
        shouldAutoExpand: true
      };
    }
    if (succeeded) {
      if (checksOutcome === "no_checks") {
        const warnDetail = (coverageWarning || "").trim() || `Workflow completed on ${branch} with 0 checks executed. Verify detected language/scripts or selected checks \u2014 open Logs \u2197.`;
        return {
          phase: "warn",
          badgeText: "CI: no checks",
          badgeTone: "warn",
          summaryMessage: `\u26A0\uFE0F ${warnDetail}${missingWfSuffix}`,
          headMoved,
          ...headMoved ? { newBranchHeadOid: latestOid } : {},
          shouldStopPolling: true,
          canInjectRepair: false,
          highlightWorkflowButton: missingWf,
          shouldAutoExpand: true
        };
      }
      const shortSha = (latestOid || run?.headSha || "").slice(0, 7);
      const shaLabel = shortSha ? ` (@${shortSha})` : "";
      const formattedSuffix = headMoved && prettierMode === "write" ? ` \xB7 \u2728 Prettier formatted branch (HEAD synced to @${latestOid.slice(0, 7)})` : headMoved ? ` \xB7 \u{1F504} Branch HEAD synced to @${latestOid.slice(0, 7)}` : "";
      return {
        phase: "passed",
        badgeText: "CI: passed \u2713",
        badgeTone: "success",
        summaryMessage: `\u2705 GitHub Actions checks passed on ${branch}${shaLabel}${formattedSuffix}.${missingWfSuffix}`,
        headMoved,
        ...headMoved ? { newBranchHeadOid: latestOid } : {},
        shouldStopPolling: true,
        canInjectRepair: false,
        highlightWorkflowButton: missingWf,
        shouldAutoExpand: true
      };
    }
    if (missingWf) {
      return {
        phase: "warn",
        badgeText: "CI: no workflow",
        badgeTone: "warn",
        summaryMessage: `\u26A0\uFE0F .github/workflows/bridge-checks.yml is missing on ${branch} \u2014 click "\u{1F4CB} +Workflow" to add it.`,
        headMoved: false,
        shouldStopPolling: true,
        canInjectRepair: false,
        highlightWorkflowButton: true,
        shouldAutoExpand: true
      };
    }
    if (polling) {
      return {
        phase: "running",
        badgeText: "CI: waiting",
        badgeTone: "info",
        summaryMessage: `\u23F3 Waiting for GitHub Actions run to start on ${branch}\u2026`,
        headMoved: false,
        shouldStopPolling: false,
        canInjectRepair: false,
        shouldAutoExpand: true
      };
    }
    return {
      phase: "idle",
      badgeText: "CI: idle",
      badgeTone: "idle",
      summaryMessage: "Select checks (check / test / build / audit / prettier) and click \u25B6\uFE0F Run.",
      headMoved: false,
      shouldStopPolling: true,
      canInjectRepair: false
    };
  }
  function buildCiFailureRepairPrompt(input) {
    const repo = (input.repo || "").trim() || "(unknown-repo)";
    const branch = (input.branch || "").trim() || "main";
    const headSha = (input.headSha || "").trim() || "(latest)";
    const stepName = (input.failedStepName || "").trim() || "Quality Checks";
    const logExcerpt = (input.failureLogExcerpt || "").trim();
    const runUrlLine = input.runUrl ? `
Workflow Run URL: ${input.runUrl}` : "";
    const logSection = logExcerpt ? `
GitHub Actions Failure Log Excerpt ("${stepName}"):
\`\`\`text
${logExcerpt}
\`\`\`
` : `
Failed Step: "${stepName}" (no log excerpt available \u2014 inspect the repository context and fix the failing check/test script).
`;
    return `${CI_FAILURE_PROMPT_HEADER_PREFIX}

GitHub Actions quality checks failed for repository "${repo}" on branch "${branch}" at commit "${headSha}".
Failed Step: "${stepName}"${runUrlLine}
${logSection}
Fix Instructions:
1. Analyze the CI failure log above and fix ALL reported TypeScript, lint, test, or formatting errors across the affected files.
2. Hard Guardrail: NEVER use placeholder comments like ${PLACEHOLDER_BAN_EXAMPLES_EXTENDED}. Always provide complete search/replace blocks or full file content.
3. ${ANCHOR_CONTEXT_RULE_SELF_HEALING}
4. Output Format: Emit exactly ONE directly importable Markdown/JSON patch block (\`\`\`json or \`\`\`md) containing a single valid GeminiPatchPayload JSON object (payload only \u2014 do NOT include worker fields like "branch" or "expectedHeadOid") with "commitMessage": "fix(ci): resolve ${stepName} failure" and "patches": [...].
`;
  }

  // src/ui/hudCiChecksDispatch.ts
  function createInitialCiPollState() {
    return {
      polling: false,
      pollTimer: null,
      pollCount: 0,
      inFlight: false,
      cycleToken: 0,
      activeRunUrl: "",
      baselineBranchHeadOid: "",
      dispatchedHeadSha: "",
      baselineRunId: void 0,
      dispatchedAt: "",
      trackedBranch: "",
      trackedRepo: "",
      lastRunsEtag: "",
      lastRun: null,
      lastFailedStepName: "",
      lastFailureLogExcerpt: "",
      lastFailedHeadSha: "",
      activeRunKey: "",
      runSeq: 0,
      currentAutoExpandKey: "",
      suppressedAutoExpandKey: ""
    };
  }
  function clearCiPollTimer(pollState) {
    if (pollState.pollTimer !== null) {
      clearTimeout(pollState.pollTimer);
      pollState.pollTimer = null;
    }
  }
  function clearCiDispatchState(pollState) {
    pollState.dispatchedHeadSha = "";
    pollState.baselineRunId = void 0;
    pollState.dispatchedAt = "";
    pollState.activeRunKey = "";
  }
  function clearCiRunCache(pollState) {
    pollState.lastRunsEtag = "";
    pollState.lastRun = null;
  }
  async function executeCiDispatchCycle(ctx) {
    const { dom, config, state, domRefs, pollState, fetchCi, initialDelayMs } = ctx;
    const { ciPill, runBtn, checkBtn, templateBtn, repairBtn } = domRefs;
    if (!config.workerSecret) {
      const warnMsg = "\u26A0\uFE0F Set your Worker Secret before triggering GitHub Actions checks.";
      setCiMessage(domRefs, warnMsg);
      setCiStatusTooltip(ciPill, warnMsg);
      ctx.maybeAutoExpand("no-secret");
      return;
    }
    clearCiPollTimer(pollState);
    pollState.polling = false;
    clearCiDispatchState(pollState);
    clearCiRunCache(pollState);
    pollState.cycleToken += 1;
    const token = pollState.cycleToken;
    pollState.inFlight = true;
    runBtn.disabled = true;
    checkBtn.disabled = true;
    repairBtn.style.display = "none";
    setCiWorkflowHighlight(templateBtn, false);
    const repo = resolveCiActiveRepo(dom, config);
    const branch = resolveCiActiveBranch(dom, config);
    pollState.runSeq += 1;
    const runKey = `dispatch:${repo}:${branch}:${pollState.runSeq}`;
    pollState.activeRunKey = runKey;
    pollState.suppressedAutoExpandKey = "";
    ctx.maybeAutoExpand(runKey);
    ciPill.className = "hud-deploy-pill info";
    ciPill.textContent = "CI: dispatching";
    const dispatchingMsg = `\u23F3 Triggering GitHub Actions checks on ${branch}\u2026`;
    setCiMessage(domRefs, dispatchingMsg);
    setCiStatusTooltip(ciPill, dispatchingMsg);
    try {
      const res = await fetchCi(config, {
        action: "dispatch",
        repo,
        branch,
        checks: buildCiDispatchChecks(config)
      });
      if (token !== pollState.cycleToken) return;
      if (res.status !== "DISPATCHED") {
        pollState.activeRunKey = "";
        ciPill.className = "hud-deploy-pill warn";
        ciPill.textContent = res.workflowMissing ? "CI: no workflow" : "CI: error";
        const errMsg = `\u274C ${res.errorMessage || "Could not dispatch GitHub Actions checks."}`;
        setCiMessage(domRefs, errMsg);
        setCiStatusTooltip(ciPill, errMsg);
        setCiWorkflowHighlight(templateBtn, Boolean(res.workflowMissing));
        ctx.applyPhaseStyle(res.workflowMissing ? "warn" : "idle");
        ctx.maybeAutoExpand(res.workflowMissing ? `missing-wf:${branch}` : `dispatch-err:${branch}`);
        return;
      }
      pollState.trackedRepo = repo;
      pollState.trackedBranch = branch;
      pollState.baselineBranchHeadOid = res.latestBranchHeadOid || resolveCiKnownBranchOid(dom, config, state, branch);
      pollState.dispatchedHeadSha = pollState.baselineBranchHeadOid;
      pollState.baselineRunId = typeof res.baselineRunId === "number" ? res.baselineRunId : void 0;
      pollState.dispatchedAt = typeof res.dispatchedAt === "string" ? res.dispatchedAt : "";
      pollState.polling = true;
      pollState.pollCount = 0;
      ciPill.className = "hud-deploy-pill info";
      ciPill.textContent = "CI: queued";
      const queuedMsg = res.coverageWarning ? `\u{1F680} Dispatched legacy checks on ${branch} \u2014 \u26A0\uFE0F ${res.coverageWarning}` : `\u{1F680} Dispatched checks on ${branch} \u2014 watching GitHub Actions\u2026`;
      setCiMessage(domRefs, queuedMsg);
      if (res.coverageWarning) {
        setCiWorkflowHighlight(templateBtn, true);
      }
      setCiStatusTooltip(ciPill, queuedMsg);
      ctx.maybeAutoExpand(runKey);
      ctx.applyPhaseStyle("running");
      ctx.scheduleNextPoll(initialDelayMs);
    } catch (err) {
      if (token !== pollState.cycleToken) return;
      pollState.activeRunKey = "";
      ciPill.className = "hud-deploy-pill error";
      ciPill.textContent = "CI: error";
      const errMsg = `\u274C Dispatch error: ${err?.message || String(err)}`;
      setCiMessage(domRefs, errMsg);
      setCiStatusTooltip(ciPill, errMsg);
      ctx.applyPhaseStyle("idle");
      ctx.maybeAutoExpand(`dispatch-err:${branch}`);
    } finally {
      if (token === pollState.cycleToken) {
        pollState.inFlight = false;
        runBtn.disabled = false;
        checkBtn.disabled = false;
      }
    }
  }
  function handleCiTemplateQueueClick(domRefs, pollState, onQueueWorkflowPatch, maybeAutoExpand) {
    onQueueWorkflowPatch?.(buildBridgeChecksWorkflowPatchPayload());
    setCiWorkflowHighlight(domRefs.templateBtn, false);
    const queuedMsg = '\u{1F4CB} Added .github/workflows/bridge-checks.yml to Harvested Patches \u2014 click "\u26A1 Apply All" to commit.';
    setCiMessage(domRefs, queuedMsg);
    setCiStatusTooltip(domRefs.ciPill, queuedMsg);
    pollState.suppressedAutoExpandKey = "";
    maybeAutoExpand("workflow-template");
  }
  function handleCiRepairPromptClick(ctx) {
    const prompt = buildCiFailureRepairPrompt({
      repo: resolveCiActiveRepo(ctx.dom, ctx.config),
      branch: resolveCiActiveBranch(ctx.dom, ctx.config),
      headSha: ctx.pollState.lastFailedHeadSha,
      failedStepName: ctx.pollState.lastFailedStepName,
      failureLogExcerpt: ctx.pollState.lastFailureLogExcerpt,
      runUrl: ctx.pollState.activeRunUrl || void 0
    });
    if (ctx.injectFn(prompt, false, { replacePrefix: CI_FAILURE_PROMPT_HEADER_PREFIX }) === false) {
      ctx.updateState({
        statusMessage: "\u26A0\uFE0F Could not locate chat prompt input to insert CI repair prompt."
      });
      return;
    }
    ctx.domRefs.repairBtn.textContent = "\u2705 CI Repair Prompt Inserted";
    setCiMessage(ctx.domRefs, "\u{1F527} Inserted #solve CI repair prompt into chat composer (review & send).");
  }

  // src/ui/hudCiChecks.ts
  function initHudCiChecks(deps) {
    const { dom, config, state, updateState } = deps;
    const fetchCi = deps.fetchCiChecks ?? requestCiChecks;
    const injectFn = deps.injectPrompt ?? injectPromptText;
    const pollIntervalMs = deps.pollIntervalMs ?? CI_CHECKS_POLL_INTERVAL_MS;
    const initialDelayMs = deps.initialDelayMs ?? CI_CHECKS_INITIAL_DELAY_MS;
    const maxPolls = deps.maxPolls ?? CI_CHECKS_MAX_POLLS;
    const slot = dom.ciChecksSlot;
    if (!slot) {
      return {
        dispatchChecksNow: async () => {
        },
        checkStatusNow: async () => {
        },
        notifyCommitLanded: () => {
        },
        stopPolling: () => {
        },
        isPolling: () => false
      };
    }
    const domRefs = buildHudCiChecksDom(slot, config);
    const {
      card,
      titleEl,
      infoBtn,
      ciPill,
      toggleBtn,
      runBtn,
      checkBtn,
      openRunBtn,
      templateBtn,
      msgEl,
      repairBtn,
      bodyEl
    } = domRefs;
    const pollState = createInitialCiPollState();
    let isExpanded = config.ciChecksExpanded === true;
    const applyExpandedUi = (expanded) => {
      isExpanded = expanded;
      applyCiExpandedState(bodyEl, toggleBtn, expanded);
    };
    applyExpandedUi(isExpanded);
    const maybeAutoExpand = (eventKey) => {
      pollState.currentAutoExpandKey = eventKey;
      if (eventKey && pollState.suppressedAutoExpandKey === eventKey) return;
      applyExpandedUi(true);
    };
    toggleBtn.onclick = () => {
      const next = !isExpanded;
      applyExpandedUi(next);
      if (!next && pollState.currentAutoExpandKey) {
        pollState.suppressedAutoExpandKey = pollState.currentAutoExpandKey;
      } else if (next) {
        pollState.suppressedAutoExpandKey = "";
      }
      config.ciChecksExpanded = saveHudConfig({ ciChecksExpanded: next }).ciChecksExpanded;
    };
    infoBtn.onclick = () => {
      if (msgEl.textContent === DEFAULT_CI_MSG) {
        const currentlyHidden = msgEl.style.display === "none";
        if (currentlyHidden) {
          if (!isExpanded) applyExpandedUi(true);
          msgEl.className = "hud-deploy-msg";
          msgEl.style.display = "block";
        } else {
          msgEl.className = "hud-deploy-msg is-idle";
          msgEl.style.display = "none";
        }
      } else if (!isExpanded) {
        applyExpandedUi(true);
      }
    };
    bindCiCheckConfigInputs(domRefs, config);
    const applyPhaseStyle = (phase) => applyCiCardPhaseStyle(card, titleEl, phase, pollState.polling, pollState.pollCount, maxPolls);
    openRunBtn.onclick = () => {
      if (!pollState.activeRunUrl || !isSafeGithubRunUrl(pollState.activeRunUrl)) return;
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(pollState.activeRunUrl, "_blank", "noopener,noreferrer");
      }
    };
    const syncBranchOidIfMoved = (branch, newOid, previousOid) => {
      const reason = config.ciPrettierMode === "write" ? "style: prettier auto-format (CI)" : void 0;
      syncCiBranchOidIfMoved(dom, config, state, updateState, branch, newOid, previousOid, reason);
      pollState.baselineBranchHeadOid = newOid;
    };
    const stopPolling = (reason) => {
      clearCiPollTimer(pollState);
      pollState.cycleToken += 1;
      pollState.polling = false;
      pollState.inFlight = false;
      pollState.suppressedAutoExpandKey = "";
      pollState.currentAutoExpandKey = "";
      pollState.activeRunUrl = pollState.lastFailedStepName = pollState.lastFailureLogExcerpt = pollState.lastFailedHeadSha = pollState.baselineBranchHeadOid = "";
      pollState.trackedBranch = pollState.trackedRepo = "";
      clearCiDispatchState(pollState);
      clearCiRunCache(pollState);
      resetCiIdleUi(domRefs, maxPolls, reason);
    };
    dom.targetBranchInput?.addEventListener?.("input", () => stopPolling());
    dom.targetBranchInput?.addEventListener?.("change", () => stopPolling());
    dom.targetBranchClearBtn?.addEventListener?.("click", () => stopPolling());
    dom.targetBranchAdoptBtn?.addEventListener?.("click", () => stopPolling());
    const scheduleNextPoll = (delayMs) => {
      clearCiPollTimer(pollState);
      if (!pollState.polling) return;
      pollState.pollTimer = setTimeout(() => {
        if (!pollState.polling) return;
        pollState.pollCount += 1;
        applyPhaseStyle("running");
        void runStatusCycle(true);
      }, delayMs);
    };
    const runStatusCycle = async (fromPoll) => {
      if (pollState.inFlight) return;
      if (!config.workerSecret) {
        if (!fromPoll) {
          const warnMsg = "\u26A0\uFE0F Set your Worker Secret before checking GitHub Actions status.";
          setCiMessage(domRefs, warnMsg);
          setCiStatusTooltip(ciPill, warnMsg);
          maybeAutoExpand("no-secret");
        }
        return;
      }
      const token = pollState.cycleToken;
      pollState.inFlight = true;
      checkBtn.disabled = true;
      try {
        const repo = resolveCiActiveRepo(dom, config);
        const branch = resolveCiActiveBranch(dom, config);
        if (pollState.trackedBranch && pollState.trackedBranch !== branch || pollState.trackedRepo && pollState.trackedRepo !== repo) {
          pollState.baselineBranchHeadOid = "";
          clearCiDispatchState(pollState);
          clearCiRunCache(pollState);
        }
        pollState.trackedBranch = branch;
        pollState.trackedRepo = repo;
        const pollHeadSha = pollState.dispatchedHeadSha || pollState.baselineBranchHeadOid;
        const res = await fetchCi(config, {
          action: "status",
          repo,
          branch,
          includeFailureLogs: true,
          includeJobSummary: true,
          ...pollState.lastRunsEtag ? { etag: pollState.lastRunsEtag } : {},
          ...pollState.polling && pollHeadSha ? { headSha: pollHeadSha } : {},
          ...pollState.polling && pollState.baselineRunId !== void 0 ? { afterRunId: pollState.baselineRunId } : {},
          ...pollState.polling && pollState.dispatchedAt ? { minCreatedAt: pollState.dispatchedAt } : {}
        });
        if (token !== pollState.cycleToken) return;
        if (res.status === "OK") {
          if (typeof res.etag === "string" && res.etag.trim()) pollState.lastRunsEtag = res.etag.trim();
          if (res.notModified !== true) pollState.lastRun = res.run ?? null;
        }
        const run = res.status === "OK" ? res.notModified === true ? pollState.lastRun : res.run ?? null : null;
        pollState.activeRunUrl = setCiRunLinkButton(openRunBtn, run);
        const latestOid = (res.latestBranchHeadOid || "").trim();
        const currentOid = pollState.baselineBranchHeadOid || resolveCiKnownBranchOid(dom, config, state, branch);
        const comparisonBaseOid = pollState.polling && pollState.dispatchedHeadSha || currentOid;
        const evalResult = evaluateCiCheckRun({
          run,
          actionsAccess: res.actionsAccess,
          errorMessage: res.errorMessage,
          branch,
          baselineBranchHeadOid: comparisonBaseOid,
          latestBranchHeadOid: res.latestBranchHeadOid,
          failedStepName: res.failedStepName,
          failureLogExcerpt: res.failureLogExcerpt,
          polling: pollState.polling,
          prettierMode: config.ciPrettierMode,
          workflowMissing: res.workflowMissing,
          fallbackToRepoRuns: res.fallbackToRepoRuns,
          checksOutcome: res.checksOutcome,
          coverageWarning: res.coverageWarning
        });
        const isFullSha = (v) => /^[0-9a-f]{40}$/i.test(v);
        const midRunMoved = pollState.polling && !evalResult.shouldStopPolling && isFullSha(latestOid) && isFullSha(currentOid) && latestOid.toLowerCase() !== currentOid.toLowerCase();
        if (evalResult.headMoved && evalResult.newBranchHeadOid) {
          if (evalResult.newBranchHeadOid.toLowerCase() !== currentOid.toLowerCase())
            syncBranchOidIfMoved(branch, evalResult.newBranchHeadOid, currentOid);
        } else if (midRunMoved) {
          syncBranchOidIfMoved(branch, latestOid, currentOid);
        } else if (!pollState.baselineBranchHeadOid && latestOid) {
          pollState.baselineBranchHeadOid = latestOid;
        }
        ciPill.className = `hud-deploy-pill ${evalResult.badgeTone}`;
        ciPill.textContent = evalResult.badgeText;
        setCiMessage(domRefs, evalResult.summaryMessage);
        setCiStatusTooltip(ciPill, evalResult.summaryMessage);
        setCiWorkflowHighlight(templateBtn, Boolean(evalResult.highlightWorkflowButton));
        const eventKey = evalResult.phase === "failed" ? `failed:${run?.id || branch}` : pollState.activeRunKey ? pollState.activeRunKey : run?.id ? `run:${run.id}` : evalResult.phase === "warn" ? `warn:${evalResult.badgeText}:${branch}` : evalResult.phase !== "idle" ? `ci:${evalResult.phase}:${branch}` : "";
        if (eventKey) pollState.currentAutoExpandKey = eventKey;
        if (evalResult.canInjectRepair) {
          pollState.lastFailedStepName = res.failedStepName || run?.failedStepName || "Quality Checks";
          pollState.lastFailureLogExcerpt = res.failureLogExcerpt || "";
          pollState.lastFailedHeadSha = run?.headSha || res.latestBranchHeadOid || "";
          repairBtn.textContent = "\u{1F527} Send CI Failure to Chat";
          repairBtn.style.display = "inline-flex";
          maybeAutoExpand(eventKey || "ci-failed");
        } else {
          repairBtn.style.display = "none";
          if (evalResult.shouldAutoExpand || res.actionsAccess === "unavailable" && res.errorMessage) {
            maybeAutoExpand(eventKey || "ci-status");
          }
        }
        if (pollState.polling) {
          const hasBackoff = typeof res.retryAfterMs === "number" && res.retryAfterMs > 0;
          const nextDelay = computePollBackoffDelayMs(pollIntervalMs, res.retryAfterMs);
          if (evalResult.shouldStopPolling && !hasBackoff) {
            clearCiPollTimer(pollState);
            pollState.polling = false;
            clearCiDispatchState(pollState);
            applyPhaseStyle(evalResult.phase);
          } else if (fromPoll && pollState.pollCount >= maxPolls) {
            clearCiPollTimer(pollState);
            pollState.polling = false;
            clearCiDispatchState(pollState);
            applyPhaseStyle("idle");
            const timeoutMsg = `\u23F1\uFE0F CI check polling timed out after ${maxPolls} polls \u2014 click \u21BB to refresh.`;
            setCiMessage(domRefs, timeoutMsg);
            setCiStatusTooltip(ciPill, timeoutMsg);
            maybeAutoExpand("timeout");
          } else {
            if (hasBackoff) {
              const backoffMsg = `\u23F3 GitHub Actions rate-limited \u2014 backing off ${Math.ceil(nextDelay / 1e3)}s before next poll\u2026`;
              setCiMessage(domRefs, backoffMsg);
              setCiStatusTooltip(ciPill, backoffMsg);
            }
            applyPhaseStyle("running");
            scheduleNextPoll(nextDelay);
          }
        } else {
          applyPhaseStyle(evalResult.phase);
        }
      } catch (err) {
        if (token !== pollState.cycleToken) return;
        const errMsg = `\u26A0\uFE0F CI check error: ${err?.message || String(err)}`;
        setCiMessage(domRefs, errMsg);
        setCiStatusTooltip(ciPill, errMsg);
        maybeAutoExpand("error");
        if (pollState.polling && pollState.pollCount < maxPolls) {
          scheduleNextPoll(pollIntervalMs);
        } else {
          pollState.polling = false;
          clearCiDispatchState(pollState);
          applyPhaseStyle("idle");
        }
      } finally {
        if (token === pollState.cycleToken) {
          pollState.inFlight = false;
          checkBtn.disabled = false;
          runBtn.disabled = false;
        }
      }
    };
    const dispatchChecksNow = () => executeCiDispatchCycle({
      dom,
      config,
      state,
      domRefs,
      pollState,
      fetchCi,
      initialDelayMs,
      maybeAutoExpand,
      applyPhaseStyle,
      scheduleNextPoll
    });
    runBtn.onclick = () => void dispatchChecksNow();
    checkBtn.onclick = () => void runStatusCycle(false);
    templateBtn.onclick = () => handleCiTemplateQueueClick(domRefs, pollState, deps.onQueueWorkflowPatch, maybeAutoExpand);
    repairBtn.onclick = () => handleCiRepairPromptClick({ dom, config, domRefs, pollState, injectFn, updateState });
    const notifyCommitLanded = (info) => {
      if (info.branch) pollState.trackedBranch = info.branch.replace(/^refs\/heads\//, "").trim();
      if (info.newHeadOid) pollState.baselineBranchHeadOid = info.newHeadOid;
      if (config.ciAutoTriggerOnCommit) {
        pollState.suppressedAutoExpandKey = "";
        void dispatchChecksNow();
      }
    };
    return {
      dispatchChecksNow,
      checkStatusNow: () => runStatusCycle(false),
      notifyCommitLanded,
      stopPolling,
      isPolling: () => pollState.polling
    };
  }

  // src/services/patchIdentity.ts
  function canonicalize(value) {
    if (Array.isArray(value)) {
      return value.map((entry) => canonicalize(entry));
    }
    if (value && typeof value === "object") {
      const record = value;
      const sorted = {};
      for (const key of Object.keys(record).sort()) {
        const entry = record[key];
        if (entry === void 0) continue;
        sorted[key] = canonicalize(entry);
      }
      return sorted;
    }
    return value;
  }
  function computePatchSignature(mode, payload) {
    return JSON.stringify([mode, payload.commitMessage, canonicalize(payload.patches)]);
  }
  function djb2Hash(input) {
    let hash = 5381;
    for (let index = 0; index < input.length; index++) {
      hash = hash * 33 ^ input.charCodeAt(index);
    }
    return hash >>> 0;
  }
  function createStablePatchId(mode, payload) {
    return "patch-" + djb2Hash(computePatchSignature(mode, payload)).toString(36);
  }

  // src/ui/hudConfigBindings.ts
  var refreshRepoHistorySelect = null;
  function setRepoHistorySelectRefresher(fn) {
    refreshRepoHistorySelect = fn;
  }
  function refreshRepoHistorySelectNow() {
    refreshRepoHistorySelect?.();
  }
  function bindHudConfigInputs(deps) {
    const { dom, config, state, resetPatchOidState, clearTargetOidState: clearTargetOidState2, renderState, onRepoConfigChanged } = deps;
    const recordCurrentHistory = () => {
      refreshRepoHistorySelect?.();
    };
    const updateRepoTooltips = () => {
      syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, dom.repoInput.value);
      const full = formatFullRepoName(dom.repoInput.value || config.repo, dom.ownerInput.value || config.owner);
      const tip = full ? `Repository: ${full}` : "GitHub Repository (owner/repo)";
      dom.repoInput.title = tip;
      dom.inputCombo.title = tip;
      const branchVal = dom.branchInput.value || config.branch;
      const baseTitle = full ? `Gemini Edge HUD (${full}${branchVal ? ` @ ${branchVal}` : ""})` : "Gemini Edge HUD";
      const waiting = dom.trigger.getAttribute?.("data-update-version")?.trim() || "";
      dom.trigger.title = waiting ? `${baseTitle} \u2014 \u2B06 Update v${waiting} available` : baseTitle;
    };
    dom.repoInput.onchange = () => {
      try {
        const sanitized = sanitizeRepo(sanitizeNoGithubPat(dom.repoInput.value.trim(), "repo"));
        const previousRepo = config.repo;
        saveHudConfig({ repo: sanitized });
        config.repo = sanitized;
        dom.repoInput.value = sanitized;
        updateRepoTooltips();
        if (sanitized !== previousRepo) resetPatchOidState(`Repository changed to "${sanitized}".`);
        recordCurrentHistory();
        onRepoConfigChanged?.();
      } catch (e) {
        alert(e.message);
        dom.repoInput.value = config.repo;
        updateRepoTooltips();
      }
    };
    dom.repoInput.addEventListener("input", updateRepoTooltips);
    dom.repoInput.addEventListener("mouseenter", updateRepoTooltips);
    dom.inputCombo.addEventListener("mouseenter", updateRepoTooltips);
    dom.ownerInput.onchange = () => {
      try {
        const sanitized = sanitizeNoGithubPat(dom.ownerInput.value.trim(), "owner");
        const prevFullRepo = formatFullRepoName(config.repo, config.owner);
        const nextFullRepo = formatFullRepoName(config.repo, sanitized);
        saveHudConfig({ owner: sanitized });
        config.owner = sanitized;
        dom.ownerInput.value = sanitized;
        updateRepoTooltips();
        if (nextFullRepo !== prevFullRepo) resetPatchOidState(`Repository changed to "${nextFullRepo}".`);
        recordCurrentHistory();
        onRepoConfigChanged?.();
      } catch (e) {
        alert(e.message);
        dom.ownerInput.value = config.owner;
        updateRepoTooltips();
      }
    };
    dom.ownerInput.addEventListener("input", updateRepoTooltips);
    dom.branchInput.onchange = () => {
      try {
        const sanitized = sanitizeNoGithubPat(dom.branchInput.value.trim(), "branch");
        const previousBranch = config.branch;
        saveHudConfig({ branch: sanitized });
        config.branch = sanitized;
        dom.branchInput.value = sanitized;
        updateRepoTooltips();
        if (sanitized !== previousBranch) resetPatchOidState(`Branch changed to "${sanitized}".`);
        recordCurrentHistory();
      } catch (e) {
        alert(e.message);
        dom.branchInput.value = config.branch;
        updateRepoTooltips();
      }
    };
    dom.branchInput.addEventListener?.("input", updateRepoTooltips);
    dom.targetBranchInput.onchange = () => {
      try {
        const sanitized = sanitizeNoGithubPat(dom.targetBranchInput.value.trim(), "targetBranch");
        const previousTarget = config.targetBranch || "";
        saveHudConfig({ targetBranch: sanitized });
        config.targetBranch = sanitized;
        dom.targetBranchInput.value = sanitized;
        if (sanitized !== previousTarget) clearTargetOidState2(state);
        recordCurrentHistory();
        renderState();
      } catch (e) {
        alert(e.message);
        dom.targetBranchInput.value = config.targetBranch || "";
      }
    };
    const syncScopeCheckTooltips = () => {
      const onlyPaths = config.onlyIncludePaths !== false;
      const onlyFiles = config.onlyIncludeFiles === true;
      const liveFiles = normalizeIncludeFileList(
        dom.includeFilesInput ? dom.includeFilesInput.value : config.includeFiles
      );
      const hasFiles = liveFiles.length > 0;
      const emptyFilesWarning = onlyFiles && !hasFiles;
      if (dom.onlyIncludePathsLabel) {
        dom.onlyIncludePathsLabel.title = onlyPaths ? onlyFiles ? "Exclusive union: mix only Include Paths folders OR Additional Files (folders still intersect Only Last Commits)" : "Exclusive folder filter: mix only files inside Include Paths (intersects Only Last Commits)" : onlyFiles && hasFiles ? 'Additive folders bypassed while "Only these files" is active' : "Additive folders: add positive Include Paths on top of repo / Only Last Commits (negative ! rules still exclude)";
      }
      if (dom.onlyIncludeFilesLabel) {
        dom.onlyIncludeFilesLabel.classList?.toggle("warning", emptyFilesWarning);
        dom.onlyIncludeFilesLabel.title = emptyFilesWarning ? '\u26A0\uFE0F Additional Files is empty \u2014 "Only these files" has no effect until you enter at least one exact file path' : onlyFiles ? onlyPaths ? "Union mode: mix only Additional Files + Include Paths folders (bypasses .repomixignore for Additional Files; falls back to Additional Files only if Include Paths is empty)" : "Files-only mode: mix strictly Additional Files (bypasses Include Paths, Only Last Commits, and .repomixignore)" : "Additive files: force-include Additional Files alongside the rest of the mix (bypasses .repomixignore)";
      }
      const includeFilesRelated = config.includeFilesRelated === true;
      if (dom.includeFilesRelatedCheck) {
        dom.includeFilesRelatedCheck.disabled = !onlyFiles;
      }
      if (dom.includeFilesRelatedLabel) {
        dom.includeFilesRelatedLabel.classList?.toggle("disabled", !onlyFiles);
        dom.includeFilesRelatedLabel.classList?.toggle("warning", emptyFilesWarning && includeFilesRelated);
        dom.includeFilesRelatedLabel.title = !onlyFiles ? 'Enable "Only these files" first to also include co-located tests & package manifests for Additional Files' : emptyFilesWarning ? "\u26A0\uFE0F Additional Files is empty \u2014 enter at least one exact file path so related tests & manifests can be resolved" : includeFilesRelated ? "Also includes co-located tests, conventional tests & ancestor manifests related to Additional Files" : "Include co-located tests, conventional tests & ancestor manifests related to Additional Files";
      }
    };
    dom.includePathsInput.onchange = () => {
      try {
        const raw = dom.includePathsInput.value.trim();
        const paths = raw.split(",").map((s) => s.trim()).filter(Boolean);
        const saved = saveHudConfig({ includePaths: paths });
        config.includePaths = saved.includePaths;
        dom.includePathsInput.value = saved.includePaths.join(", ");
        syncScopeCheckTooltips();
      } catch (e) {
        alert(e.message);
        dom.includePathsInput.value = (config.includePaths || []).join(", ");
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
        dom.includeFilesInput.value = saved.includeFiles.join(", ");
        syncScopeCheckTooltips();
      } catch (e) {
        alert(e.message);
        dom.includeFilesInput.value = (config.includeFiles || []).join(", ");
        syncScopeCheckTooltips();
      }
    };
    dom.includeFilesInput?.addEventListener?.("input", syncScopeCheckTooltips);
    if (dom.onlyIncludeFilesCheck) {
      dom.onlyIncludeFilesCheck.onchange = () => {
        config.onlyIncludeFiles = dom.onlyIncludeFilesCheck.checked;
        saveHudConfig({ onlyIncludeFiles: config.onlyIncludeFiles });
        syncScopeCheckTooltips();
      };
    }
    if (dom.includeFilesRelatedCheck) {
      dom.includeFilesRelatedCheck.onchange = () => {
        config.includeFilesRelated = dom.includeFilesRelatedCheck.checked;
        saveHudConfig({ includeFilesRelated: config.includeFilesRelated });
        syncScopeCheckTooltips();
      };
    }
    syncScopeCheckTooltips();
    dom.maxChunkCharsInput.onchange = () => {
      const limits = getActivePlatformLimits();
      try {
        const val = parseInt(dom.maxChunkCharsInput.value, 10);
        const safe = Math.max(1e4, Math.min(limits.hardLimit, Number.isFinite(val) ? val : limits.defaultChars));
        saveHudConfig({ maxChunkChars: safe });
        config.maxChunkChars = safe;
        dom.maxChunkCharsInput.value = String(safe);
      } catch (e) {
        alert(e.message);
        dom.maxChunkCharsInput.value = String(config.maxChunkChars || limits.defaultChars);
      }
    };
    if (dom.maxTotalCharsInput) {
      dom.maxTotalCharsInput.onchange = () => {
        const limits = getActivePlatformLimits();
        if (limits.defaultTotalChars === void 0 || !dom.maxTotalCharsInput) return;
        try {
          const safe = clampPlatformTotalChars(dom.maxTotalCharsInput.value, limits.platform) ?? limits.defaultTotalChars;
          saveHudConfig({ maxTotalChars: safe });
          config.maxTotalChars = safe;
          dom.maxTotalCharsInput.value = String(safe);
          if (dom.maxTotalCharsLabel) {
            dom.maxTotalCharsLabel.textContent = formatAiStudioTotalBudgetLabel(safe);
          }
          renderState();
        } catch (e) {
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
        const sanitized = sanitizeNoGithubPat(dom.workerUrlInput.value.trim(), "workerUrl");
        const normalized = sanitized.replace(/\/+$/, "");
        saveHudConfig({ workerUrl: normalized });
        config.workerUrl = normalized;
        dom.workerUrlInput.value = normalized;
      } catch (e) {
        alert(e.message);
        dom.workerUrlInput.value = config.workerUrl;
      }
    };
    dom.secretInput.onchange = () => {
      try {
        const sanitized = sanitizeNoGithubPat(dom.secretInput.value.trim(), "workerSecret");
        saveHudConfig({ workerSecret: sanitized });
        config.workerSecret = sanitized;
      } catch (e) {
        alert(e.message);
        dom.secretInput.value = config.workerSecret;
      }
    };
    let savedNormalIgnoreState = config.onlyLastCommits ? { disableRepomixIgnore: false, disableRepomixIgnoreCf: false } : {
      disableRepomixIgnore: config.disableRepomixIgnore === true,
      disableRepomixIgnoreCf: config.disableRepomixIgnoreCf === true
    };
    const applyIgnoreOverridesForOnlyMode = (enteringOnlyMode) => {
      if (enteringOnlyMode) {
        savedNormalIgnoreState = {
          disableRepomixIgnore: config.disableRepomixIgnore === true,
          disableRepomixIgnoreCf: config.disableRepomixIgnoreCf === true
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
        disableRepomixIgnoreCf: config.disableRepomixIgnoreCf
      });
    };
    const syncOnlyLastCommitsUi = () => {
      const disabled = !config.onlyLastCommits;
      dom.lastCommitsCountInput.disabled = !config.onlyLastCommits;
      dom.includeDiffsCheck.disabled = disabled;
      dom.includeRelatedFilesCheck.disabled = disabled;
      dom.includeDiffsLabel?.classList?.toggle("disabled", disabled);
      dom.includeRelatedFilesLabel?.classList?.toggle("disabled", disabled);
      if (dom.disableRepomixIgnoreLabel) {
        dom.disableRepomixIgnoreLabel.title = config.onlyLastCommits ? "Auto-enabled in Only Last Commits mode: skips .repomixignore so changed files are not hidden (uncheck to re-apply)" : "Disable .repomixignore rules when loading Repo Mix";
      }
      if (dom.disableRepomixIgnoreCfLabel) {
        dom.disableRepomixIgnoreCfLabel.title = config.onlyLastCommits ? "Auto-enabled in Only Last Commits mode: skips .repomixignore.cf so changed files are not hidden (uncheck to re-apply; generated bundles stay blocked)" : "Disable .repomixignore.cf rules when loading Repo Mix";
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
        onlyLastCommits: config.onlyLastCommits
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
        includeRecentCommits: config.includeRecentCommits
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
        disableRepomixIgnoreCf: false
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
        const nextMode = config.undoMode === "revert_commit" ? "ref_move" : "revert_commit";
        config.undoMode = saveHudConfig({ undoMode: nextMode }).undoMode;
        renderState();
      };
    }
  }

  // src/ui/hudRepoHistoryDropdown.ts
  var activeDocumentClickHandler = null;
  var activeDocumentKeydownHandler = null;
  function formatRepoHistoryLabel(entry) {
    const repoLabel = entry.repo.includes("/") ? entry.repo : `${entry.owner}/${entry.repo}`;
    const target = entry.targetBranch ? ` -> ${entry.targetBranch}` : "";
    return `${repoLabel} @ ${entry.branch}${target}`;
  }
  function bindRepoHistoryDropdown(deps) {
    const { dom, config, state, resetPatchOidState, clearTargetOidState: clearTargetOidState2, renderState, onRepoConfigChanged } = deps;
    if (activeDocumentClickHandler) {
      document.removeEventListener("click", activeDocumentClickHandler);
      activeDocumentClickHandler = null;
    }
    if (activeDocumentKeydownHandler) {
      document.removeEventListener("keydown", activeDocumentKeydownHandler);
      activeDocumentKeydownHandler = null;
    }
    const closeMenu = () => {
      dom.repoHistoryMenu.style.display = "none";
      dom.repoHistoryBtn.setAttribute("aria-expanded", "false");
    };
    const openMenu = () => {
      dom.repoHistoryMenu.style.display = "flex";
      dom.repoHistoryBtn.setAttribute("aria-expanded", "true");
    };
    const onSelectEntry = (entry) => {
      const previousRepo = config.repo;
      const previousBranch = config.branch;
      const previousTarget = config.targetBranch || "";
      config.owner = entry.owner || config.owner;
      config.repo = formatFullRepoName(entry.repo || config.repo, config.owner);
      config.branch = entry.branch || config.branch;
      config.targetBranch = entry.targetBranch || "";
      dom.ownerInput.value = config.owner;
      dom.repoInput.value = config.repo;
      syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, config.repo);
      dom.branchInput.value = config.branch;
      dom.targetBranchInput.value = config.targetBranch || "";
      const full = formatFullRepoName(config.repo, config.owner);
      const tip = full ? `Repository: ${full}` : "GitHub Repository (owner/repo or repo name)";
      dom.repoInput.title = tip;
      dom.inputCombo.title = tip;
      dom.trigger.title = full ? `Gemini Edge HUD (${full}${config.branch ? ` @ ${config.branch}` : ""})` : "Gemini Edge HUD";
      saveHudConfig({
        owner: config.owner,
        repo: config.repo,
        branch: config.branch,
        targetBranch: config.targetBranch
      });
      const repoOrBranchChanged = config.repo !== previousRepo || config.branch !== previousBranch;
      if (repoOrBranchChanged) {
        resetPatchOidState(`Switched to "${config.repo} @ ${config.branch}".`);
      } else if ((config.targetBranch || "") !== previousTarget) {
        clearTargetOidState2(state);
      }
      recordFromConfig(config);
      refresh();
      closeMenu();
      renderState();
      onRepoConfigChanged?.();
    };
    const refresh = () => {
      const entries = loadRepoHistory();
      dom.repoHistoryMenu.textContent = "";
      if (entries.length === 0) {
        dom.repoHistoryBtn.disabled = true;
        dom.repoHistoryBtn.title = "No recent repositories";
        closeMenu();
        return;
      }
      dom.repoHistoryBtn.disabled = false;
      dom.repoHistoryBtn.title = "Recent Repositories";
      entries.forEach((entry) => {
        const label = formatRepoHistoryLabel(entry);
        const btn = createHudElement("button", "hud-repo-menu-item", label);
        btn.type = "button";
        btn.title = label;
        btn.onclick = (e) => {
          e.stopPropagation();
          onSelectEntry(entry);
        };
        dom.repoHistoryMenu.appendChild(btn);
      });
    };
    dom.repoHistoryMenu.onclick = (e) => e.stopPropagation();
    dom.repoHistoryBtn.onclick = (e) => {
      e.stopPropagation();
      if (dom.repoHistoryMenu.style.display === "none") {
        refresh();
        const entries = loadRepoHistory();
        if (entries.length > 0) {
          openMenu();
        }
      } else {
        closeMenu();
      }
    };
    const handleOutsideClick = (event) => {
      if (dom.repoHistoryMenu.style.display === "none") return;
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (path.includes(dom.repoHistoryBtn) || path.includes(dom.repoHistoryMenu)) {
        return;
      }
      const target = event.target;
      if (target) {
        if (dom.repoHistoryBtn.contains(target) || dom.repoHistoryMenu.contains(target)) {
          return;
        }
      }
      closeMenu();
    };
    dom.shadowRoot.addEventListener("click", handleOutsideClick);
    activeDocumentClickHandler = handleOutsideClick;
    document.addEventListener("click", handleOutsideClick);
    const handleKeydown = (event) => {
      if (event.key === "Escape" && dom.repoHistoryMenu.style.display !== "none") {
        closeMenu();
      }
    };
    dom.shadowRoot.addEventListener("keydown", handleKeydown);
    activeDocumentKeydownHandler = handleKeydown;
    document.addEventListener("keydown", handleKeydown);
    refresh();
    const refresher = Object.assign(
      () => {
        refresh();
      },
      {
        refresh: () => {
          refresh();
        },
        closeMenu: () => {
          closeMenu();
        }
      }
    );
    return refresher;
  }

  // src/services/batchFormula.ts
  var NEXT_BATCH_PROMPT_PREFIX = "Next batch \u2014 targeting ";
  function normalizeBranch2(branch) {
    return (branch || "").trim().replace(/^refs\/heads\//i, "");
  }
  function resolveBatchTargetMeta(config, state) {
    const branchLabel = normalizeBranch2(config.targetBranch) || normalizeBranch2(config.branch) || "main";
    const targetHeadOid = (state.targetHeadOid || "").trim();
    const targetHeadBranch = normalizeBranch2(state.targetHeadBranch);
    const activeHeadOid = targetHeadOid && targetHeadBranch === branchLabel ? targetHeadOid : (state.headOid || "").trim();
    const repoLabel = formatFullRepoName(config.repo, config.owner || "") || config.repo;
    return { repoLabel, branchLabel, activeHeadOid };
  }
  function buildBatchFormulaPrompt(config, state) {
    const { repoLabel, branchLabel, activeHeadOid } = resolveBatchTargetMeta(config, state);
    const headLabel = activeHeadOid ? ` (base headOid: ${activeHeadOid.slice(0, 7)})` : "";
    const scopeLabel = config.includePaths?.length ? `
- Active path scope: ${config.includePaths.join(", ")}` : "";
    const includeFilesLabel = config.includeFiles?.length ? `
- Additional files (always include): ${config.includeFiles.join(", ")}` : "";
    return [
      `Output all code changes for this batch as a SINGLE atomic V2 GeminiPatchPayload JSON code block targeting ${repoLabel}@${branchLabel}${headLabel}.${scopeLabel}${includeFilesLabel}`,
      "Batch Integration Rules:",
      '1. Emit exactly ONE ```json block with top-level keys "commitMessage" and "patches" (do NOT include worker request fields like branch or expectedHeadOid).',
      '2. Consolidate edits so each file path appears at most ONCE in "patches":',
      ...V2_ACTION_SHAPE_LINES,
      `3. ${VERBATIM_ANCHOR_RULE}`,
      `4. ${PLACEHOLDER_BAN_RULE_STRICT}`,
      `5. ${PRESERVE_API_NO_UNION_REORDER_RULE}`
    ].join("\n");
  }
  function buildNextBatchPrompt(config, state) {
    const { repoLabel, branchLabel, activeHeadOid } = resolveBatchTargetMeta(config, state);
    const headLabel = activeHeadOid ? ` (base headOid: ${activeHeadOid.slice(0, 7)})` : "";
    return `${NEXT_BATCH_PROMPT_PREFIX}${repoLabel}@${branchLabel}${headLabel}`;
  }

  // src/services/preflightDiagnostics.ts
  var MISSING_TARGET_FILE_PATTERN = /target file does not exist/i;
  function normalizePathKey(filePath) {
    return normalizeRepoPath(filePath || "") || (filePath || "").trim();
  }
  function isMissingTargetFileError(err) {
    return err.stage === "SEARCH_REPLACE" && MISSING_TARGET_FILE_PATTERN.test(err.message || "");
  }
  function analyzeWrongRepoOrBranchFailure(errors, operations) {
    const missingFiles = /* @__PURE__ */ new Set();
    for (const err of errors) {
      if (isMissingTargetFileError(err)) {
        const key = normalizePathKey(err.file);
        if (key) missingFiles.add(key);
      }
    }
    if (operations && operations.length > 0) {
      const modifyFiles = /* @__PURE__ */ new Set();
      for (const op of operations) {
        if (op.action === "modify") {
          const key = normalizePathKey(op.path);
          if (key) modifyFiles.add(key);
        }
      }
      const allModifyMissing = Array.from(modifyFiles).every((pathKey) => missingFiles.has(pathKey));
      const hasNonMissingModifyError = errors.some((err) => {
        const key = normalizePathKey(err.file);
        return Boolean(key && modifyFiles.has(key) && !isMissingTargetFileError(err));
      });
      const isLikelyWrongRepo2 = modifyFiles.size >= 2 && missingFiles.size === modifyFiles.size && allModifyMissing && !hasNonMissingModifyError;
      return {
        isLikelyWrongRepo: isLikelyWrongRepo2,
        missingFileCount: missingFiles.size,
        totalModifyFileCount: modifyFiles.size
      };
    }
    const isLikelyWrongRepo = errors.length >= 2 && missingFiles.size >= 2 && errors.every(isMissingTargetFileError);
    return {
      isLikelyWrongRepo,
      missingFileCount: missingFiles.size,
      totalModifyFileCount: missingFiles.size
    };
  }
  function formatWrongRepoWarning(config, meta, missingCount) {
    const repoLabel = formatFullRepoName(config.repo, config.owner) || config.repo || "(unknown repo)";
    const branchLabel = meta?.evaluatedBranch?.trim() || config.targetBranch?.trim() || config.branch || "main";
    const oidSuffix = meta?.evaluatedHeadOid?.trim() ? ` @ ${meta.evaluatedHeadOid.trim().slice(0, 7)}` : "";
    return `\u26A0\uFE0F Wrong repo/branch selected in HUD? All ${missingCount} modified file(s) do not exist on ${repoLabel}@${branchLabel}${oidSuffix} \u2014 verify Repository & Branch in the HUD before asking the LLM to repair.`;
  }

  // src/services/selfHealing.ts
  var MAX_SELF_HEALING_PROMPT_CHARS = 24e3;
  var REPAIR_PROMPT_HEADER_PREFIX = "#solve Linter & Preflight Repair Prompt";
  function stripTargetSnippetTail(message) {
    return message.replace(/\s*Target snippet:(?:\r?\n| )[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, "").trim();
  }
  function compactSingleSnippet(snippet, maxChars = 140) {
    if (!snippet) return "";
    const nonEmpty = snippet.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
    const preview = (nonEmpty.length > 0 ? nonEmpty.slice(0, 2) : [snippet.trim()]).join(" / ");
    if (preview.length <= maxChars) return preview;
    return maxChars <= 3 ? preview.slice(0, maxChars) : `${preview.slice(0, maxChars - 3)}...`;
  }
  function chooseMarkdownFence(content) {
    let maxRun = 2;
    for (const run of content.match(/`+/g) || []) {
      if (run.length > maxRun) maxRun = run.length;
    }
    return "`".repeat(maxRun + 1);
  }
  function guessCodeLang(filePath) {
    const ext = filePath.split(".").pop()?.toLowerCase() || "";
    const map = {
      ts: "ts",
      tsx: "tsx",
      js: "js",
      jsx: "jsx",
      mjs: "js",
      cjs: "js",
      json: "json",
      md: "md",
      css: "css",
      html: "html",
      yml: "yaml",
      yaml: "yaml"
    };
    return map[ext] || "";
  }
  function trimContentToBudget(content, maxChars) {
    if (content.length <= maxChars) return content;
    const kept = [];
    let used = 0;
    for (const line of content.split("\n")) {
      const add = (kept.length > 0 ? 1 : 0) + line.length;
      if (used + add > maxChars) break;
      kept.push(line);
      used += add;
    }
    return kept.length > 0 ? kept.join("\n") : content.slice(0, maxChars);
  }
  function capGroupedErrorText(text, budget, totalErrors) {
    if (text.length <= budget) return text;
    const lines = text.split("\n");
    const kept = [];
    let used = 0;
    for (const line of lines) {
      const add = (kept.length > 0 ? 1 : 0) + line.length;
      if (used + add > budget) break;
      kept.push(line);
      used += add;
    }
    const countKeptErrors = (list) => list.filter((line) => /^ {2}\d+\.\s/.test(line)).length;
    const markerFor = (keptErrors2) => `
... [${Math.max(0, totalErrors - keptErrors2)} more error(s) omitted to preserve prompt budget]`;
    if (markerFor(0).length > budget) return "";
    let keptErrors = countKeptErrors(kept);
    while (kept.length > 0 && kept.join("\n").length + markerFor(keptErrors).length > budget) {
      kept.pop();
      keptErrors = countKeptErrors(kept);
    }
    return `${kept.join("\n")}${markerFor(keptErrors)}`;
  }
  var MAX_PATH_LIST_ITEMS = 40;
  var MAX_PATH_LIST_CHARS = 1200;
  var MIN_ERROR_BUDGET = 400;
  function formatPathList(paths) {
    if (paths.length === 0) return "";
    const joined = paths.join(", ");
    if (paths.length <= MAX_PATH_LIST_ITEMS && joined.length <= MAX_PATH_LIST_CHARS) return joined;
    const kept = [];
    let used = 0;
    for (const item of paths.slice(0, MAX_PATH_LIST_ITEMS)) {
      const add = (kept.length > 0 ? 2 : 0) + item.length;
      if (kept.length > 0 && used + add > MAX_PATH_LIST_CHARS) break;
      kept.push(item);
      used += add;
    }
    const omitted = paths.length - kept.length;
    const suffix = omitted > 0 ? `, ... (+${omitted} more)` : "";
    const joinedKept = kept.join(", ");
    if (joinedKept.length + suffix.length <= MAX_PATH_LIST_CHARS) return `${joinedKept}${suffix}`;
    const room = Math.max(0, MAX_PATH_LIST_CHARS - suffix.length - 3);
    return `${joinedKept.slice(0, room)}...${suffix}`;
  }
  function formatGroupedErrors(errors) {
    const errorsByFile = /* @__PURE__ */ new Map();
    for (const err of errors) {
      const key = err.file || "(unknown)";
      const list = errorsByFile.get(key);
      if (list) list.push(err);
      else errorsByFile.set(key, [err]);
    }
    if (errorsByFile.size === 0) return { groupedText: "(none reported)", errorsByFile };
    const sections = [];
    for (const [file, fileErrors] of errorsByFile.entries()) {
      const lines = [`- ${file} (${fileErrors.length}):`];
      fileErrors.forEach((err, idx) => {
        const loc = err.line ? err.column ? `:${err.line}:${err.column}` : `:${err.line}` : "";
        const blockLabel = typeof err.blockIndex === "number" ? typeof err.blockCount === "number" ? `[Block ${err.blockIndex}/${err.blockCount}] ` : `[Block ${err.blockIndex}] ` : "";
        const cleanMessage = stripTargetSnippetTail(err.message || "");
        const hintLine = err.matchHint ? `
     Hint: ${err.matchHint}` : "";
        const compact = compactSingleSnippet(err.codeSnippet);
        const snippetLine = compact && !cleanMessage.includes(compact) ? `
     Snippet: ${compact}` : "";
        lines.push(`  ${idx + 1}. [${err.stage}] ${blockLabel}${file}${loc} \u2014 ${cleanMessage}${hintLine}${snippetLine}`);
      });
      sections.push(lines.join("\n"));
    }
    return { groupedText: sections.join("\n"), errorsByFile };
  }
  function renderContextList(fileContexts, header, remainingBudget) {
    if (fileContexts.length === 0 || remainingBudget < 160 || header.length >= remainingBudget) return "";
    const parts = [header];
    let used = header.length;
    for (const ctx of fileContexts) {
      const scopeLabel = !ctx.truncated ? `(full file, ${ctx.totalLines} lines)` : `(excerpt lines ${ctx.lineStart ?? 1}-${ctx.lineEnd ?? ctx.totalLines} of ${ctx.totalLines})`;
      const title = `### ${ctx.path} ${scopeLabel}
`;
      const fence = chooseMarkdownFence(ctx.content);
      const openFence = `${fence}${guessCodeLang(ctx.path)}
`;
      const closeFence = `
${fence}
`;
      const avail = remainingBudget - used - (title.length + openFence.length + closeFence.length);
      if (avail < 80) break;
      const body = ctx.content.length <= avail ? ctx.content : trimContentToBudget(ctx.content, avail);
      if (!body) break;
      const finalTitle = body.length < ctx.content.length && !ctx.truncated ? `### ${ctx.path} (trimmed to prompt budget, ${ctx.totalLines} total lines)
` : title;
      const block = `${finalTitle}${openFence}${body}${closeFence}`;
      if (used + block.length > remainingBudget) break;
      parts.push(block);
      used += block.length;
    }
    return parts.length > 1 ? parts.join("") : "";
  }
  function buildGroundTruthSection(liveContexts, postPatchContexts, effectiveBranch, effectiveHeadOid, remainingBudget) {
    const liveHeader = `
LIVE FILE GROUND TRUTH (branch "${effectiveBranch}" @ ${effectiveHeadOid}, copy-paste verbatim for "search" anchors):
`;
    const liveSection = renderContextList(liveContexts, liveHeader, remainingBudget);
    const postHeader = `
REJECTED POST-PATCH RESULT (uncommitted in-memory output where preflight failed \u2014 inspect to fix syntax/rule errors; NEVER copy "search" anchors from this section for existing files):
`;
    const postSection = renderContextList(postPatchContexts, postHeader, remainingBudget - liveSection.length);
    return `${liveSection}${postSection}`;
  }
  function buildSelfHealingPrompt(errors, repo, branch, headOid, retryAttempt, options) {
    const effectiveBranch = options?.evaluatedBranch?.trim() || options?.targetBranch?.trim() || branch;
    const effectiveHeadOid = options?.evaluatedHeadOid?.trim() || headOid || "(unknown)";
    const targetFiles = (options?.targetFiles || []).filter(Boolean);
    const targetFilesStr = targetFiles.length > 0 ? formatPathList(targetFiles) : "(resolve all affected files from errors below)";
    const { groupedText, errorsByFile } = formatGroupedErrors(errors);
    const errorFiles = Array.from(errorsByFile.keys());
    const errorFileSet = new Set(errorFiles);
    const validFiles = targetFiles.filter((file) => !errorFileSet.has(file));
    const batchBreakdownSection = validFiles.length > 0 ? `
Whole-Batch Status Breakdown:
- Files With Errors (${errorFiles.length}): ${formatPathList(errorFiles)}
- Already Valid Files (keep intact in your single consolidated replacement JSON \u2014 nothing was committed) (${validFiles.length}): ${formatPathList(validFiles)}
` : "";
    const contexts = options?.fileContexts || [];
    const liveContexts = contexts.filter((ctx) => ctx.source !== "post_patch");
    const postPatchContexts = contexts.filter((ctx) => ctx.source === "post_patch");
    const fullContextPaths = new Set(liveContexts.filter((ctx) => !ctx.truncated).map((ctx) => ctx.path));
    const fullContentEligible = errorFiles.filter((file) => {
      if (!fullContextPaths.has(file)) return false;
      const searchErrCount = (errorsByFile.get(file) || []).filter((e) => e.stage === "SEARCH_REPLACE").length;
      return searchErrCount >= 3 || retryAttempt >= 2;
    });
    const escalationInstruction = fullContentEligible.length > 0 ? `
5. Escalation Permitted: For ${fullContentEligible.join(", ")} (full live file provided below), you may use "action": "modify" with complete "fullContent" (100% verbatim file with fixes, zero placeholders) instead of fragile search/replace blocks.` : "";
    const hasSyntaxOrPostPatch = postPatchContexts.length > 0 || errors.some((e) => e.stage === "OXC_SYNTAX");
    const syntaxInstruction = hasSyntaxOrPostPatch ? `
${fullContentEligible.length > 0 ? "6" : "5"}. Syntax & Ground-Truth Rule: Nothing was committed; "search" anchors for existing files MUST come verbatim from LIVE FILE GROUND TRUTH (never from REJECTED POST-PATCH RESULT). For any "(Opened at line X, col Y)" bracket mismatch, inspect the full opening-to-closing span.` : "";
    const commitMessage = options?.originalCommitMessage?.trim() || `fix: resolve preflight linter errors (repair #${retryAttempt})`;
    const maxChars = options?.maxPromptChars && options.maxPromptChars > 0 ? options.maxPromptChars : MAX_SELF_HEALING_PROMPT_CHARS;
    const renderPromptHeader = (scopeStr, breakdownSection) => `${REPAIR_PROMPT_HEADER_PREFIX} (Repair #${retryAttempt})

The previous patch for repository "${repo}" on branch "${effectiveBranch}" was rejected during preflight validation.
Evaluated HEAD commit: "${effectiveHeadOid}".
Target Files in Scope: ${scopeStr}
${breakdownSection}
Aggregated Preflight & Snippet Errors (${errors.length}):
`;
    const promptInstructions = `

Fix Instructions:
1. Fix ALL listed syntax, missing-path, and rule errors across all affected files in a single cohesive response, keeping any already-valid files intact in the consolidated batch.
2. Hard Guardrail: NEVER use placeholder comments like ${PLACEHOLDER_BAN_EXAMPLES_EXTENDED}. Always provide complete search/replace blocks or full file content.
3. ${ANCHOR_CONTEXT_RULE_SELF_HEALING}
4. Output Format: Emit exactly ONE directly importable Markdown/JSON patch block (\`\`\`json or \`\`\`md) containing a single valid GeminiPatchPayload JSON object (payload only \u2014 do NOT include worker fields like "branch" or "expectedHeadOid"). Every patch in "patches" MUST include an exact repo-relative "path" (e.g. "src/App.tsx") and at most one entry per file ("modify" requires "blocks", "create" requires "fullContent" \u2014 never "content", "delete" takes no content fields):
   - Top-level keys: "commitMessage" (use ${JSON.stringify(commitMessage)}) and "patches" (array of file operations).
   - Operations: "action": "modify" with "blocks" of { "search": "...", "replace": "..." }; "action": "create" with "fullContent" (never "content"); "action": "delete" with no content fields.${escalationInstruction}${syntaxInstruction}
`;
    const headerBudget = maxChars - MIN_ERROR_BUDGET;
    const minimalScope = targetFiles.length > 0 ? `${targetFiles.length} files (first: ${targetFiles[0]}, last: ${targetFiles[targetFiles.length - 1]})` : "(resolve all affected files from errors below)";
    let promptHeader = renderPromptHeader(targetFilesStr, batchBreakdownSection);
    if (promptHeader.length + promptInstructions.length > headerBudget) {
      promptHeader = renderPromptHeader(targetFilesStr, "");
    }
    if (promptHeader.length + promptInstructions.length > headerBudget) {
      promptHeader = renderPromptHeader(minimalScope, "");
    }
    const errorBudget = Math.max(0, maxChars - promptHeader.length - promptInstructions.length);
    const budgetedErrors = capGroupedErrorText(groupedText, errorBudget, errors.length);
    const corePrompt = `${promptHeader}${budgetedErrors}${promptInstructions}`;
    const groundTruth = buildGroundTruthSection(
      liveContexts,
      postPatchContexts,
      effectiveBranch,
      effectiveHeadOid,
      maxChars - corePrompt.length
    );
    const fullPrompt = `${corePrompt}${groundTruth}`;
    if (fullPrompt.length <= maxChars) return fullPrompt;
    const groundTruthBudget = Math.max(0, maxChars - corePrompt.length);
    const capped = `${corePrompt}${groundTruth.slice(0, groundTruthBudget)}`;
    return capped.length <= maxChars ? capped : capped.slice(0, maxChars);
  }
  function injectManualRepairPrompt(errors, cfg, state, options) {
    if (!Array.isArray(errors) || errors.length === 0) {
      return {
        injected: false,
        nextRepairCount: state.retryCount || 0,
        reason: "NO_ERRORS_REPORTED"
      };
    }
    const nextRepairCount = (state.retryCount || 0) + 1;
    const prompt = buildSelfHealingPrompt(errors, cfg.repo, cfg.branch, state.headOid, nextRepairCount, {
      targetFiles: options?.targetFiles ?? state.lastRepairMeta?.targetFiles,
      targetBranch: options?.targetBranch ?? (cfg.targetBranch?.trim() || void 0),
      originalCommitMessage: options?.originalCommitMessage ?? state.lastRepairMeta?.commitMessage,
      evaluatedBranch: options?.evaluatedBranch ?? state.lastRepairMeta?.evaluatedBranch,
      evaluatedHeadOid: options?.evaluatedHeadOid ?? state.lastRepairMeta?.evaluatedHeadOid,
      fileContexts: options?.fileContexts ?? state.lastFileContexts,
      maxPromptChars: options?.maxPromptChars
    });
    if (injectPromptText(prompt, false, {
      replacePrefix: REPAIR_PROMPT_HEADER_PREFIX
    }) === false) {
      return {
        injected: false,
        nextRepairCount: state.retryCount || 0,
        prompt,
        reason: "PROMPT_INPUT_NOT_FOUND"
      };
    }
    return {
      injected: true,
      nextRepairCount,
      prompt,
      reason: "MANUAL_REPAIR_INJECTED"
    };
  }

  // src/services/patchQueue.ts
  var MAX_QUEUED_PATCHES = 20;
  function findDuplicatePatchId(queue, candidate) {
    const signature = computePatchSignature(candidate.mode, candidate.payload);
    const found = queue.find(
      (existing) => existing.id === candidate.id || computePatchSignature(existing.mode, existing.payload) === signature
    );
    return found ? found.id : null;
  }
  function isDuplicatePatch(queue, candidate) {
    return findDuplicatePatchId(queue, candidate) !== null;
  }
  function enqueueHarvestedPatch(queue, patch) {
    if (isDuplicatePatch(queue, patch)) return queue;
    return [patch, ...queue].slice(0, MAX_QUEUED_PATCHES);
  }
  function removeHarvestedPatch(queue, patchId) {
    return queue.filter((entry) => entry.id !== patchId);
  }
  function fifoQueue(queue) {
    return [...queue].reverse();
  }
  function activeQueue(queue) {
    return queue.filter((entry) => entry.reviewStatus !== "revision-pending");
  }
  function formatBatchCommitMessage(commitMessages, fallbackCount) {
    const seen = /* @__PURE__ */ new Set();
    const cleaned = [];
    for (const raw of commitMessages) {
      const normalized = (raw || "").trim().replace(/^(?:batch:\s*)+/i, "").trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      cleaned.push(normalized);
    }
    return `batch: ${cleaned.join(" | ") || `${fallbackCount} harvested patches`}`;
  }
  async function runPatchQueue(queue, apply, onProgress) {
    const ordered = fifoQueue(activeQueue(queue));
    const total = ordered.length;
    let applied = 0;
    for (let index = 0; index < total; index++) {
      const patch = ordered[index];
      onProgress(patch, index, total);
      if (!await apply(patch)) return { applied, total };
      applied++;
    }
    return { applied, total };
  }
  function partitionQueueForHolisticCheck(queue, options) {
    const sourceQueue = options?.includeRevisionPending ? queue : activeQueue(queue);
    const ordered = fifoQueue(sourceQueue);
    const totalSnippets = ordered.length;
    const localErrors = [];
    const targetFiles = [];
    const validOperations = [];
    const forbidPatterns = [];
    const requireExports = {};
    const commitMessages = [];
    const patchIdsByPath = {};
    const localErrorPatchIdsSet = /* @__PURE__ */ new Set();
    const attribution = {};
    for (let snippetIndex = 0; snippetIndex < ordered.length; snippetIndex++) {
      const entry = ordered[snippetIndex];
      const operations = entry.payload?.patches ?? [];
      if (operations.length === 0) {
        localErrors.push({
          file: `(empty snippet #${snippetIndex + 1})`,
          stage: "SEARCH_REPLACE",
          message: "Code snippet contains no valid patch operations."
        });
        localErrorPatchIdsSet.add(entry.id);
        attribution[localErrors.length - 1] = "exact";
      }
      for (const op of operations) {
        const issue = findRepoPathIssue(op.path);
        if (issue !== null) {
          const preview = (op.blocks?.[0]?.search || op.unifiedDiff || op.fullContent || entry.commitMessage || "").slice(
            0,
            120
          );
          localErrors.push({
            file: op.path?.trim() || `(missing path in snippet #${snippetIndex + 1})`,
            stage: "SEARCH_REPLACE",
            message: `${issue} Provide a repo-relative path (e.g. "src/App.tsx") in the consolidated patch.`,
            codeSnippet: preview || void 0
          });
          localErrorPatchIdsSet.add(entry.id);
          attribution[localErrors.length - 1] = "exact";
          continue;
        }
        const normPath = normalizeRepoPath(op.path);
        if (!targetFiles.includes(normPath)) {
          targetFiles.push(normPath);
        }
        if (!patchIdsByPath[normPath]) patchIdsByPath[normPath] = [];
        if (!patchIdsByPath[normPath].includes(entry.id)) {
          patchIdsByPath[normPath].push(entry.id);
        }
        const clonedOp = {
          ...op,
          path: normPath,
          ...op.blocks ? { blocks: op.blocks.map((b) => ({ ...b })) } : {}
        };
        let lastIdx = -1;
        for (let i = validOperations.length - 1; i >= 0; i--) {
          if (validOperations[i].path === normPath) {
            lastIdx = i;
            break;
          }
        }
        const existingOp = lastIdx >= 0 ? validOperations[lastIdx] : void 0;
        if (existingOp && existingOp.action === "modify" && clonedOp.action === "modify" && existingOp.blocks && clonedOp.blocks && typeof existingOp.fullContent !== "string" && typeof clonedOp.fullContent !== "string" && typeof existingOp.unifiedDiff !== "string" && typeof clonedOp.unifiedDiff !== "string") {
          existingOp.blocks.push(...clonedOp.blocks);
        } else {
          validOperations.push(clonedOp);
        }
      }
      for (const pattern of entry.payload?.preflight?.forbidPatterns ?? []) {
        if (!forbidPatterns.includes(pattern)) forbidPatterns.push(pattern);
      }
      for (const [filePath, symbols] of Object.entries(entry.payload?.preflight?.requireExports ?? {})) {
        const normExportPath = normalizeRepoPath(filePath) || filePath;
        const merged = requireExports[normExportPath] ?? [];
        for (const symbol of symbols) {
          if (!merged.includes(symbol)) merged.push(symbol);
        }
        requireExports[normExportPath] = merged;
      }
      if (entry.commitMessage) {
        commitMessages.push(entry.commitMessage);
      }
    }
    let validBatch = null;
    if (validOperations.length > 0) {
      const payload = {
        commitMessage: formatBatchCommitMessage(commitMessages, ordered.length),
        patches: validOperations
      };
      if (forbidPatterns.length > 0 || Object.keys(requireExports).length > 0) {
        payload.preflight = {};
        if (forbidPatterns.length > 0) payload.preflight.forbidPatterns = forbidPatterns;
        if (Object.keys(requireExports).length > 0) payload.preflight.requireExports = requireExports;
      }
      validBatch = {
        id: createStablePatchId("v2_json", payload),
        mode: "v2_json",
        commitMessage: payload.commitMessage,
        payload,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      };
    }
    return {
      validBatch,
      localErrors,
      targetFiles,
      totalSnippets,
      patchIdsByPath,
      localErrorPatchIds: Array.from(localErrorPatchIdsSet),
      attribution
    };
  }

  // ../../shared/lineDiff.ts
  var DEFAULT_DIFF_CONTEXT_LINES = 3;
  var DEFAULT_MAX_MYERS_EDIT_DISTANCE = 1200;
  var EOL_ONLY_DIFF_META_LINE = "\\ Line endings / trailing newline changed";
  function isCrlfFilePath(filePath = "") {
    return /\.(?:bat|cmd)$/i.test(filePath.trim());
  }
  function splitLinesForDiff(text) {
    if (!text) return [];
    const normalized = text.replace(/\r\n?/g, "\n");
    const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
    if (trimmed.length === 0 && !normalized.includes("\n")) return [];
    return trimmed.split("\n");
  }
  function buildUnifiedHunkHeader(oldStart, oldCount, newStart, newCount) {
    return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  }
  function buildFallbackReplaceOps(oldMid, newMid, oldOffset, newOffset) {
    const ops = [];
    for (let i = 0; i < oldMid.length; i += 1) {
      ops.push({ type: "-", oldIndex: oldOffset + i, newIndex: -1, text: oldMid[i] });
    }
    for (let j = 0; j < newMid.length; j += 1) {
      ops.push({ type: "+", oldIndex: -1, newIndex: newOffset + j, text: newMid[j] });
    }
    return ops;
  }
  function readParityTrace(snapshot, stepD, diagK) {
    return snapshot[diagK + stepD >> 1];
  }
  function computeMyersMiddleOps(oldMid, newMid, oldOffset, newOffset, maxEditDistance) {
    const n = oldMid.length;
    const m = newMid.length;
    if (n === 0 && m === 0) return [];
    if (n === 0) return newMid.map((text, idx) => ({ type: "+", oldIndex: -1, newIndex: newOffset + idx, text }));
    if (m === 0) return oldMid.map((text, idx) => ({ type: "-", oldIndex: oldOffset + idx, newIndex: -1, text }));
    const limitD = Math.min(n + m, Math.max(0, Math.floor(maxEditDistance)));
    const offset = limitD + 1;
    const v = new Int32Array(2 * limitD + 3);
    const trace = [];
    let foundD = -1;
    for (let d = 0; d <= limitD; d += 1) {
      const snapshot = new Int32Array(d + 1);
      for (let k = -d; k <= d; k += 2) {
        let x2 = d === 0 ? 0 : k === -d || k !== d && v[offset + k - 1] < v[offset + k + 1] ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y2 = x2 - k;
        while (x2 < n && y2 < m && oldMid[x2] === newMid[y2]) {
          x2 += 1;
          y2 += 1;
        }
        v[offset + k] = x2;
        snapshot[k + d >> 1] = x2;
        if (x2 === n && y2 === m) {
          foundD = d;
          break;
        }
      }
      trace.push(snapshot);
      if (foundD !== -1) break;
    }
    if (foundD === -1) return buildFallbackReplaceOps(oldMid, newMid, oldOffset, newOffset);
    const reversedOps = [];
    let x = n;
    let y = m;
    for (let d = foundD; d > 0; d -= 1) {
      const prev = trace[d - 1];
      const k = x - y;
      const prevK = k === -d || k !== d && readParityTrace(prev, d - 1, k - 1) < readParityTrace(prev, d - 1, k + 1) ? k + 1 : k - 1;
      const prevX = readParityTrace(prev, d - 1, prevK);
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        reversedOps.push({ type: " ", oldIndex: oldOffset + x - 1, newIndex: newOffset + y - 1, text: oldMid[x - 1] });
        x -= 1;
        y -= 1;
      }
      reversedOps.push(
        x === prevX ? { type: "+", oldIndex: -1, newIndex: newOffset + prevY, text: newMid[prevY] } : { type: "-", oldIndex: oldOffset + prevX, newIndex: -1, text: oldMid[prevX] }
      );
      x = prevX;
      y = prevY;
    }
    while (x > 0 && y > 0) {
      reversedOps.push({ type: " ", oldIndex: oldOffset + x - 1, newIndex: newOffset + y - 1, text: oldMid[x - 1] });
      x -= 1;
      y -= 1;
    }
    return reversedOps.reverse();
  }
  function computeLineDiffOps(oldLines, newLines, options) {
    let prefixLen = 0;
    while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen]) {
      prefixLen += 1;
    }
    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (oldEnd >= prefixLen && newEnd >= prefixLen && oldLines[oldEnd] === newLines[newEnd]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    const oldMid = oldLines.slice(prefixLen, oldEnd + 1);
    const newMid = newLines.slice(prefixLen, newEnd + 1);
    const maxEditDistance = options?.maxEditDistance ?? DEFAULT_MAX_MYERS_EDIT_DISTANCE;
    const midOps = computeMyersMiddleOps(oldMid, newMid, prefixLen, prefixLen, maxEditDistance);
    const fullOps = [];
    for (let idx = 0; idx < prefixLen; idx += 1) {
      fullOps.push({ type: " ", oldIndex: idx, newIndex: idx, text: oldLines[idx] });
    }
    fullOps.push(...midOps);
    const suffixStartOld = oldEnd + 1;
    const suffixStartNew = newEnd + 1;
    for (let k = 0; k < oldLines.length - suffixStartOld; k += 1) {
      const oIdx = suffixStartOld + k;
      fullOps.push({ type: " ", oldIndex: oIdx, newIndex: suffixStartNew + k, text: oldLines[oIdx] });
    }
    return fullOps;
  }
  function buildUnifiedHunksFromOps(fullOps, contextLines = DEFAULT_DIFF_CONTEXT_LINES) {
    const ctx = Math.max(0, Math.floor(contextLines));
    let additions = 0;
    let deletions = 0;
    const changeIndices = [];
    for (let idx = 0; idx < fullOps.length; idx += 1) {
      const type = fullOps[idx].type;
      if (type === "+") {
        additions += 1;
        changeIndices.push(idx);
      } else if (type === "-") {
        deletions += 1;
        changeIndices.push(idx);
      }
    }
    if (changeIndices.length === 0) {
      return { additions: 0, deletions: 0, unifiedDiff: "" };
    }
    const hunkRanges = [];
    for (const changeIdx of changeIndices) {
      const start = Math.max(0, changeIdx - ctx);
      const end = Math.min(fullOps.length - 1, changeIdx + ctx);
      const prev = hunkRanges[hunkRanges.length - 1];
      if (prev && start <= prev.end + 1) {
        prev.end = Math.max(prev.end, end);
      } else {
        hunkRanges.push({ start, end });
      }
    }
    const hunkBlocks = [];
    let cursor = 0;
    let oldSeenBefore = 0;
    let newSeenBefore = 0;
    for (const range of hunkRanges) {
      while (cursor < range.start) {
        if (fullOps[cursor].type !== "+") oldSeenBefore += 1;
        if (fullOps[cursor].type !== "-") newSeenBefore += 1;
        cursor += 1;
      }
      let oldCount = 0;
      let newCount = 0;
      let firstOld = -1;
      let firstNew = -1;
      const bodyLines = [];
      for (let idx = range.start; idx <= range.end; idx += 1) {
        const op = fullOps[idx];
        if (op.type === " ") {
          if (firstOld === -1) firstOld = op.oldIndex + 1;
          if (firstNew === -1) firstNew = op.newIndex + 1;
          oldCount += 1;
          newCount += 1;
          bodyLines.push(` ${op.text}`);
        } else if (op.type === "-") {
          if (firstOld === -1) firstOld = op.oldIndex + 1;
          oldCount += 1;
          bodyLines.push(`-${op.text}`);
        } else {
          if (firstNew === -1) firstNew = op.newIndex + 1;
          newCount += 1;
          bodyLines.push(`+${op.text}`);
        }
      }
      const oldStart = oldCount === 0 ? oldSeenBefore : firstOld === -1 ? oldSeenBefore + 1 : firstOld;
      const newStart = newCount === 0 ? newSeenBefore : firstNew === -1 ? newSeenBefore + 1 : firstNew;
      hunkBlocks.push(buildUnifiedHunkHeader(oldStart, oldCount, newStart, newCount), ...bodyLines);
    }
    return { additions, deletions, unifiedDiff: hunkBlocks.join("\n") };
  }
  function buildUnifiedDiffFromContents(oldContent, newContent, options) {
    const ops = computeLineDiffOps(splitLinesForDiff(oldContent), splitLinesForDiff(newContent), options);
    const result = buildUnifiedHunksFromOps(ops, options?.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES);
    if (result.additions === 0 && result.deletions === 0 && oldContent !== newContent) {
      return { additions: 0, deletions: 0, unifiedDiff: EOL_ONLY_DIFF_META_LINE };
    }
    return result;
  }

  // src/services/v2PatchCanonical.ts
  var HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;
  var FILE_HEADER_RE = /^(?:diff --git |index |--- |\+\+\+ )/;
  var TRUNCATED_LINE_RE = /^\.\.\.\s*\[.*truncated.*\]$/i;
  function normalizeTextForRepoPath(text, filePath) {
    const lf = text.replace(/\r\n?/g, "\n");
    return isCrlfFilePath(filePath) ? lf.replace(/\n/g, "\r\n") : lf;
  }
  function isExportableUnifiedDiff(workerDiff) {
    if (!workerDiff || workerDiff.action !== "modify" || workerDiff.truncated) {
      return false;
    }
    if (typeof workerDiff.unifiedDiff !== "string") {
      return false;
    }
    if (workerDiff.additions + workerDiff.deletions <= 0) {
      return false;
    }
    const normalized = workerDiff.unifiedDiff.replace(/\r\n?/g, "\n").trimEnd();
    if (!normalized || normalized === EOL_ONLY_DIFF_META_LINE) {
      return false;
    }
    const lines = normalized.split("\n");
    let hunkCount = 0;
    let inHunk = false;
    let expectedOld = 0;
    let expectedNew = 0;
    let seenOld = 0;
    let seenNew = 0;
    let hasChangeLine = false;
    for (const line of lines) {
      if (TRUNCATED_LINE_RE.test(line) || line === EOL_ONLY_DIFF_META_LINE) {
        return false;
      }
      const headerMatch = line.match(HUNK_HEADER_RE);
      if (headerMatch) {
        if (inHunk && (seenOld !== expectedOld || seenNew !== expectedNew)) {
          return false;
        }
        hunkCount += 1;
        inHunk = true;
        expectedOld = headerMatch[2] !== void 0 ? parseInt(headerMatch[2], 10) : 1;
        expectedNew = headerMatch[4] !== void 0 ? parseInt(headerMatch[4], 10) : 1;
        seenOld = 0;
        seenNew = 0;
        continue;
      }
      if (!inHunk) {
        if (line.length === 0 || FILE_HEADER_RE.test(line)) {
          continue;
        }
        return false;
      }
      if (line.startsWith("\\")) {
        continue;
      }
      if (line.startsWith(" ")) {
        seenOld += 1;
        seenNew += 1;
        continue;
      }
      if (line.startsWith("-")) {
        seenOld += 1;
        hasChangeLine = true;
        continue;
      }
      if (line.startsWith("+")) {
        seenNew += 1;
        hasChangeLine = true;
        continue;
      }
      if (seenOld === expectedOld && seenNew === expectedNew && FILE_HEADER_RE.test(line)) {
        inHunk = false;
        continue;
      }
      return false;
    }
    if (inHunk && (seenOld !== expectedOld || seenNew !== expectedNew)) {
      return false;
    }
    return hunkCount > 0 && hasChangeLine;
  }
  function cleanOperationForV2(op, workerDiff, preferUnifiedDiff = false) {
    const normPath = normalizeRepoPath(op.path) || op.path.trim();
    if (op.action === "delete") {
      return { path: normPath, action: "delete" };
    }
    if (op.action === "create") {
      return {
        path: normPath,
        action: "create",
        fullContent: normalizeTextForRepoPath(typeof op.fullContent === "string" ? op.fullContent : "", normPath)
      };
    }
    if (preferUnifiedDiff && isExportableUnifiedDiff(workerDiff)) {
      return {
        path: normPath,
        action: "modify",
        unifiedDiff: normalizeTextForRepoPath(workerDiff.unifiedDiff, normPath)
      };
    }
    const out = {
      path: normPath,
      action: "modify"
    };
    if (Array.isArray(op.blocks) && op.blocks.length > 0) {
      out.blocks = op.blocks.map((block) => ({
        search: normalizeTextForRepoPath(block.search, normPath),
        replace: normalizeTextForRepoPath(block.replace, normPath)
      }));
    }
    if (typeof op.unifiedDiff === "string" && op.unifiedDiff.trim().length > 0) {
      out.unifiedDiff = normalizeTextForRepoPath(op.unifiedDiff, normPath);
    }
    if (typeof op.fullContent === "string" && !out.blocks && !out.unifiedDiff) {
      out.fullContent = normalizeTextForRepoPath(op.fullContent, normPath);
    }
    return out;
  }
  function cleanOperationsList(ops, diffByPath, preferUnifiedDiff) {
    const pathCounts = /* @__PURE__ */ new Map();
    for (const op of ops) {
      const norm = normalizeRepoPath(op.path) || op.path.trim();
      pathCounts.set(norm, (pathCounts.get(norm) ?? 0) + 1);
    }
    return ops.map((op) => {
      const norm = normalizeRepoPath(op.path) || op.path.trim();
      const candidateDiff = pathCounts.get(norm) === 1 ? diffByPath.get(norm) : void 0;
      return cleanOperationForV2(op, candidateDiff, preferUnifiedDiff);
    });
  }
  function clonePreflight(preflight) {
    if (!preflight) return void 0;
    const forbidPatterns = Array.isArray(preflight.forbidPatterns) ? preflight.forbidPatterns.filter((p) => typeof p === "string" && p.length > 0) : [];
    const requireExportsEntries = Object.entries(preflight.requireExports ?? {}).filter(
      ([filePath, symbols]) => filePath.trim().length > 0 && Array.isArray(symbols) && symbols.length > 0
    );
    if (forbidPatterns.length === 0 && requireExportsEntries.length === 0) {
      return void 0;
    }
    const out = {};
    if (forbidPatterns.length > 0) out.forbidPatterns = [...forbidPatterns];
    if (requireExportsEntries.length > 0) {
      out.requireExports = Object.fromEntries(
        requireExportsEntries.map(([filePath, symbols]) => [normalizeRepoPath(filePath) || filePath, [...symbols]])
      );
    }
    return out;
  }
  function buildCanonicalV2Payload(input, options) {
    const diffByPath = /* @__PURE__ */ new Map();
    for (const item of options?.dryRunDiffs ?? []) {
      const norm = normalizeRepoPath(item.path) || item.path;
      if (!diffByPath.has(norm)) {
        diffByPath.set(norm, item);
      }
    }
    const preferUnifiedDiff = options?.preferUnifiedDiff === true;
    if (!Array.isArray(input)) {
      const preflight = clonePreflight(input.payload?.preflight);
      const patches = cleanOperationsList(input.payload?.patches ?? [], diffByPath, preferUnifiedDiff);
      return {
        commitMessage: (input.payload?.commitMessage || input.commitMessage || "chore: apply patch").trim(),
        ...preflight ? { preflight } : {},
        patches
      };
    }
    const activeInput = input.filter((item) => item.reviewStatus !== "revision-pending");
    if (activeInput.length === 0) {
      return {
        commitMessage: "chore: empty patch batch",
        patches: []
      };
    }
    if (activeInput.length === 1) {
      return buildCanonicalV2Payload(activeInput[0], options);
    }
    const partitioned = partitionQueueForHolisticCheck(activeInput, { includeRevisionPending: false });
    if (partitioned.validBatch) {
      const batchPayload = partitioned.validBatch.payload;
      const preflight = clonePreflight(batchPayload.preflight);
      const patches = cleanOperationsList(batchPayload.patches, diffByPath, preferUnifiedDiff);
      return {
        commitMessage: batchPayload.commitMessage,
        ...preflight ? { preflight } : {},
        patches
      };
    }
    const rawFallbackOps = [];
    const messages = [];
    for (const item of [...activeInput].reverse()) {
      if (item.commitMessage) messages.push(item.commitMessage);
      for (const op of item.payload?.patches ?? []) {
        rawFallbackOps.push(op);
      }
    }
    return {
      commitMessage: messages.join(" | ").trim() || `batch: ${activeInput.length} patches`,
      patches: cleanOperationsList(rawFallbackOps, diffByPath, preferUnifiedDiff)
    };
  }
  function formatV2PayloadJson(payload) {
    return `${JSON.stringify(payload, null, 2).replace(/\r\n?/g, "\n")}
`;
  }
  function slugifySegment(value, maxLen) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
  }
  function buildExportFilename(repo, branch, payload) {
    const repoTail = (repo || "repo").split("/").filter(Boolean).pop() || "repo";
    const repoSlug = slugifySegment(repoTail, 24) || "repo";
    const branchSlug = slugifySegment(branch || "main", 20) || "main";
    const msgSlug = slugifySegment(payload.commitMessage || "patch", 32) || "patch";
    return `${repoSlug}-${branchSlug}-${msgSlug}.patch.json`;
  }

  // src/services/v2PatchDiff.ts
  var MAX_LOCAL_PREVIEW_LINES = 300;
  var HUNK_HEADER_RE2 = /^@@ -(\d+)(?:,(?:\d+|\?))? \+(\d+)(?:,(?:\d+|\?))? @@/;
  var localDiffViewsCache = /* @__PURE__ */ new WeakMap();
  var workerDiffViewsCache = /* @__PURE__ */ new WeakMap();
  function toWorkerDiffView(filePath, entry) {
    return {
      path: filePath,
      action: entry.action,
      additions: entry.additions,
      deletions: entry.deletions,
      unifiedDiff: entry.unifiedDiff,
      ...entry.truncated ? { truncated: true } : {},
      source: "worker"
    };
  }
  function capPreviewLines(lines, suffix) {
    const truncated = lines.length > MAX_LOCAL_PREVIEW_LINES;
    const shown = truncated ? lines.slice(0, MAX_LOCAL_PREVIEW_LINES) : lines;
    if (truncated) shown.push(`... [${lines.length - MAX_LOCAL_PREVIEW_LINES} ${suffix}]`);
    return { lines: shown, truncated };
  }
  function synthesizeLocalOperationDiff(op) {
    if (op.action === "delete") {
      return { additions: 0, deletions: 1, unifiedDiff: `@@ -1,1 +0,0 @@
-[delete file: ${op.path}]` };
    }
    if (op.action === "create") {
      const lines = splitLinesForDiff(op.fullContent || "");
      const header = lines.length === 0 ? "@@ -0,0 +0,0 @@" : `@@ -0,0 +1,${lines.length} @@`;
      const capped = capPreviewLines(lines.map((line) => `+${line}`), "more lines truncated");
      return {
        additions: lines.length,
        deletions: 0,
        unifiedDiff: [header, ...capped.lines].join("\n"),
        ...capped.truncated ? { truncated: true } : {}
      };
    }
    if (typeof op.unifiedDiff === "string" && op.unifiedDiff.trim().length > 0) {
      const rawLines = op.unifiedDiff.replace(/\r\n?/g, "\n").split("\n");
      let additions = 0;
      let deletions = 0;
      for (const line of rawLines) {
        if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
        else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
      }
      return { additions, deletions, unifiedDiff: rawLines.join("\n").trimEnd() };
    }
    if (Array.isArray(op.blocks) && op.blocks.length > 0) {
      let additions = 0;
      let deletions = 0;
      const allLines = [];
      for (const block of op.blocks) {
        const diff = buildUnifiedDiffFromContents(block.search || "", block.replace || "");
        additions += diff.additions;
        deletions += diff.deletions;
        if (diff.unifiedDiff) allLines.push(...diff.unifiedDiff.split("\n"));
      }
      const capped = capPreviewLines(allLines, "more diff lines truncated");
      return {
        additions,
        deletions,
        unifiedDiff: capped.lines.join("\n"),
        ...capped.truncated ? { truncated: true } : {}
      };
    }
    if (typeof op.fullContent === "string") {
      const lines = splitLinesForDiff(op.fullContent);
      const capped = capPreviewLines(lines.map((line) => `+${line}`), "more lines truncated");
      const header = lines.length === 0 ? "@@ -0,0 +0,0 @@" : `@@ -1,? +1,${lines.length} @@`;
      const body = [
        "\\ Full-content overwrite (run Check for line-by-line diff against repo baseline)",
        header,
        ...capped.lines
      ];
      return {
        additions: lines.length,
        deletions: 0,
        unifiedDiff: body.join("\n"),
        ...capped.truncated ? { truncated: true } : {}
      };
    }
    return { additions: 0, deletions: 0, unifiedDiff: "\\ No diff preview available for this operation" };
  }
  function computeLocalPatchDiffViews(payload) {
    const cached = localDiffViewsCache.get(payload);
    if (cached) return cached;
    const orderedPaths = [];
    const opsByPath = /* @__PURE__ */ new Map();
    for (const op of payload.patches ?? []) {
      const norm = normalizeRepoPath(op.path) || op.path.trim();
      if (!opsByPath.has(norm)) {
        orderedPaths.push(norm);
        opsByPath.set(norm, []);
      }
      opsByPath.get(norm).push({ ...op, path: norm });
    }
    const views = [];
    for (const filePath of orderedPaths) {
      const fileOps = opsByPath.get(filePath) ?? [];
      if (fileOps.length === 0) continue;
      if (fileOps.length === 1) {
        const part = synthesizeLocalOperationDiff(fileOps[0]);
        views.push({
          path: filePath,
          action: fileOps[0].action,
          additions: part.additions,
          deletions: part.deletions,
          unifiedDiff: part.unifiedDiff,
          ...part.truncated ? { truncated: true } : {},
          source: "local"
        });
        continue;
      }
      let additions = 0;
      let deletions = 0;
      let truncated = false;
      const chunks = [];
      for (const op of fileOps) {
        const part = synthesizeLocalOperationDiff(op);
        additions += part.additions;
        deletions += part.deletions;
        if (part.truncated) truncated = true;
        if (part.unifiedDiff) chunks.push(part.unifiedDiff);
      }
      views.push({
        path: filePath,
        action: fileOps[fileOps.length - 1].action,
        additions,
        deletions,
        unifiedDiff: chunks.join("\n"),
        ...truncated ? { truncated: true } : {},
        source: "local"
      });
    }
    localDiffViewsCache.set(payload, views);
    return views;
  }
  function buildPatchDiffViews(payload, workerDiffs) {
    if (!workerDiffs || workerDiffs.length === 0) {
      return computeLocalPatchDiffViews(payload);
    }
    let byWorker = workerDiffViewsCache.get(payload);
    const cachedWorkerViews = byWorker?.get(workerDiffs);
    if (cachedWorkerViews) return cachedWorkerViews;
    const workerMap = /* @__PURE__ */ new Map();
    for (const item of workerDiffs) {
      const norm = normalizeRepoPath(item.path) || item.path;
      if (!workerMap.has(norm)) workerMap.set(norm, { ...item, path: norm });
    }
    const orderedPaths = [];
    const seenPaths = /* @__PURE__ */ new Set();
    const opsByPath = /* @__PURE__ */ new Map();
    for (const op of payload.patches ?? []) {
      const norm = normalizeRepoPath(op.path) || op.path.trim();
      if (!seenPaths.has(norm)) {
        seenPaths.add(norm);
        orderedPaths.push(norm);
      }
      if (!workerMap.has(norm)) {
        if (!opsByPath.has(norm)) opsByPath.set(norm, []);
        opsByPath.get(norm).push({ ...op, path: norm });
      }
    }
    const cachedLocal = localDiffViewsCache.get(payload);
    const cachedLocalByPath = cachedLocal ? new Map(cachedLocal.map((view) => [view.path, view])) : null;
    const views = [];
    for (const filePath of orderedPaths) {
      const workerEntry = workerMap.get(filePath);
      if (workerEntry) {
        views.push(toWorkerDiffView(filePath, workerEntry));
        continue;
      }
      const existingLocal = cachedLocalByPath?.get(filePath);
      if (existingLocal) {
        views.push(existingLocal);
        continue;
      }
      const fileOps = opsByPath.get(filePath) ?? [];
      if (fileOps.length === 0) continue;
      if (fileOps.length === 1) {
        const part = synthesizeLocalOperationDiff(fileOps[0]);
        views.push({
          path: filePath,
          action: fileOps[0].action,
          additions: part.additions,
          deletions: part.deletions,
          unifiedDiff: part.unifiedDiff,
          ...part.truncated ? { truncated: true } : {},
          source: "local"
        });
        continue;
      }
      let additions = 0;
      let deletions = 0;
      let truncated = false;
      const chunks = [];
      for (const op of fileOps) {
        const part = synthesizeLocalOperationDiff(op);
        additions += part.additions;
        deletions += part.deletions;
        if (part.truncated) truncated = true;
        if (part.unifiedDiff) chunks.push(part.unifiedDiff);
      }
      views.push({
        path: filePath,
        action: fileOps[fileOps.length - 1].action,
        additions,
        deletions,
        unifiedDiff: chunks.join("\n"),
        ...truncated ? { truncated: true } : {},
        source: "local"
      });
    }
    for (const [filePath, workerEntry] of workerMap.entries()) {
      if (!seenPaths.has(filePath)) views.push(toWorkerDiffView(filePath, workerEntry));
    }
    if (!byWorker) {
      byWorker = /* @__PURE__ */ new WeakMap();
      workerDiffViewsCache.set(payload, byWorker);
    }
    byWorker.set(workerDiffs, views);
    return views;
  }
  function parseUnifiedDiffLines(unifiedDiff) {
    if (!unifiedDiff) return [];
    const rawLines = unifiedDiff.replace(/\r\n?/g, "\n").split("\n");
    const parsed = [];
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    for (const line of rawLines) {
      if (line.length === 0 && parsed.length === rawLines.length - 1) continue;
      const hunkMatch = line.match(HUNK_HEADER_RE2);
      if (hunkMatch) {
        oldLine = parseInt(hunkMatch[1], 10);
        newLine = parseInt(hunkMatch[2], 10);
        inHunk = true;
        parsed.push({ type: "hunk", text: line });
        continue;
      }
      if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("\\") || line.startsWith("... [")) {
        parsed.push({ type: "meta", text: line });
        continue;
      }
      if (inHunk && line.startsWith("+")) {
        parsed.push({ type: "add", text: line, newLineNumber: newLine });
        newLine += 1;
        continue;
      }
      if (inHunk && line.startsWith("-")) {
        parsed.push({ type: "del", text: line, oldLineNumber: oldLine });
        oldLine += 1;
        continue;
      }
      if (inHunk && line.startsWith(" ")) {
        parsed.push({ type: "context", text: line, oldLineNumber: oldLine, newLineNumber: newLine });
        oldLine += 1;
        newLine += 1;
        continue;
      }
      if (line.startsWith("+")) {
        parsed.push({ type: "add", text: line });
        continue;
      }
      if (line.startsWith("-")) {
        parsed.push({ type: "del", text: line });
        continue;
      }
      parsed.push({ type: "meta", text: line });
    }
    return parsed;
  }
  function summarizePatchDiffs(files) {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { fileCount: files.length, additions, deletions };
  }

  // src/ui/hudDiffElements.ts
  var TRUNCATED_META_RE = /^\.\.\.\s*\[.*truncated.*\]$/i;
  function makeEl(tag, className, textContent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textContent !== void 0) el.textContent = textContent;
    return el;
  }
  function copyTextSafely(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopyText(text));
    }
    return Promise.resolve(fallbackCopyText(text));
  }
  function fallbackCopyText(text) {
    if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body?.appendChild?.(textarea);
      textarea.select?.();
      const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      textarea.remove?.();
      return ok;
    } catch {
      return false;
    }
  }
  function downloadJsonFile(filename, content) {
    if (typeof document === "undefined" || typeof Blob === "undefined") return false;
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return false;
    try {
      const blob = new Blob([content], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.style.display = "none";
      document.body?.appendChild?.(link);
      link.click?.();
      link.remove?.();
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(url);
        } catch {
        }
      }, 500);
      return true;
    } catch {
      return false;
    }
  }
  function isEolOnlyDiffView(fileView) {
    return fileView.additions === 0 && fileView.deletions === 0 && fileView.unifiedDiff.includes(EOL_ONLY_DIFF_META_LINE);
  }
  function appendMetaSummaryBadges(target, files) {
    if (files.some(isEolOnlyDiffView)) {
      target.appendChild(makeEl("span", void 0, " \xB7 "));
      target.appendChild(makeEl("span", "hud-diff-meta-tag eol", "EOL only"));
    }
    if (files.some((f) => Boolean(f.truncated))) {
      target.appendChild(makeEl("span", void 0, " \xB7 "));
      target.appendChild(makeEl("span", "hud-diff-meta-tag truncated", "truncated"));
    }
  }
  function createItemDiffDeltaElement(payload, workerDiffs) {
    const files = buildPatchDiffViews(payload, workerDiffs);
    if (files.length === 0) return null;
    const summary = summarizePatchDiffs(files);
    const el = makeEl("div", "hud-patch-delta-line");
    el.appendChild(makeEl("span", void 0, `${summary.fileCount} file${summary.fileCount === 1 ? "" : "s"} \xB7 `));
    el.appendChild(makeEl("span", "hud-delta-add", `+${summary.additions}`));
    el.appendChild(makeEl("span", void 0, " "));
    el.appendChild(makeEl("span", "hud-delta-del", `-${summary.deletions}`));
    appendMetaSummaryBadges(el, files);
    return el;
  }
  function renderFileDiffBlock(fileView, defaultExpanded) {
    const block = makeEl("div", "hud-diff-file-block");
    let expanded = defaultExpanded;
    const eolOnly = isEolOnlyDiffView(fileView);
    const headerBtn = makeEl("button", "hud-diff-file-header");
    headerBtn.type = "button";
    headerBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    const left = makeEl("span", "hud-diff-file-left");
    const caret = makeEl("span", void 0, expanded ? "\u25BE" : "\u25B8");
    const actionTag = makeEl("span", `hud-diff-action-tag ${fileView.action}`, fileView.action.toUpperCase());
    const pathEl = makeEl("span", "hud-diff-file-path", fileView.path);
    pathEl.title = fileView.path;
    left.appendChild(caret);
    left.appendChild(actionTag);
    left.appendChild(pathEl);
    const right = makeEl("span", "hud-diff-file-right");
    if (eolOnly) {
      const eolTag = makeEl("span", "hud-diff-meta-tag eol", "EOL only");
      eolTag.title = "Only line endings (CRLF/LF) or trailing newline changed";
      right.appendChild(eolTag);
    }
    right.appendChild(makeEl("span", "hud-delta-add", `+${fileView.additions}`));
    right.appendChild(makeEl("span", "hud-delta-del", `-${fileView.deletions}`));
    if (fileView.truncated) {
      const truncTag = makeEl("span", "hud-diff-meta-tag truncated", "truncated");
      truncTag.title = "Diff preview truncated due to size budget \u2014 switch to V2 JSON for full patch";
      right.appendChild(truncTag);
    }
    right.appendChild(makeEl("span", "hud-diff-source-tag", fileView.source === "worker" ? "worker" : "local"));
    headerBtn.appendChild(left);
    headerBtn.appendChild(right);
    block.appendChild(headerBtn);
    const codeWrap = makeEl("div", "hud-diff-code");
    codeWrap.style.display = expanded ? "block" : "none";
    const lines = parseUnifiedDiffLines(fileView.unifiedDiff);
    if (lines.length === 0) {
      codeWrap.appendChild(
        makeEl(
          "div",
          fileView.truncated ? "hud-diff-line meta truncated" : "hud-diff-line meta",
          fileView.truncated ? "\\ Diff truncated (preview budget exceeded \u2014 switch to V2 JSON for full patch)" : "\\ No diff lines available"
        )
      );
    } else {
      let hasTruncatedLine = false;
      for (const line of lines) {
        if (line.type === "meta") {
          const isEolMeta = line.text === EOL_ONLY_DIFF_META_LINE;
          const isTruncMeta = TRUNCATED_META_RE.test(line.text);
          if (isTruncMeta) hasTruncatedLine = true;
          const extraClass = isEolMeta ? " eol" : isTruncMeta ? " truncated" : "";
          const row = makeEl("div", `hud-diff-line meta${extraClass}`);
          row.appendChild(makeEl("span", void 0, line.text));
          codeWrap.appendChild(row);
        } else if (line.type === "hunk") {
          const row = makeEl("div", "hud-diff-line hunk");
          row.appendChild(makeEl("span", void 0, line.text));
          codeWrap.appendChild(row);
        } else {
          const row = makeEl("div", `hud-diff-line ${line.type}`);
          row.appendChild(makeEl("span", "hud-diff-ln", line.oldLineNumber ? String(line.oldLineNumber) : ""));
          row.appendChild(makeEl("span", "hud-diff-ln", line.newLineNumber ? String(line.newLineNumber) : ""));
          row.appendChild(makeEl("span", void 0, line.text));
          codeWrap.appendChild(row);
        }
      }
      if (fileView.truncated && !hasTruncatedLine) {
        codeWrap.appendChild(makeEl("div", "hud-diff-line meta truncated", "... [diff truncated]"));
      }
    }
    block.appendChild(codeWrap);
    headerBtn.onclick = () => {
      expanded = !expanded;
      headerBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
      caret.textContent = expanded ? "\u25BE" : "\u25B8";
      codeWrap.style.display = expanded ? "block" : "none";
    };
    return block;
  }

  // src/ui/hudDiffView.ts
  function createClearedCheckDiffState() {
    return {
      lastCheckDiffs: [],
      lastCheckedPayload: null,
      lastCheckScopeLabel: void 0,
      lastCheckFocusedPatchId: void 0,
      checkDiffExpanded: false
    };
  }
  function resolveDiffViews(payload, workerDiffs, partialWorkerOnly = false) {
    if (partialWorkerOnly && workerDiffs && workerDiffs.length > 0) {
      return buildPatchDiffViews({ commitMessage: payload.commitMessage, patches: [] }, workerDiffs);
    }
    return buildPatchDiffViews(payload, workerDiffs);
  }
  function buildInteractiveDiffPanel(opts) {
    const drawer = makeEl("div", opts.containerClass || "hud-diff-drawer");
    const fileViews = resolveDiffViews(opts.payload, opts.workerDiffs, opts.partialWorkerOnly);
    const summary = summarizePatchDiffs(fileViews);
    const canonicalJson = formatV2PayloadJson(opts.payload);
    const filename = buildExportFilename(opts.repo, opts.branch, opts.payload);
    const toolbar = makeEl("div", "hud-diff-toolbar");
    const segGroup = makeEl("div", "hud-diff-seg-group");
    const diffTabBtn = makeEl("button", `hud-diff-seg-btn${opts.viewMode === "diff" ? " active" : ""}`, "Diff");
    diffTabBtn.type = "button";
    diffTabBtn.onclick = () => {
      if (opts.viewMode !== "diff") opts.onChangeViewMode("diff");
    };
    const jsonTabBtn = makeEl("button", `hud-diff-seg-btn${opts.viewMode === "json" ? " active" : ""}`, "V2 JSON");
    jsonTabBtn.type = "button";
    jsonTabBtn.onclick = () => {
      if (opts.viewMode !== "json") opts.onChangeViewMode("json");
    };
    segGroup.appendChild(diffTabBtn);
    segGroup.appendChild(jsonTabBtn);
    toolbar.appendChild(segGroup);
    const toolActions = makeEl("div", "hud-diff-tool-actions");
    const copyBtn = makeEl("button", "hud-btn hud-btn-secondary hud-diff-tool-btn", "Copy V2");
    copyBtn.type = "button";
    copyBtn.title = "Copy canonical V2 GeminiPatchPayload JSON to clipboard";
    copyBtn.onclick = () => {
      void copyTextSafely(canonicalJson).then((ok) => {
        copyBtn.textContent = ok ? "\u2713 Copied" : "Copy Failed";
        setTimeout(() => {
          copyBtn.textContent = "Copy V2";
        }, 1500);
      });
    };
    toolActions.appendChild(copyBtn);
    const downloadBtn = makeEl("button", "hud-btn hud-btn-secondary hud-diff-tool-btn", "Download");
    downloadBtn.type = "button";
    downloadBtn.title = `Download ${filename}`;
    downloadBtn.onclick = () => {
      const ok = downloadJsonFile(filename, canonicalJson);
      downloadBtn.textContent = ok ? "\u2713 Saved" : "Unavailable";
      setTimeout(() => {
        downloadBtn.textContent = "Download";
      }, 1500);
    };
    toolActions.appendChild(downloadBtn);
    if (opts.onCheck) {
      const checkBtn = makeEl("button", "hud-btn hud-btn-secondary hud-diff-tool-btn", opts.checkLabel || "Check");
      checkBtn.type = "button";
      checkBtn.disabled = opts.isBusy;
      checkBtn.onclick = opts.onCheck;
      toolActions.appendChild(checkBtn);
    }
    if (opts.onApply) {
      const applyBtn = makeEl("button", "hud-btn hud-btn-primary hud-diff-tool-btn", opts.applyLabel || "Apply");
      applyBtn.type = "button";
      applyBtn.disabled = opts.isBusy || Boolean(opts.applyDisabled);
      applyBtn.onclick = opts.onApply;
      toolActions.appendChild(applyBtn);
    }
    if (opts.onClose) {
      const closeBtn = makeEl("button", "hud-btn hud-btn-secondary hud-diff-tool-btn", "\u2715");
      closeBtn.type = "button";
      closeBtn.title = "Close preview";
      closeBtn.setAttribute("aria-label", "Close V2 diff preview");
      closeBtn.onclick = opts.onClose;
      toolActions.appendChild(closeBtn);
    }
    toolbar.appendChild(toolActions);
    drawer.appendChild(toolbar);
    const summaryLine = makeEl("div", "hud-diff-summary-line");
    const leftSummary = makeEl("span", void 0, opts.headerNote || `${summary.fileCount} file(s) changed`);
    const rightSummary = makeEl("span");
    rightSummary.appendChild(makeEl("span", "hud-delta-add", `+${summary.additions}`));
    rightSummary.appendChild(makeEl("span", void 0, " "));
    rightSummary.appendChild(makeEl("span", "hud-delta-del", `-${summary.deletions}`));
    appendMetaSummaryBadges(rightSummary, fileViews);
    summaryLine.appendChild(leftSummary);
    summaryLine.appendChild(rightSummary);
    drawer.appendChild(summaryLine);
    if (opts.viewMode === "json") {
      drawer.appendChild(makeEl("pre", "hud-diff-json-pre", canonicalJson.trimEnd()));
    } else {
      const list = makeEl("div", "hud-diff-files-list");
      if (fileViews.length === 0) {
        list.appendChild(makeEl("div", "hud-diff-line meta", "\\ No file changes in this payload."));
      } else {
        fileViews.forEach((fv, idx) => {
          list.appendChild(renderFileDiffBlock(fv, fileViews.length <= 3 || idx === 0));
        });
      }
      drawer.appendChild(list);
    }
    return drawer;
  }
  function appendCheckResultsDiffSection(container, opts) {
    const files = resolveDiffViews(opts.payload, opts.workerDiffs, Boolean(opts.isPartial));
    const summary = summarizePatchDiffs(files);
    const hasWorker = files.some((f) => f.source === "worker");
    const wrap = makeEl("div", "hud-check-diff-wrap");
    const bar = makeEl("div", "hud-check-diff-bar");
    const toggleBtn = makeEl(
      "button",
      "hud-diff-collapse-toggle",
      `${opts.expanded ? "\u25BE" : "\u25B8"} Changed Files Differences${opts.isPartial ? " (Partial)" : ""}`
    );
    toggleBtn.type = "button";
    toggleBtn.setAttribute("aria-expanded", opts.expanded ? "true" : "false");
    toggleBtn.onclick = opts.onToggleExpand;
    const meta = makeEl("span", "hud-diff-collapse-meta");
    meta.appendChild(makeEl("span", void 0, `${summary.fileCount} file${summary.fileCount === 1 ? "" : "s"} \xB7 `));
    meta.appendChild(makeEl("span", "hud-delta-add", `+${summary.additions}`));
    meta.appendChild(makeEl("span", void 0, " "));
    meta.appendChild(makeEl("span", "hud-delta-del", `-${summary.deletions}`));
    if (hasWorker) meta.appendChild(makeEl("span", void 0, " \xB7 worker"));
    appendMetaSummaryBadges(meta, files);
    bar.appendChild(toggleBtn);
    bar.appendChild(meta);
    wrap.appendChild(bar);
    if (opts.expanded) {
      const scopeText = opts.isFocused ? "Focused patch" : "Batch check";
      const headerNote = opts.isPartial ? `${scopeText} (partial \u2014 preflight failed) \xB7 ${summary.fileCount} valid file(s)` : `${scopeText} \xB7 ${summary.fileCount} file(s)`;
      wrap.appendChild(
        buildInteractiveDiffPanel({
          payload: opts.payload,
          workerDiffs: opts.workerDiffs,
          viewMode: opts.viewMode,
          repo: opts.repo,
          branch: opts.branch,
          isBusy: opts.isBusy,
          partialWorkerOnly: Boolean(opts.isPartial),
          onChangeViewMode: opts.onChangeViewMode,
          onCheck: opts.onCheck,
          checkLabel: opts.isFocused ? "Check" : "Check All",
          onApply: opts.onApply,
          applyLabel: opts.isFocused ? "Apply" : "\u26A1 Apply All",
          applyDisabled: !opts.canApply,
          headerNote
        })
      );
    }
    container.appendChild(wrap);
  }
  function renderCheckResultsDiffFromState(statusBox, opts) {
    const { state, activeCount, fullRepo, branch, isBusy, updateState } = opts;
    const isPreflightFailed = state.status === "PREFLIGHT_FAILED";
    const hasWorkerDiffs = Boolean(state.lastCheckDiffs && state.lastCheckDiffs.length > 0);
    if (isPreflightFailed && !hasWorkerDiffs) return;
    const payload = state.lastCheckedPayload ?? (isPreflightFailed && hasWorkerDiffs ? { commitMessage: state.lastRepairMeta?.commitMessage || "Partial preflight diff", patches: [] } : null);
    if (!payload || payload.patches.length === 0 && !hasWorkerDiffs) return;
    const isFocused = state.lastCheckScopeLabel === "focused";
    const focusedMatch = isFocused && state.lastCheckFocusedPatchId ? state.harvestedPatches.find((p) => p.id === state.lastCheckFocusedPatchId) : void 0;
    const canApply = !isPreflightFailed && (isFocused ? Boolean(focusedMatch) : activeCount > 0);
    appendCheckResultsDiffSection(statusBox, {
      payload,
      workerDiffs: state.lastCheckDiffs,
      expanded: Boolean(state.checkDiffExpanded),
      viewMode: state.checkDiffViewMode || "diff",
      repo: fullRepo,
      branch,
      isBusy,
      canApply,
      isFocused,
      isPartial: isPreflightFailed,
      onToggleExpand: () => updateState({ checkDiffExpanded: !state.checkDiffExpanded }),
      onChangeViewMode: (mode) => updateState({ checkDiffViewMode: mode }),
      onCheck: isFocused && focusedMatch ? () => opts.onCheckPatch?.(focusedMatch) : !isFocused && activeCount > 0 ? opts.onCheckAll : void 0,
      onApply: isFocused && focusedMatch ? () => opts.onApplyPatch(focusedMatch) : !isFocused && activeCount > 0 ? opts.onApplyAll : void 0
    });
  }

  // src/services/patchReviewStore.ts
  var REVIEW_STORE_KEY = "patch_review_store_v1";
  var MAX_RECORDS_PER_SCOPE = 50;
  var MAX_AGE_MS = 7 * 24 * 60 * 60 * 1e3;
  function loadStore() {
    try {
      const raw = getStoredValue(REVIEW_STORE_KEY, "");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((r) => r && typeof r.patchId === "string" && typeof r.timestamp === "number");
    } catch {
      return [];
    }
  }
  function saveStore(records) {
    try {
      setStoredValue(REVIEW_STORE_KEY, JSON.stringify(records));
    } catch {
    }
  }
  function normalizeScopeKeyParts(parts) {
    return [
      (parts.profileKey || "").toLowerCase().trim(),
      (parts.repoFullName || "").toLowerCase().trim(),
      (parts.sourceBranch || "").toLowerCase().trim(),
      (parts.targetBranch || "").toLowerCase().trim(),
      (parts.convoKey || "").trim()
    ].join("|");
  }
  function buildConvoKey() {
    try {
      if (typeof window !== "undefined") {
        const loc = window.location;
        if (loc && loc.origin && loc.pathname) {
          const base = loc.origin + loc.pathname;
          if (base.length > 0) return base;
        }
      }
    } catch {
    }
    try {
      if (typeof sessionStorage !== "undefined") {
        let sid = sessionStorage.getItem("ggb_review_convo_session");
        if (!sid) {
          sid = "sess_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
          sessionStorage.setItem("ggb_review_convo_session", sid);
        }
        return sid;
      }
    } catch {
    }
    return "default";
  }
  function buildReviewScopeKey(parts) {
    return normalizeScopeKeyParts({
      ...parts,
      convoKey: parts.convoKey || buildConvoKey()
    });
  }
  function buildHudReviewScope(config) {
    return {
      profileKey: "default",
      repoFullName: formatFullRepoName(config.repo, config.owner),
      sourceBranch: config.branch,
      targetBranch: config.targetBranch || config.branch,
      convoKey: buildConvoKey()
    };
  }
  function resolveReviewScopeKey(scope) {
    return typeof scope === "string" ? scope : buildReviewScopeKey(scope);
  }
  function isRevisionPending(patchId, scope) {
    const scopeKey = resolveReviewScopeKey(scope);
    const now = Date.now();
    const records = loadStore().filter((r) => now - r.timestamp <= MAX_AGE_MS);
    if (records.length !== loadStore().length) {
      saveStore(records);
    }
    return records.some((r) => r.patchId === patchId && normalizeScopeKeyParts(r) === scopeKey);
  }
  function markRevisionPending(patchId, scope, paths) {
    const scopeKey = resolveReviewScopeKey(scope);
    const records = loadStore().filter((r) => Date.now() - r.timestamp <= MAX_AGE_MS);
    const filtered = records.filter((r) => !(r.patchId === patchId && normalizeScopeKeyParts(r) === scopeKey));
    const parts = scopeKey.split("|");
    const record = {
      patchId,
      profileKey: parts[0] || "",
      repoFullName: parts[1] || "",
      sourceBranch: parts[2] || "",
      targetBranch: parts[3] || "",
      convoKey: parts[4] || buildConvoKey(),
      paths: paths.filter(Boolean),
      timestamp: Date.now()
    };
    filtered.push(record);
    const scopeRecords = filtered.filter((r) => normalizeScopeKeyParts(r) === scopeKey);
    const otherRecords = filtered.filter((r) => normalizeScopeKeyParts(r) !== scopeKey);
    if (scopeRecords.length > MAX_RECORDS_PER_SCOPE) {
      scopeRecords.sort((a, b) => a.timestamp - b.timestamp);
      scopeRecords.splice(0, scopeRecords.length - MAX_RECORDS_PER_SCOPE);
    }
    saveStore([...otherRecords, ...scopeRecords]);
  }
  function restoreRevisionPending(patchId, scope) {
    const scopeKey = resolveReviewScopeKey(scope);
    const records = loadStore().filter((r) => !(r.patchId === patchId && normalizeScopeKeyParts(r) === scopeKey));
    saveStore(records);
  }
  function getPendingForScope(scope) {
    const scopeKey = resolveReviewScopeKey(scope);
    const records = loadStore().filter((r) => Date.now() - r.timestamp <= MAX_AGE_MS);
    return records.filter((r) => normalizeScopeKeyParts(r) === scopeKey);
  }
  function canonicalPathKey(path) {
    return normalizeRepoPath(path).toLowerCase();
  }
  function pathsOverlap(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    const setA = new Set(a.filter(Boolean).map(canonicalPathKey).filter(Boolean));
    for (const p of b) {
      if (!p) continue;
      if (setA.has(canonicalPathKey(p))) return true;
    }
    return false;
  }

  // src/ui/hudQueueRender.ts
  function renderPatchQueue({
    dom,
    state,
    config,
    activeItems,
    fullRepo,
    targetBranchLabel,
    isBusy,
    updateState,
    onApplyPatch,
    onCheckPatch
  }) {
    const activeCount = activeItems.length;
    dom.patchQueueEl.classList?.toggle("has-expanded-diff", Boolean(state.expandedDiffKey));
    dom.patchQueueEl.textContent = "";
    if (state.harvestedPatches.length === 0) {
      dom.patchQueueEl.appendChild(dom.emptyQueueMsg);
      return;
    }
    if (state.expandedDiffKey === "queue-batch" && activeCount > 0) {
      const batchDiffs = state.lastCheckScopeLabel === "batch" ? state.lastCheckDiffs : void 0;
      const batchPayload = buildCanonicalV2Payload(activeItems, { dryRunDiffs: batchDiffs });
      dom.patchQueueEl.appendChild(
        buildInteractiveDiffPanel({
          payload: batchPayload,
          workerDiffs: batchDiffs,
          viewMode: state.batchDiffViewMode || "json",
          repo: fullRepo,
          branch: targetBranchLabel,
          isBusy,
          containerClass: "hud-diff-batch-card",
          headerNote: `Consolidated V2 batch (${activeCount} active item${activeCount === 1 ? "" : "s"})`,
          onChangeViewMode: (mode) => updateState({ batchDiffViewMode: mode }),
          onCheck: () => dom.checkAllBtn.click(),
          checkLabel: "Check All",
          onApply: () => dom.applyAllBtn.click(),
          applyLabel: "\u26A1 Apply All",
          onClose: () => updateState({ expandedDiffKey: null })
        })
      );
    }
    state.harvestedPatches.forEach((patch) => {
      const isExpanded = state.expandedDiffKey === patch.id;
      const workerDiffsForPatch = state.lastCheckFocusedPatchId === patch.id && state.lastCheckDiffs?.length ? state.lastCheckDiffs : void 0;
      const canonicalPayload = buildCanonicalV2Payload(patch, { dryRunDiffs: workerDiffsForPatch });
      const item = createHudElement("div", "hud-patch-item");
      if (patch.reviewStatus === "revision-pending") {
        item.classList.add("hud-patch-item-pending");
      }
      const itemRow = createHudElement("div", "hud-patch-item-row");
      const meta = createHudElement("div", "hud-patch-item-meta");
      const paths = (patch.payload.patches || []).map((p) => p.path);
      const pathLabel = paths.length > 0 ? paths.join(", ") : patch.commitMessage;
      const itemTitle = createHudElement(
        "div",
        "hud-patch-item-title",
        `${patch.mode === "v2_json" ? "\u26A1" : "\u{1F4DD}"} ${pathLabel}`
      );
      itemTitle.title = pathLabel;
      const itemSub = createHudElement("div", "hud-patch-item-sub", patch.commitMessage);
      itemSub.title = patch.commitMessage;
      meta.appendChild(itemTitle);
      meta.appendChild(itemSub);
      const deltaLine = createItemDiffDeltaElement(canonicalPayload, workerDiffsForPatch);
      if (deltaLine) {
        meta.appendChild(deltaLine);
      }
      if (patch.reviewStatus === "revision-pending") {
        const pendingNote = createHudElement(
          "div",
          "hud-patch-item-pending-note",
          "\u23F8\uFE0F Revision pending \u2014 ignored after reload until restored or replaced"
        );
        pendingNote.style.cssText = "color: #fbbf24; font-size: 10px; margin-top: 2px;";
        meta.appendChild(pendingNote);
      }
      const actions = createHudElement("div", "hud-patch-item-actions");
      const diffBtn = createHudElement(
        "button",
        `hud-btn hud-btn-secondary hud-item-mini-btn${isExpanded ? " active" : ""}`,
        "Diff"
      );
      diffBtn.type = "button";
      diffBtn.title = "Inspect changed files difference & export V2 JSON";
      diffBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      diffBtn.onclick = () => {
        updateState({
          expandedDiffKey: isExpanded ? null : patch.id,
          ...!isExpanded && !state.itemDiffViewMode ? { itemDiffViewMode: "diff" } : {}
        });
      };
      actions.appendChild(diffBtn);
      if (patch.reviewStatus === "revision-pending") {
        const restoreBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-item-mini-btn", "Restore");
        restoreBtn.type = "button";
        restoreBtn.disabled = isBusy;
        restoreBtn.onclick = () => {
          try {
            const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
            restoreRevisionPending(patch.id, scopeKey);
          } catch {
          }
          patch.reviewStatus = "active";
          updateState(createClearedCheckDiffState());
        };
        actions.appendChild(restoreBtn);
      } else {
        const checkBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-item-mini-btn", "Check");
        checkBtn.type = "button";
        checkBtn.title = "Check this patch only (dry-run)";
        checkBtn.disabled = isBusy;
        checkBtn.onclick = () => {
          onCheckPatch?.(patch);
        };
        const applyBtn = createHudElement("button", "hud-btn hud-btn-primary hud-item-mini-btn", "Apply");
        applyBtn.type = "button";
        applyBtn.disabled = isBusy;
        applyBtn.onclick = () => {
          onApplyPatch(patch);
        };
        const reviseBtn = createHudElement("button", "hud-btn hud-btn-secondary hud-item-mini-btn", "Revise");
        reviseBtn.type = "button";
        reviseBtn.disabled = isBusy;
        reviseBtn.onclick = () => {
          try {
            const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
            markRevisionPending(patch.id, scopeKey, paths.filter(Boolean));
          } catch {
          }
          patch.reviewStatus = "revision-pending";
          updateState(createClearedCheckDiffState());
        };
        actions.appendChild(checkBtn);
        actions.appendChild(applyBtn);
        actions.appendChild(reviseBtn);
      }
      itemRow.appendChild(meta);
      itemRow.appendChild(actions);
      item.appendChild(itemRow);
      if (isExpanded) {
        item.appendChild(
          buildInteractiveDiffPanel({
            payload: canonicalPayload,
            workerDiffs: workerDiffsForPatch,
            viewMode: state.itemDiffViewMode || "diff",
            repo: fullRepo,
            branch: targetBranchLabel,
            isBusy,
            onChangeViewMode: (mode) => updateState({ itemDiffViewMode: mode }),
            onCheck: patch.reviewStatus === "revision-pending" ? void 0 : () => onCheckPatch?.(patch),
            checkLabel: "Check",
            onApply: patch.reviewStatus === "revision-pending" ? void 0 : () => onApplyPatch(patch),
            applyLabel: "Apply",
            onClose: () => updateState({ expandedDiffKey: null })
          })
        );
      }
      dom.patchQueueEl.appendChild(item);
    });
  }

  // src/ui/hudRender.ts
  function formatCompactErrorText(err) {
    const loc = err.line ? err.column ? `:${err.line}:${err.column}` : `:${err.line}` : "";
    const blockLabel = typeof err.blockIndex === "number" ? ` (Block ${err.blockIndex}${typeof err.blockCount === "number" ? `/${err.blockCount}` : ""})` : "";
    const cleanMessage = (err.message || "").replace(/\s*Target snippet:(?:\r?\n| )[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, "").trim();
    const hintSuffix = err.matchHint ? ` \u2014 ${err.matchHint}` : "";
    return `[${err.stage}] ${err.file}${loc}${blockLabel}: ${cleanMessage}${hintSuffix}`;
  }
  function renderHudState({
    dom,
    state,
    config,
    updateState,
    onApplyPatch,
    onCheckPatch,
    onMarkQueueSuperseded
  }) {
    dom.triggerBadge.className = `hud-trigger-badge ${state.status.toLowerCase()}`;
    dom.triggerBadge.textContent = state.status;
    if (dom.triggerDot) {
      dom.triggerDot.className = `hud-trigger-dot ${state.status.toLowerCase()}`;
    }
    dom.trigger.classList?.toggle("active-state", state.status !== "IDLE");
    syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, dom.repoInput?.value ?? config.repo);
    const fullRepo = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
    const repoTip = fullRepo ? `Repository: ${fullRepo}` : "GitHub Repository (owner/repo)";
    if (dom.repoInput) {
      dom.repoInput.title = repoTip;
    }
    if (dom.inputCombo) {
      dom.inputCombo.title = repoTip;
    }
    const baseTriggerTitle = fullRepo ? `Gemini Edge HUD (${fullRepo}${config.branch ? ` @ ${config.branch}` : ""})` : "Gemini Edge HUD";
    const waitingUpdateVersion = typeof dom.trigger.getAttribute === "function" ? (dom.trigger.getAttribute("data-update-version") || "").trim() : "";
    dom.trigger.title = waitingUpdateVersion ? `${baseTriggerTitle} \u2014 \u2B06 Update v${waitingUpdateVersion} available` : baseTriggerTitle;
    if (state.headOid) {
      dom.oidBadge.textContent = state.headOid;
      dom.oidBadge.style.color = "#6ee7b7";
    } else {
      dom.oidBadge.textContent = "(Not mixed yet)";
      dom.oidBadge.style.color = "#94a3b8";
    }
    if (state.retryCount > 0) {
      dom.retryIndicator.style.display = "inline-block";
      dom.retryIndicator.textContent = `Repair #${state.retryCount}`;
      dom.retryIndicator.title = `Manual repair prompts sent: ${state.retryCount}`;
    } else {
      dom.retryIndicator.style.display = "none";
      dom.retryIndicator.textContent = "";
      dom.retryIndicator.title = "";
    }
    const statusClasses = {
      ERROR: "error",
      PREFLIGHT_FAILED: "error",
      GIT_CONFLICT: "error",
      MERGE_PENDING: "warn",
      COMMITTED: "success",
      MIXING: "info",
      PATCHING: "info"
    };
    dom.statusBox.className = `hud-status-box ${statusClasses[state.status] || "idle"}`;
    dom.statusBox.textContent = "";
    const mainMsg = createHudElement("div", void 0, state.statusMessage);
    dom.statusBox.appendChild(mainMsg);
    const isBusy = state.status === "PATCHING" || state.status === "MIXING";
    if (state.status === "COMMITTED") {
      const nextBatchPrompt = buildNextBatchPrompt(config, state);
      const nextBatchBtn = createHudElement(
        "button",
        "hud-btn hud-btn-secondary hud-next-batch-btn",
        state.nextBatchPromptInserted ? "\u2705 Next Batch Inserted" : "\u25B6 Next Batch"
      );
      nextBatchBtn.title = `Insert "${nextBatchPrompt}" into chat composer`;
      nextBatchBtn.disabled = isBusy;
      nextBatchBtn.onclick = () => {
        if (isBusy) return;
        const prompt = buildNextBatchPrompt(config, state);
        const ok = injectPromptText(prompt, false, {
          replacePrefix: NEXT_BATCH_PROMPT_PREFIX
        });
        if (ok === false) {
          updateState({
            statusMessage: `${state.statusMessage} (\u26A0\uFE0F Could not insert Next Batch prompt \u2014 focus chat input and try again.)`
          });
          return;
        }
        updateState({ nextBatchPromptInserted: true });
      };
      dom.statusBox.appendChild(nextBatchBtn);
    }
    if (state.lastErrors && state.lastErrors.length > 0) {
      const errList = createHudElement("ul");
      errList.style.cssText = "margin: 6px 0 0 16px; padding: 0; font-size: 11px;";
      state.lastErrors.forEach((err) => {
        const li = createHudElement("li", void 0, formatCompactErrorText(err));
        errList.appendChild(li);
      });
      dom.statusBox.appendChild(errList);
      const fallbackAnalysis = state.lastRepairMeta ? void 0 : analyzeWrongRepoOrBranchFailure(state.lastErrors);
      const isWrongRepo = Boolean(state.lastRepairMeta?.likelyWrongRepoOrBranch) || Boolean(fallbackAnalysis?.isLikelyWrongRepo);
      if (isWrongRepo) {
        const missingCount = state.lastRepairMeta?.missingModifyCount || fallbackAnalysis?.missingFileCount || state.lastErrors.length;
        const warnBox = createHudElement(
          "div",
          "hud-wrong-repo-warning",
          formatWrongRepoWarning(config, state.lastRepairMeta, missingCount)
        );
        dom.statusBox.appendChild(warnBox);
      }
      const alreadyInserted = Boolean(state.repairPromptInserted);
      const healLabel = alreadyInserted ? "\u2705 Inserted" : isWrongRepo ? "\u{1F527} Send Repair Prompt Anyway" : "\u{1F527} Send Repair Prompt to Chat";
      const healClass = isWrongRepo ? "hud-btn hud-btn-secondary hud-repair-btn-caution" : "hud-btn hud-btn-secondary";
      const healBtn = createHudElement("button", healClass, healLabel);
      healBtn.title = "Insert ground-truth repair prompt into chat composer (manual review & Send required)";
      healBtn.style.cssText = isWrongRepo ? "margin-top: 8px; width: 100%; font-size: 11px; padding: 5px 8px; border-color: #d97706; color: #fde68a;" : "margin-top: 8px; width: 100%; font-size: 11px; padding: 5px 8px; border-color: #38bdf8; color: #38bdf8;";
      healBtn.disabled = isBusy || alreadyInserted;
      healBtn.onclick = () => {
        if (isBusy || alreadyInserted) return;
        const queueTargetFiles = [];
        for (const p of state.harvestedPatches) {
          for (const op of p.payload?.patches || []) {
            if (op.path && !queueTargetFiles.includes(op.path)) queueTargetFiles.push(op.path);
          }
        }
        const targetFiles = state.lastRepairMeta?.targetFiles && state.lastRepairMeta.targetFiles.length > 0 ? state.lastRepairMeta.targetFiles : queueTargetFiles;
        const result = injectManualRepairPrompt(state.lastErrors, config, state, {
          targetFiles
        });
        if (!result.injected) {
          updateState({
            statusMessage: `\u26A0\uFE0F Could not insert repair prompt (${result.reason}): open/focus the chat input and click "\u{1F527} Send Repair Prompt to Chat" again.`
          });
          return;
        }
        const supersedeIds = state.harvestedPatches.filter((p) => p.reviewStatus !== "revision-pending").map((p) => p.id);
        if (supersedeIds.length > 0) {
          onMarkQueueSuperseded?.(supersedeIds);
        }
        updateState({
          retryCount: result.nextRepairCount,
          repairPromptInserted: true,
          statusMessage: `\u{1F527} Repair prompt #${result.nextRepairCount} inserted into chat \u2014 review & press Send to confirm.`
        });
      };
      dom.statusBox.appendChild(healBtn);
    }
    const activeItems = activeQueue(state.harvestedPatches);
    const activeCount = activeItems.length;
    const patchCount = state.harvestedPatches.length;
    const targetBranchLabel = (dom.targetBranchInput?.value || config.targetBranch || "").trim() || config.branch;
    renderCheckResultsDiffFromState(dom.statusBox, {
      state,
      activeCount,
      fullRepo,
      branch: targetBranchLabel,
      isBusy,
      updateState,
      onApplyPatch,
      onCheckPatch,
      onCheckAll: () => dom.checkAllBtn.click(),
      onApplyAll: () => dom.applyAllBtn.click()
    });
    if (dom.checkAllBtn && dom.applyAllBtn) {
      let hintEl = dom.patchQueueEl.parentElement?.querySelector(".hud-queue-hint");
      if (!hintEl) {
        hintEl = document.createElement("div");
        hintEl.className = "hud-queue-hint";
        hintEl.style.cssText = "color: #94a3b8; font-size: 10px; margin-top: 4px; margin-bottom: 4px;";
        const queueHeader = dom.patchQueueEl.previousElementSibling;
        if (queueHeader && queueHeader.parentElement) {
          queueHeader.parentElement.insertBefore(hintEl, dom.patchQueueEl);
        }
      }
      hintEl.textContent = "Check = this patch only; Check All = complete queue including dependencies.";
    }
    if (state.continuationQueue && state.continuationQueue.length > 0) {
      const limits = getActivePlatformLimits();
      const nextBatch = selectContinuationBatch(state.continuationQueue, limits, config.maxTotalChars);
      const first = nextBatch[0]?.partIndex ?? limits.maxParts + 1;
      const last = nextBatch[nextBatch.length - 1]?.partIndex ?? first;
      const fileCount = nextBatch.reduce((sum, p) => sum + (p.stats?.fileCount ?? 0), 0);
      const totalRemaining = state.continuationQueue.length;
      const batchTokSuffix = limits.defaultTotalChars !== void 0 ? `, ~${Math.max(1, Math.round(estimateMixTokens(nextBatch.reduce((sum, p) => sum + (p.stats?.charCount ?? p.xmlContent.length), 0), "aistudio") / 1e3))}k tok` : "";
      dom.continueMixBtn.style.display = "inline-flex";
      dom.continueMixBtn.disabled = isBusy;
      dom.continueMixBtn.textContent = `\u23ED\uFE0F Parts ${first}\u2013${last}`;
      dom.continueMixBtn.title = `Inject Parts ${first}\u2013${last} (${fileCount} files${batchTokSuffix}, ${totalRemaining} part(s) remaining in queue)`;
    } else {
      dom.continueMixBtn.style.display = "none";
    }
    if (dom.mergeBranchBtn) {
      const baseLabel = normalizeBranchForMergeUi(dom.branchInput?.value || config.branch);
      const targetLabel = normalizeBranchForMergeUi(dom.targetBranchInput?.value || config.targetBranch);
      const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : "auto";
      const canMerge = isMergeButtonEnabled({ branch: baseLabel, targetBranch: targetLabel }, state.status);
      const canAdopt = isAdoptTargetButtonEnabled({ branch: baseLabel, targetBranch: targetLabel }, state.status);
      dom.mergeBranchBtn.disabled = !canMerge;
      dom.mergeBranchBtn.title = buildMergeButtonTooltip({
        baseBranch: baseLabel,
        targetBranch: targetLabel,
        bump: selectedBump,
        isBusy
      });
      if (dom.mergeBumpSelect) {
        dom.mergeBumpSelect.disabled = !canMerge;
      }
      if (dom.targetBranchAdoptBtn) {
        dom.targetBranchAdoptBtn.disabled = !canAdopt;
        dom.targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
          baseBranch: baseLabel,
          targetBranch: targetLabel,
          isBusy
        });
      }
      if (dom.targetBranchClearBtn) {
        dom.targetBranchClearBtn.style.display = targetLabel ? "inline-flex" : "none";
        dom.targetBranchClearBtn.disabled = isBusy;
      }
      if (dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== "none") {
        const currentScope = buildMergeConfirmScopeKey(fullRepo, baseLabel, targetLabel);
        const confirmScope = dom.mergeConfirmBar.getAttribute?.("data-confirm-scope") || "";
        if (isBusy || !canMerge || confirmScope && confirmScope !== currentScope) {
          dismissMergeConfirmBarDom(dom);
        }
      }
    }
    if (dom.exportQueueBtn) {
      dom.exportQueueBtn.disabled = activeCount === 0 || isBusy;
      const batchOpen = state.expandedDiffKey === "queue-batch" && activeCount > 0;
      dom.exportQueueBtn.classList?.toggle("active", batchOpen);
      dom.exportQueueBtn.setAttribute("aria-expanded", batchOpen ? "true" : "false");
    }
    dom.checkAllBtn.disabled = activeCount === 0 || isBusy;
    dom.checkAllBtn.textContent = activeCount > 0 ? `\u{1F50D} Check All (${activeCount})` : "\u{1F50D} Check All";
    dom.checkAllBtn.title = "Check = this patch only (dry-run). Check All = complete queue including dependencies.";
    dom.applyAllBtn.disabled = activeCount === 0 || isBusy;
    dom.applyAllBtn.textContent = activeCount > 0 ? `\u26A1 Apply All (${activeCount})` : "\u26A1 Apply All";
    syncHistoryButtons(dom, config, state);
    dom.clearQueueBtn.disabled = patchCount === 0 || isBusy;
    renderPatchQueue({
      dom,
      state,
      config,
      activeItems,
      fullRepo,
      targetBranchLabel,
      isBusy,
      updateState,
      onApplyPatch,
      onCheckPatch
    });
  }

  // src/ui/hudMixStatus.ts
  var DOM_OVERFLOW_WARN_TOKENS = 95e4;
  function formatCompactChars(chars) {
    const safe = Number.isFinite(chars) ? Math.max(0, chars) : 0;
    if (safe >= 1e6) {
      return `${(safe / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (safe >= 1e3) {
      return `${Math.round(safe / 1e3)}k`;
    }
    return String(Math.floor(safe));
  }
  function formatTopSizeDriversNotice(drivers) {
    if (!drivers) return "";
    const folderList = (drivers.folders || []).slice(0, 3).map((d) => `${d.path} (${formatCompactChars(d.chars)})`).join(", ");
    const fileList = (drivers.files || []).slice(0, 2).map((d) => `${d.path} (${formatCompactChars(d.chars)})`).join(", ");
    const segments = [];
    if (folderList) segments.push(`Top drivers: ${folderList}`);
    if (fileList) segments.push(`Largest: ${fileList}`);
    return segments.length > 0 ? ` | ${segments.join(" | ")}` : "";
  }
  function isAiStudioContextBudgetTruncation(truncation, limits) {
    if (!truncation || limits.defaultTotalChars === void 0) {
      return false;
    }
    return truncation.reason === "context_budget_exceeded" || truncation.reason === "mixed" && truncation.omittedFiles.some((entry) => entry.reason === "context_budget_exceeded");
  }
  function formatAiStudioContextCapNotice(truncation, res, limits, omittedPreview, continuationNoticeHint) {
    const budgetChars = truncation.contextBudgetChars ?? res.stats.contextBudgetChars ?? limits.defaultTotalChars ?? 0;
    const budgetTokK = Math.max(1, Math.round(estimateMixTokens(budgetChars, "aistudio") / 1e3));
    return ` | \u26A0\uFE0F Context-capped for AI Studio (~${budgetTokK}k tok budget): ${truncation.includedFiles}/${truncation.totalFiles} files (${truncation.omittedFiles.length} omitted${omittedPreview})${continuationNoticeHint} \u2014 add to .repomixignore.cf, narrow includePaths, or adjust Max Total Chars`;
  }
  function buildAiStudioContextNotices(input) {
    const { res, limits, config, injectedChars, injectedTokens, history: history2, priorSessionUsage } = input;
    if (limits.defaultTotalChars === void 0) {
      return "";
    }
    const extraNotices = [];
    const truncation = res.truncation;
    const effectiveBudget = res.stats.contextBudgetChars ?? clampPlatformTotalChars(config.maxTotalChars ?? limits.defaultTotalChars, limits.platform) ?? limits.defaultTotalChars;
    const drivers = res.stats.topSizeDrivers ?? truncation?.topSizeDrivers;
    if (drivers && (truncation || injectedChars >= Math.floor(effectiveBudget * 0.75))) {
      const driverText = formatTopSizeDriversNotice(drivers);
      if (driverText) extraNotices.push(driverText);
    }
    if (limits.safeContextWarnChars !== void 0 && effectiveBudget > limits.safeContextWarnChars && injectedChars > limits.safeContextWarnChars) {
      const safeTokK = Math.round(estimateMixTokens(limits.safeContextWarnChars, "aistudio") / 1e3);
      const injectedTokK = Math.max(1, Math.round(injectedTokens / 1e3));
      extraNotices.push(
        ` | \u26A0\uFE0F High AI Studio budget (~${injectedTokK}k tok > ~${safeTokK}k safe target) \u2014 risk of exceeding 1M window`
      );
    }
    const historyReasons = [];
    if ((history2?.existingTurnCount ?? 0) > 0) {
      historyReasons.push(`${history2.existingTurnCount} existing turn(s)`);
    }
    if ((priorSessionUsage?.mixCount ?? 0) > 0) {
      historyReasons.push(`${priorSessionUsage.mixCount} prior mix(es) in this chat`);
    }
    if (history2?.domUsedTokens !== void 0 && history2.domUsedTokens + injectedTokens > DOM_OVERFLOW_WARN_TOKENS) {
      const usedK = Math.round(history2.domUsedTokens / 1e3);
      const addK = Math.max(1, Math.round(injectedTokens / 1e3));
      historyReasons.push(`DOM ~${usedK}k + ~${addK}k new tok`);
    }
    if (historyReasons.length > 0) {
      extraNotices.push(
        ` | \u26A0\uFE0F Active AI Studio chat history (${historyReasons.join("; ")}) \u2014 cumulative context may exceed 1M tokens; consider a fresh chat or narrower Include Paths`
      );
    }
    return extraNotices.join("");
  }
  function buildContinuationAiStudioNotice(batch, limits) {
    if (limits.defaultTotalChars === void 0 || batch.length === 0) {
      return "";
    }
    const batchChars = batch.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0);
    const batchTokK = Math.max(1, Math.round(estimateMixTokens(batchChars, "aistudio") / 1e3));
    return ` | \u26A0\uFE0F Continuation adds ~${batchTokK}k tok to this AI Studio chat \u2014 if Turn 1 already filled most of the 1M window, paste in a fresh chat or narrow Include Paths`;
  }

  // src/ui/hudMergeResult.ts
  var FULL_OID_REGEX = /^[0-9a-f]{40}$/i;
  function formatSafeGithubPrSuffix(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
        return ` | \u{1F517} PR: ${parsed.toString()}`;
      }
    } catch {
    }
    return "";
  }
  function formatMergedStatusMessage(params) {
    const { mergeMethod, targetBranch, baseBranch, shortOid, pullRequestNumber, requestedDeleteBranch, branchDeleted } = params;
    const prLabel = pullRequestNumber ? `PR #${pullRequestNumber}` : "PR";
    const branchOutcome = branchDeleted === false ? requestedDeleteBranch ? `Target Branch "${targetBranch}" could not be deleted (kept on GitHub)` : `Target Branch "${targetBranch}" kept on GitHub` : `Target Branch "${targetBranch}" deleted on GitHub`;
    if (mergeMethod === "direct_squash") {
      return `\u2705 Direct-squashed "${targetBranch}" into ${baseBranch} (@${shortOid}) \u2014 ${branchOutcome} (CI release triggered)`;
    }
    return `\u2705 Squash-merged ${prLabel} into ${baseBranch} (@${shortOid}) \u2014 ${branchOutcome} \u2014 CI release triggered (click \u27F3 once Actions finish)`;
  }
  function applyMergeWorkerResponse({
    res,
    dom,
    config,
    state,
    fullRepo,
    baseBranch,
    targetBranch,
    selectedBump,
    deleteBranch,
    updateState,
    onMergeSucceeded,
    onConversationRepoBound
  }) {
    if (res.status === "MERGED") {
      if (res.mergeCommitOid) {
        setSourceHeadOid(config, state, res.mergeCommitOid);
      }
      clearTargetOidState(state);
      try {
        if (res.branchDeleted !== false) {
          clearHistoryScope(buildHistoryScopeKey(fullRepo, targetBranch, config.owner));
        }
      } catch {
      }
      config.targetBranch = "";
      if (dom.targetBranchInput) {
        dom.targetBranchInput.value = "";
      }
      if (dom.mergeBumpSelect) {
        dom.mergeBumpSelect.value = "auto";
      }
      try {
        saveHudConfig({ targetBranch: "" });
      } catch {
      }
      try {
        recordFromConfig(config);
        recordConversationRepo(fullRepo, config.owner);
        onConversationRepoBound?.();
        refreshRepoHistorySelectNow();
      } catch {
      }
      const shortOid = (res.mergeCommitOid || state.headOid || "").slice(0, 7) || "OK";
      const mergeStatusMessage = formatMergedStatusMessage({
        mergeMethod: res.mergeMethod,
        targetBranch,
        baseBranch,
        shortOid,
        pullRequestNumber: res.pullRequestNumber,
        requestedDeleteBranch: deleteBranch,
        branchDeleted: res.branchDeleted
      });
      updateState({
        status: "COMMITTED",
        headOid: state.headOid,
        targetHeadOid: "",
        targetHeadBranch: "",
        retryCount: 0,
        lastErrors: [],
        lastFileContexts: [],
        lastRepairMeta: void 0,
        ...createClearedCheckDiffState(),
        statusMessage: mergeStatusMessage
      });
      onMergeSucceeded?.({
        repo: fullRepo,
        baseBranch,
        targetBranch,
        mergeCommitOid: res.mergeCommitOid,
        mergeMethod: res.mergeMethod,
        bump: selectedBump,
        branchDeleted: res.branchDeleted
      });
      return;
    }
    if (res.status === "PREFLIGHT_FAILED") {
      const blocked = res.forbiddenFiles && res.forbiddenFiles.length > 0 ? res.forbiddenFiles.join(", ") : res.errorMessage || "forbidden files detected";
      updateState({
        status: "PREFLIGHT_FAILED",
        lastErrors: [],
        statusMessage: `\u{1F6AB} Merge blocked (preflight): forbidden file(s) in "${targetBranch}": ${blocked}`
      });
      return;
    }
    if (res.status === "MERGE_PENDING") {
      const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
      const fallbackPending = `GitHub is still processing the PR for "${targetBranch}" into "${baseBranch}" \u2014 wait a few seconds and click \u{1F500} again.`;
      updateState({
        status: "MERGE_PENDING",
        lastErrors: [],
        statusMessage: `\u23F3 ${res.errorMessage || fallbackPending}${prSuffix}`
      });
      return;
    }
    if (res.status === "GIT_CONFLICT") {
      const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
      updateState({
        status: "GIT_CONFLICT",
        lastErrors: [],
        statusMessage: `\u26A0\uFE0F Merge conflict merging "${targetBranch}" into "${baseBranch}": ${res.errorMessage || "Resolve conflicts on GitHub and retry."}${prSuffix}`
      });
      return;
    }
    if (res.status === "NO_CHANGES_NEEDED") {
      updateState({
        status: "IDLE",
        lastErrors: [],
        statusMessage: `\u2139\uFE0F No changes between "${baseBranch}" and "${targetBranch}" \u2014 nothing to merge.`
      });
      return;
    }
    if (res.status === "VALIDATED") {
      updateState({
        status: "IDLE",
        lastErrors: [],
        statusMessage: `\u2705 Merge dry-run passed (${res.changedFileCount ?? 0} changed file(s) ready to merge into "${baseBranch}").`
      });
      return;
    }
    updateState({
      status: "ERROR",
      lastErrors: [],
      statusMessage: `\u274C Merge error: ${res.errorMessage || "Unknown merge error"}`
    });
  }
  function executeTargetBranchClear({
    dom,
    config,
    state,
    dismissConfirm,
    onStopCiPolling,
    syncMergeBtnFromInputs,
    updateState
  }) {
    dismissConfirm();
    onStopCiPolling?.();
    config.targetBranch = "";
    if (dom.targetBranchInput) {
      dom.targetBranchInput.value = "";
    }
    clearTargetOidState(state);
    try {
      saveHudConfig({ targetBranch: "" });
    } catch {
    }
    syncMergeBtnFromInputs();
    const activeBase = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch) || "main";
    updateState({
      status: "IDLE",
      lastErrors: [],
      ...createClearedCheckDiffState(),
      targetHeadOid: "",
      targetHeadBranch: "",
      statusMessage: `\u{1F9F9} Target Branch cleared \u2014 commits now target "${activeBase}".`
    });
  }
  function executeTargetBranchAdopt({
    dom,
    config,
    state,
    dismissConfirm,
    onStopCiPolling,
    syncMergeBtnFromInputs,
    updateState
  }) {
    const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
    const currentBase = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
    if (!target || target === currentBase) {
      syncMergeBtnFromInputs();
      return;
    }
    dismissConfirm();
    onStopCiPolling?.();
    const trackedTarget = normalizeBranchForMergeUi(state.targetHeadBranch);
    const candidateTargetOid = (state.targetHeadOid || "").trim();
    const matchingTargetOid = trackedTarget === target && FULL_OID_REGEX.test(candidateTargetOid) ? candidateTargetOid : "";
    config.branch = target;
    config.targetBranch = target;
    if (dom.branchInput) {
      dom.branchInput.value = target;
    }
    if (dom.targetBranchInput) {
      dom.targetBranchInput.value = target;
    }
    try {
      saveHudConfig({ branch: target, targetBranch: target });
    } catch {
    }
    if (matchingTargetOid) {
      setSourceHeadOid(config, state, matchingTargetOid);
      clearTargetOidState(state);
    } else {
      clearPatchOidState(state);
    }
    if (dom.trigger) {
      const full = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
      const baseTitle = full ? `Gemini Edge HUD (${full} @ ${target})` : "Gemini Edge HUD";
      const waiting = dom.trigger.getAttribute?.("data-update-version")?.trim() || "";
      dom.trigger.title = waiting ? `${baseTitle} \u2014 \u2B06 Update v${waiting} available` : baseTitle;
    }
    try {
      refreshRepoHistorySelectNow();
    } catch {
    }
    const adoptMsg = matchingTargetOid ? `\u2B05\uFE0F Adopted Target Branch "${target}" as Branch (HEAD @${matchingTargetOid.slice(0, 7)} preserved). Target Branch matches Branch \u2014 Merge disabled until changed.` : `\u2B05\uFE0F Adopted Target Branch "${target}" as Branch (Snapshot OID reset \u2014 click "Load Repo Mix" if needed). Target Branch matches Branch \u2014 Merge disabled until changed.`;
    updateState({
      status: "IDLE",
      headOid: state.headOid,
      targetHeadOid: "",
      targetHeadBranch: "",
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      lastRepairMeta: void 0,
      ...createClearedCheckDiffState(),
      repairPromptInserted: false,
      nextBatchPromptInserted: false,
      continuationQueue: [],
      statusMessage: adoptMsg
    });
    syncMergeBtnFromInputs();
  }

  // src/ui/hudMergeAction.ts
  function bindMergeAction({
    dom,
    config,
    state,
    updateState,
    onMergeSucceeded,
    onConversationRepoBound,
    onStopCiPolling
  }) {
    if (!dom.mergeBranchBtn) {
      return { dismissConfirm: () => {
      } };
    }
    let isMerging = false;
    const syncMergeBtnFromInputs = () => {
      const base = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
      const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
      const isBusy = isMerging || state.status === "MIXING" || state.status === "PATCHING";
      const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : "auto";
      const canMerge = !isMerging && isMergeButtonEnabled({ branch: base, targetBranch: target }, state.status);
      const canAdopt = !isMerging && isAdoptTargetButtonEnabled({ branch: base, targetBranch: target }, state.status);
      dom.mergeBranchBtn.disabled = !canMerge;
      dom.mergeBranchBtn.title = buildMergeButtonTooltip({
        baseBranch: base,
        targetBranch: target,
        bump: selectedBump,
        isBusy
      });
      if (dom.mergeBumpSelect) {
        dom.mergeBumpSelect.disabled = !canMerge;
      }
      if (dom.targetBranchAdoptBtn) {
        dom.targetBranchAdoptBtn.disabled = !canAdopt;
        dom.targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
          baseBranch: base,
          targetBranch: target,
          isBusy
        });
      }
      if (dom.targetBranchClearBtn) {
        dom.targetBranchClearBtn.style.display = target ? "inline-flex" : "none";
        dom.targetBranchClearBtn.disabled = isBusy;
      }
    };
    const executeConfirmedMerge = async ({
      repo: fullRepo,
      baseBranch,
      targetBranch,
      bump: selectedBump,
      deleteBranch
    }) => {
      if (isMerging || state.status === "MIXING" || state.status === "PATCHING") return;
      if (!isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)) {
        syncMergeBtnFromInputs();
        return;
      }
      isMerging = true;
      syncMergeBtnFromInputs();
      try {
        const bumpLabel = selectedBump && selectedBump !== "auto" ? ` [${selectedBump === "none" ? "no-bump" : selectedBump}]` : "";
        updateState({
          status: "PATCHING",
          lastErrors: [],
          statusMessage: `\u23F3 Preflight, checking PR readiness & squash-merging "${targetBranch}" into "${baseBranch}"${bumpLabel}...`
        });
        const res = await requestBranchMerge(config, {
          repo: fullRepo,
          baseBranch,
          targetBranch,
          deleteBranch,
          ...selectedBump !== void 0 ? { bump: selectedBump } : {}
        });
        applyMergeWorkerResponse({
          res,
          dom,
          config,
          state,
          fullRepo,
          baseBranch,
          targetBranch,
          selectedBump,
          deleteBranch,
          updateState,
          onMergeSucceeded,
          onConversationRepoBound
        });
      } catch (err) {
        updateState({
          status: "ERROR",
          lastErrors: [],
          statusMessage: `\u274C Merge error: ${err?.message || String(err)}`
        });
      } finally {
        isMerging = false;
        syncMergeBtnFromInputs();
      }
    };
    const confirmController = createHudMergeConfirmController({
      dom,
      onConfirm: executeConfirmedMerge
    });
    const handleBranchOrTargetMutation = () => {
      confirmController.dismiss();
      syncMergeBtnFromInputs();
    };
    dom.repoInput?.addEventListener?.("input", () => confirmController.dismiss());
    dom.repoInput?.addEventListener?.("change", () => confirmController.dismiss());
    dom.ownerInput?.addEventListener?.("input", () => confirmController.dismiss());
    dom.ownerInput?.addEventListener?.("change", () => confirmController.dismiss());
    dom.branchInput?.addEventListener?.("input", handleBranchOrTargetMutation);
    dom.branchInput?.addEventListener?.("change", handleBranchOrTargetMutation);
    dom.targetBranchInput?.addEventListener?.("input", handleBranchOrTargetMutation);
    dom.targetBranchInput?.addEventListener?.("change", handleBranchOrTargetMutation);
    dom.mergeBumpSelect?.addEventListener?.("change", () => {
      if (dom.mergeBumpSelect) {
        confirmController.updateBump(normalizeMergeBumpSelection(dom.mergeBumpSelect.value));
      }
      syncMergeBtnFromInputs();
    });
    if (dom.targetBranchClearBtn) {
      dom.targetBranchClearBtn.onclick = () => {
        if (isMerging || state.status === "MIXING" || state.status === "PATCHING") return;
        executeTargetBranchClear({
          dom,
          config,
          state,
          dismissConfirm: () => confirmController.dismiss(),
          onStopCiPolling,
          syncMergeBtnFromInputs,
          updateState
        });
      };
    }
    if (dom.targetBranchAdoptBtn) {
      dom.targetBranchAdoptBtn.onclick = () => {
        if (isMerging || state.status === "MIXING" || state.status === "PATCHING") return;
        executeTargetBranchAdopt({
          dom,
          config,
          state,
          dismissConfirm: () => confirmController.dismiss(),
          onStopCiPolling,
          syncMergeBtnFromInputs,
          updateState
        });
      };
    }
    dom.mergeBranchBtn.onclick = async () => {
      if (isMerging || state.status === "MIXING" || state.status === "PATCHING") return;
      const baseBranch = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
      const targetBranch = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
      if (!isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)) {
        confirmController.dismiss();
        syncMergeBtnFromInputs();
        return;
      }
      const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : "auto";
      const fullRepo = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
      if (dom.mergeConfirmBar && dom.mergeConfirmExecBtn) {
        if (confirmController.isOpen()) {
          confirmController.dismiss();
        } else {
          confirmController.open({ repo: fullRepo, baseBranch, targetBranch, bump: selectedBump });
        }
        return;
      }
      await executeConfirmedMerge({
        repo: fullRepo,
        baseBranch,
        targetBranch,
        bump: selectedBump,
        deleteBranch: true
      });
    };
    syncMergeBtnFromInputs();
    return {
      dismissConfirm: () => confirmController.dismiss()
    };
  }

  // src/ui/hudMixAction.ts
  function bindMixAction({
    dom,
    config,
    state,
    updateState,
    onMergeSucceeded,
    onConversationRepoBound,
    onStopCiPolling
  }) {
    dom.mixBtn.onclick = async () => {
      try {
        dom.mixBtn.disabled = true;
        dom.mixBtn.style.opacity = "0.6";
        updateState({
          status: "MIXING",
          statusMessage: `\u23F3 Streaming repo mix for ${config.repo} (${config.branch})...`,
          continuationQueue: []
        });
        const res = await requestRepoMix(config);
        const missingIncludes = res.missingIncludePaths || [];
        const missingIncludeFiles = res.missingIncludeFiles || [];
        const missingIncludesNotice = missingIncludes.length > 0 ? ` | \u26A0\uFE0F Include path(s) not found: ${missingIncludes.join(", ")} \u2014 check the Include Paths field` : "";
        const missingIncludeFilesNotice = missingIncludeFiles.length > 0 ? ` | \u26A0\uFE0F Additional file(s) not included: ${missingIncludeFiles.slice(0, 3).join(", ")}${missingIncludeFiles.length > 3 ? `, ... (+${missingIncludeFiles.length - 3} more)` : ""}` : "";
        const includedFileCount = res.parts && res.parts.length > 0 ? res.parts.reduce((total, part) => total + (part.stats?.fileCount ?? 0), 0) : res.stats?.fileCount ?? 0;
        const hasInjectablePayload = (res.parts?.length ?? 0) > 0 || (res.xmlContent || "").trim().length > 0;
        if (res.status === "OK" && includedFileCount > 0 && hasInjectablePayload) {
          setSourceHeadOid(config, state, res.headOid);
          clearTargetOidState(state);
          try {
            recordFromConfig(config);
            recordConversationRepo(config.repo, config.owner);
            onConversationRepoBound?.();
            refreshRepoHistorySelectNow();
          } catch {
          }
          state.lastMixStats = res.stats;
          let injected = false;
          const changedFilesCapNotice = res.stats.changedFilesCapped === true ? " (\u26A0\uFE0F GitHub compare capped at 300 files; some changed files may be missing \u2014 reduce the commit count or narrow includePaths)" : "";
          const relatedSuffix = (res.stats.relatedFileCount ?? 0) > 0 ? `, +${res.stats.relatedFileCount} related` : "";
          const filesRelatedNotice = res.stats.changedFileCount === void 0 && (res.stats.relatedFileCount ?? 0) > 0 ? ` (+${res.stats.relatedFileCount} related)` : "";
          const diffSuffix = (res.stats.diffFileCount ?? 0) > 0 ? `, diff: ${res.stats.diffFileCount} files` : "";
          const diffTruncatedNotice = res.stats.diffTruncated === true ? " (\u26A0\uFE0F diff truncated)" : "";
          const metaCommits = (res.stats.changedFileCount !== void 0 ? ` (only last ${res.stats.recentCommitsCount ?? config.lastCommitsCount} commits: ${res.stats.changedFileCount} changed files${relatedSuffix}${diffSuffix})${diffTruncatedNotice}` : res.stats.recentCommitsCount ? `${filesRelatedNotice} (incl. ${res.stats.recentCommitsCount} recent commits, ${res.stats.volatileFilesCount ?? 0} volatile files)` : filesRelatedNotice) + changedFilesCapNotice;
          const skipped = res.skippedFiles || [];
          const skippedNotice = skipped.length > 0 ? ` | Skipped ${skipped.length} file(s)${skipped.length <= 3 ? ": " + skipped.slice(0, 3).map((s) => s.path.split("/").pop()).join(", ") + (skipped.length > 3 ? "..." : "") : ""} \u2014 see details (add to .repomixignore.cf or narrow includePaths)` : "";
          const limits = getActivePlatformLimits();
          const truncation = res.truncation;
          const nextContinuation = res.continuationParts ? [...res.continuationParts] : [];
          const nextBatch = selectContinuationBatch(nextContinuation, limits, config.maxTotalChars);
          const firstContPart = nextBatch[0]?.partIndex ?? limits.maxParts + 1;
          const lastContPart = nextBatch[nextBatch.length - 1]?.partIndex ?? firstContPart;
          const continuationNoticeHint = nextBatch.length > 0 ? ` \u2014 click "\u23ED\uFE0F Parts ${firstContPart}\u2013${lastContPart}" in Prompt 2` : "";
          const omittedPreview = truncation && truncation.omittedFiles.length > 0 && truncation.omittedFiles.length <= 3 ? ": " + truncation.omittedFiles.slice(0, 3).map((entry) => entry.path.split("/").pop()).join(", ") : "";
          const truncationNotice = truncation ? isAiStudioContextBudgetTruncation(truncation, limits) ? formatAiStudioContextCapNotice(truncation, res, limits, omittedPreview, continuationNoticeHint) : ` | \u26A0\uFE0F Truncated: ${truncation.includedFiles}/${truncation.totalFiles} files (${truncation.omittedFiles.length} omitted${omittedPreview})${continuationNoticeHint} \u2014 add to .repomixignore.cf or narrow includePaths` : "";
          const slotNotice = res.parts && res.parts.length >= Math.max(1, limits.maxParts - 1) ? ` | \u26A0\uFE0F Using ${res.parts.length}/${limits.maxParts} ${limits.label} attachment slots; existing prompt attachments may trigger the ${limits.maxParts}-file warning` : "";
          const history2 = inspectAiStudioChatHistory();
          const priorSessionUsage = getAiStudioSessionMixUsage();
          const injectedChars = res.stats.charCount ?? (res.parts && res.parts.length > 0 ? res.parts.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0) : res.xmlContent.length);
          const injectedTokens = res.stats.estimatedTokens ?? estimateMixTokens(injectedChars, limits.platform);
          const aiStudioNotices = buildAiStudioContextNotices({
            res,
            limits,
            config,
            injectedChars,
            injectedTokens,
            history: history2,
            priorSessionUsage
          });
          if (res.parts && res.parts.length > 1) {
            const partBreakdown = res.parts.map((p) => `P${p.partIndex}: ${(p.stats.charCount ?? p.xmlContent.length).toLocaleString()} chars`).join(", ");
            injected = await injectRepoMixParts(
              res.parts.map((p) => ({
                fileName: p.fileName,
                xmlContent: p.xmlContent
              }))
            );
            if (injected && limits.defaultTotalChars !== void 0) {
              recordAiStudioMixInjection(injectedChars);
            }
            updateState({
              status: "IDLE",
              headOid: state.headOid,
              continuationQueue: nextContinuation,
              statusMessage: `\u2705 Loaded ${res.parts.length} parts (${res.stats.fileCount} files${metaCommits}, ~${res.stats.estimatedTokens} tokens) [${partBreakdown}]. Head: ${res.headOid.slice(0, 7)}${injected ? " (Injected into chat prompt)" : " (\u26A0\uFE0F Chat prompt input not found \u2014 focus input and retry)"}${skippedNotice}${truncationNotice}${slotNotice}${aiStudioNotices}${missingIncludesNotice}${missingIncludeFilesNotice}`
            });
          } else {
            injected = await injectRepoMixFile(res.xmlContent);
            if (injected && limits.defaultTotalChars !== void 0) {
              recordAiStudioMixInjection(injectedChars);
            }
            const charLen = res.stats.charCount ?? res.xmlContent.length;
            updateState({
              status: "IDLE",
              headOid: state.headOid,
              continuationQueue: nextContinuation,
              statusMessage: `\u2705 Loaded ${res.stats.fileCount} files${metaCommits} (${charLen.toLocaleString()} chars, ~${res.stats.estimatedTokens} tokens). Head: ${res.headOid.slice(0, 7)}${injected ? " (Injected into chat prompt)" : " (\u26A0\uFE0F Chat prompt input not found \u2014 focus input and retry)"}${skippedNotice}${truncationNotice}${slotNotice}${aiStudioNotices}${missingIncludesNotice}${missingIncludeFilesNotice}`
            });
          }
        } else if (res.status === "OK") {
          const skipped = res.skippedFiles || [];
          const skippedNotice = skipped.length > 0 ? ` | Skipped ${skipped.length} file(s) (add to .repomixignore.cf or narrow includePaths)` : "";
          updateState({
            status: "ERROR",
            statusMessage: `\u26A0\uFE0F RepoMix produced 0 files \u2014 nothing was injected.${missingIncludesNotice}${missingIncludeFilesNotice}${skippedNotice} Check Include Paths, .repomixignore and the branch.`
          });
        } else {
          const skipped = res.skippedFiles || [];
          const skippedNotice = skipped.length > 0 ? ` | Skipped ${skipped.length} file(s) (add to .repomixignore.cf or narrow includePaths)` : "";
          updateState({
            status: "ERROR",
            statusMessage: `\u274C Mix error: ${res.errorMessage || "Unknown error"}${skippedNotice}${missingIncludesNotice}${missingIncludeFilesNotice}`
          });
        }
      } catch (err) {
        updateState({
          status: "ERROR",
          statusMessage: `\u274C Mix error: ${err.message || String(err)}`
        });
      } finally {
        dom.mixBtn.disabled = false;
        dom.mixBtn.style.opacity = "1";
      }
    };
    let isContinuing = false;
    dom.continueMixBtn.onclick = async () => {
      if (isContinuing || state.status === "MIXING" || state.status === "PATCHING") return;
      if (!state.continuationQueue || state.continuationQueue.length === 0) return;
      const queueSnapshot = state.continuationQueue;
      const limits = getActivePlatformLimits();
      const batch = selectContinuationBatch(queueSnapshot, limits, config.maxTotalChars);
      if (batch.length === 0) return;
      const first = batch[0].partIndex;
      const last = batch[batch.length - 1].partIndex;
      const promptEl = findPromptInputElement();
      if (!promptEl) {
        updateState({
          status: "ERROR",
          statusMessage: "\u274C Cannot inject continuation parts: chat prompt input element not found in DOM."
        });
        return;
      }
      isContinuing = true;
      dom.continueMixBtn.disabled = true;
      if (dom.continueMixBtn.style) {
        dom.continueMixBtn.style.opacity = "0.6";
      }
      try {
        updateState({
          status: "MIXING",
          statusMessage: `\u23F3 Injecting continuation Parts ${first}\u2013${last} for ${config.repo} (${config.branch})...`
        });
        const promptText = ("value" in promptEl ? promptEl.value : promptEl.textContent) || "";
        if (promptText.trim().length === 0) {
          injectPromptText(`[RepoMix Continuation: Parts ${first}\u2013${last} for ${config.repo} (${config.branch})]`, false);
        }
        const injected = await injectRepoMixParts(batch.map((p) => ({ fileName: p.fileName, xmlContent: p.xmlContent })));
        if (state.continuationQueue !== queueSnapshot) {
          return;
        }
        if (injected) {
          const remainingQueue = queueSnapshot.slice(batch.length);
          state.continuationQueue = remainingQueue;
          if (limits.defaultTotalChars !== void 0) {
            const batchChars = batch.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0);
            recordAiStudioMixInjection(batchChars);
          }
          const remainingNotice = remainingQueue.length > 0 ? ` (${remainingQueue.length} continuation part(s) remaining)` : "";
          const continuationWarn = buildContinuationAiStudioNotice(batch, limits);
          updateState({
            status: "IDLE",
            continuationQueue: remainingQueue,
            statusMessage: `\u2705 Injected continuation Parts ${first}\u2013${last} into chat prompt${remainingNotice}.${continuationWarn}`
          });
        } else {
          updateState({
            status: "IDLE",
            statusMessage: `\u274C Failed to inject continuation Parts ${first}\u2013${last} into chat prompt. Focus prompt input and try again.`
          });
        }
      } catch (err) {
        if (state.continuationQueue !== queueSnapshot) {
          return;
        }
        updateState({
          status: "ERROR",
          statusMessage: `\u274C Continuation error: ${err?.message || String(err)}`
        });
      } finally {
        isContinuing = false;
        const currentStatus = state.status;
        const isBusy = currentStatus === "MIXING" || currentStatus === "PATCHING";
        dom.continueMixBtn.disabled = isBusy;
        if (dom.continueMixBtn.style) {
          dom.continueMixBtn.style.opacity = isBusy ? "0.6" : "1";
        }
      }
    };
    dom.batchFormulaBtn.onclick = () => {
      const injected = injectPromptText(buildBatchFormulaPrompt(config, state), false);
      if (injected) {
        try {
          recordConversationRepo(config.repo, config.owner);
          onConversationRepoBound?.();
        } catch {
        }
      }
      updateState({
        statusMessage: injected ? "\u{1F4CB} Injected optimal V2 Batch Formula into chat prompt." : "\u274C Could not find the chat prompt input to inject the Batch Formula."
      });
    };
    const mergeHandle = bindMergeAction({
      dom,
      config,
      state,
      updateState,
      onMergeSucceeded,
      onConversationRepoBound,
      onStopCiPolling
    });
    return {
      dismissMergeConfirm: () => mergeHandle.dismissConfirm()
    };
  }

  // src/services/patchPaths.ts
  function resolvePatchPaths(payload, prompt) {
    const patches = (payload.patches || []).map((patch) => ({
      ...patch,
      path: normalizeRepoPath(patch.path)
    }));
    const missing = patches.filter((patch) => findRepoPathIssue(patch.path) !== null);
    for (let index = 0; index < missing.length; index++) {
      const answer = prompt(index + 1, missing.length);
      if (answer === null || answer === void 0) {
        return {
          payload,
          cancelled: true,
          reason: 'Patch cancelled \u2014 no file path provided. Add a "// filepath: src/your-file.ts" hint to the code block and harvest it again.'
        };
      }
      const candidate = normalizeRepoPath(answer);
      const issue = findRepoPathIssue(candidate);
      if (issue) {
        return { payload, cancelled: true, reason: issue };
      }
      missing[index].path = candidate;
    }
    return { payload: { ...payload, patches }, cancelled: false };
  }

  // src/ui/hudPatchStatus.ts
  function handleConflictOrError(res, config, state, updateState) {
    const scopeHint = res.status === "GIT_CONFLICT" ? ` [validated ${config.repo}@${config.branch}]` : "";
    const resetScope = resolveConflictOidReset(res, config);
    const prevShort = state.headOid ? state.headOid.slice(0, 7) : "";
    const liveShort = res.newHeadOid ? res.newHeadOid.slice(0, 7) : "";
    if (resetScope === "source") clearPatchOidState(state);
    else if (resetScope === "target") clearTargetOidState(state);
    const sourceMoveHint = prevShort && liveShort ? ` (${prevShort} \u2192 ${liveShort})` : "";
    const targetHeadHint = resetScope === "target" && liveShort ? ` (latest HEAD ${liveShort})` : "";
    const recoveryHint = resetScope === "source" ? ` Stale snapshot OID${sourceMoveHint} discarded \u2014 click Apply/Check again to use the current HEAD automatically (reload "Load Repo Mix" only if the same files changed).` : resetScope === "target" ? ` Target OID${targetHeadHint} discarded \u2014 retry to commit on the current "${res.targetBranch || config.targetBranch}" HEAD.` : "";
    const mismatchHint = res.status === "LOCAL_HEAD_MISMATCH" && (res.localHeadOid || res.expectedHeadOid) ? ` [local=${(res.localHeadOid || "?").slice(0, 7)}, expected=${(res.expectedHeadOid || "?").slice(0, 7)}]` : "";
    const codeBadge = res.errorCode && res.errorCode !== res.status ? ` [${res.errorCode}]` : "";
    const fallbackMsg = res.status === "LOCAL_HEAD_MISMATCH" ? "Local HEAD does not match expected snapshot HEAD" : "Preflight / Concurrency check failed";
    updateState({
      status: res.status === "GIT_CONFLICT" ? "GIT_CONFLICT" : "ERROR",
      statusMessage: `\u274C ${res.status}${codeBadge}: ${res.errorMessage || fallbackMsg}${mismatchHint}${scopeHint}${recoveryHint}`,
      lastErrors: res.errors || [],
      lastCheckDiffs: [],
      lastCheckedPayload: null,
      lastCheckScopeLabel: void 0,
      lastCheckFocusedPatchId: void 0,
      checkDiffExpanded: false,
      repairPromptInserted: false,
      nextBatchPromptInserted: false
    });
    return false;
  }
  function buildRepairMeta(res, config, state, targetFiles, commitMessage, errors, operations) {
    const evaluatedBranch = res?.evaluatedBranch?.trim() || res?.targetBranch?.trim() || config.targetBranch?.trim() || config.branch;
    const fallbackOid = state.targetHeadOid && state.targetHeadBranch === evaluatedBranch ? state.targetHeadOid : evaluatedBranch === config.branch ? state.headOid : void 0;
    const evaluatedHeadOid = res?.evaluatedHeadOid?.trim() || fallbackOid || void 0;
    const cleanFiles = targetFiles?.filter(Boolean);
    const analysis = analyzeWrongRepoOrBranchFailure(errors ?? res?.errors ?? [], operations);
    return {
      commitMessage: commitMessage?.trim() || void 0,
      targetFiles: cleanFiles && cleanFiles.length > 0 ? cleanFiles : void 0,
      evaluatedBranch,
      evaluatedHeadOid,
      ...analysis.isLikelyWrongRepo ? {
        likelyWrongRepoOrBranch: true,
        missingModifyCount: analysis.missingFileCount
      } : {}
    };
  }
  function formatPreflightScopeHint(res, config, state) {
    const meta = buildRepairMeta(res, config, state);
    const fullRepo = formatFullRepoName(config.repo, config.owner) || config.repo;
    const branch = meta?.evaluatedBranch || config.targetBranch?.trim() || config.branch;
    if (!fullRepo || !branch) return "";
    const oidSuffix = meta?.evaluatedHeadOid ? ` @ ${meta.evaluatedHeadOid.slice(0, 7)}` : "";
    return ` [${fullRepo}@${branch}${oidSuffix}]`;
  }
  function handlePreflightFailure(res, config, state, updateState, prefixLabel, targetFiles, commitMessage, operations, diffContext) {
    const partialDiffs = Array.isArray(res.diffSummary) ? res.diffSummary : [];
    const hasPartialDiffs = partialDiffs.length > 0;
    const scopeHint = formatPreflightScopeHint(res, config, state);
    const meta = buildRepairMeta(res, config, state, targetFiles, commitMessage, res.errors, operations);
    const defaultMsg = diffContext?.customStatusMessage ? diffContext.customStatusMessage(scopeHint) : `\u26A0\uFE0F ${prefixLabel}${scopeHint} Review errors below and click "\u{1F527} Send Repair Prompt to Chat" to insert the repair prompt (you confirm before sending).`;
    updateState({
      status: "PREFLIGHT_FAILED",
      statusMessage: meta?.likelyWrongRepoOrBranch ? formatWrongRepoWarning(config, meta, meta.missingModifyCount || 0) : defaultMsg,
      retryCount: state.retryCount,
      lastErrors: res.errors || [],
      lastFileContexts: res.fileContexts || [],
      lastRepairMeta: meta,
      lastCheckDiffs: partialDiffs,
      lastCheckedPayload: hasPartialDiffs ? diffContext?.checkedPayload ?? null : null,
      lastCheckScopeLabel: hasPartialDiffs ? diffContext?.scopeLabel : void 0,
      lastCheckFocusedPatchId: hasPartialDiffs ? diffContext?.focusedPatchId : void 0,
      checkDiffExpanded: false,
      repairPromptInserted: false,
      nextBatchPromptInserted: false
    });
    return false;
  }
  function formatLiveHeadMoveHint(res, config, forFailure = false) {
    if (!res?.headMoved) return "";
    const evalBranch = res.evaluatedBranch || res.targetBranch || config.branch;
    const branch = res.headMovedBranch || evalBranch;
    const isSourceOnlyMove = Boolean(res.headMovedBranch && res.headMovedBranch !== evalBranch);
    const liveOid = isSourceOnlyMove ? res.resolvedSourceHeadOid : res.evaluatedHeadOid || res.newHeadOid || res.resolvedSourceHeadOid;
    const liveShort = (liveOid || "").slice(0, 7);
    const prevShort = (res.previousHeadOid || "").slice(0, 7);
    const move = prevShort && liveShort ? `${prevShort} \u2192 ${liveShort}` : liveShort || "live HEAD";
    return forFailure ? ` (${branch} moved: ${move} \u2014 reload Repo Mix if Search/Replace missed)` : ` \u2014 checked against live ${branch} HEAD (${move}), snapshot synced.`;
  }
  function formatDryRunPassedMessage(res, config, opts) {
    const moveHint = formatLiveHeadMoveHint(res, config, false);
    if (res.status === "NO_CHANGES_NEEDED") {
      const base2 = opts.focused ? `\u2139\uFE0F No changes needed for this patch (already up-to-date, dry-run)` : `\u2139\uFE0F All ${opts.totalSnippets} snippet(s) across ${opts.fileCount} file(s) are already up-to-date (no changes needed, dry-run)`;
      return `${base2}${moveHint || "."}`;
    }
    const base = opts.focused ? `\u2705 This patch passed preflight & syntax validation (dry-run)` : `\u2705 All ${opts.totalSnippets} snippet(s) across ${opts.fileCount} file(s) passed preflight & syntax validation`;
    return moveHint ? `${base}${moveHint} Click "${opts.focused ? "Apply" : "\u26A1 Apply All"}" to commit.` : opts.focused ? `${base}.` : `${base}! Click "\u26A1 Apply All" to commit.`;
  }

  // src/ui/hudHolisticPatch.ts
  async function ensureSourceHeadOid(config, state, updateState, commitLabel) {
    if (isPatchSnapshotReady(state)) return;
    updateState({
      status: "PATCHING",
      statusMessage: `\u{1F504} No snapshot OID \u2014 resolving current HEAD of ${config.repo}@${config.branch}...`
    });
    try {
      const resolvedOid = await requestBranchHead(config, config.repo, config.branch);
      setSourceHeadOid(config, state, resolvedOid);
      updateState({
        status: "PATCHING",
        statusMessage: `\u{1F504} Using current ${config.branch} HEAD ${resolvedOid.slice(0, 7)} as concurrency token (no repo mix snapshot).`
      });
    } catch (resolveErr) {
      if (!commitLabel) throw resolveErr;
      throw new Error(
        `${patchSnapshotRequiredMessage(config, commitLabel)} (HEAD lookup failed: ${resolveErr.message || String(resolveErr)})`
      );
    }
  }
  function recordSuccessfulPatchConfig(config, onConversationRepoBound) {
    try {
      recordFromConfig(config);
      recordConversationRepo(config.repo, config.owner);
      onConversationRepoBound?.();
      refreshRepoHistorySelectNow();
    } catch {
    }
  }
  async function runHolisticQueuePatch(deps) {
    deps.openPanel();
    const focusedPatch = deps.focusedPatch ?? (deps.isFocused && deps.focusedPatchId ? deps.state.harvestedPatches.find((entry) => entry.id === deps.focusedPatchId) ?? null : null);
    const queue = focusedPatch ? [focusedPatch] : deps.state.harvestedPatches;
    if (queue.length === 0) return false;
    const partition = partitionQueueForHolisticCheck(
      queue,
      deps.isFocused ? { includeRevisionPending: true } : void 0
    );
    const totalSnippets = partition.totalSnippets;
    const targetFiles = partition.targetFiles;
    deps.updateState({
      status: "PATCHING",
      statusMessage: deps.dryRun ? `\u23F3 Checking ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) (Dry-Run)...` : `\u23F3 Validating and applying ${totalSnippets} snippet(s) across ${targetFiles.length} file(s)...`
    });
    try {
      if (partition.totalSnippets === 0) {
        deps.updateState({
          status: "IDLE",
          statusMessage: "\u2139\uFE0F No active snippets to check (all queued items are revision-pending).",
          lastErrors: [],
          retryCount: deps.state.retryCount
        });
        return false;
      }
      let workerRes;
      let preApplyBatchOid = "";
      if (partition.validBatch) {
        await ensureSourceHeadOid(deps.config, deps.state, deps.updateState);
        preApplyBatchOid = capturePreApplyBranchOid(deps.config, deps.state);
        const effectiveDryRun = deps.dryRun || partition.localErrors.length > 0;
        const patchReq = buildWorkerPatchRequest(deps.config, deps.state, partition.validBatch.payload, effectiveDryRun);
        workerRes = await requestWorkerPatch(deps.config, patchReq);
        if (deps.dryRun && workerRes.status === "GIT_CONFLICT" && resolveConflictOidReset(workerRes, deps.config) === "source") {
          const previousOid = deps.state.headOid;
          const liveOid = workerRes.newHeadOid && /^[0-9a-f]{40}$/i.test(workerRes.newHeadOid) ? workerRes.newHeadOid : await requestBranchHead(deps.config, deps.config.repo, deps.config.branch);
          const retryReq = buildWorkerPatchRequest(deps.config, { ...deps.state, headOid: liveOid }, partition.validBatch.payload, effectiveDryRun);
          workerRes = await requestWorkerPatch(deps.config, retryReq);
          if (workerRes.status !== "GIT_CONFLICT" && workerRes.status !== "ERROR" && workerRes.status !== "LOCAL_HEAD_MISMATCH") {
            workerRes = { ...workerRes, headMoved: true, previousHeadOid: previousOid, resolvedSourceHeadOid: workerRes.resolvedSourceHeadOid || liveOid };
          }
        }
        if (workerRes.status === "GIT_CONFLICT" || workerRes.status === "ERROR" || workerRes.status === "LOCAL_HEAD_MISMATCH") {
          return handleConflictOrError(workerRes, deps.config, deps.state, deps.updateState);
        }
      }
      const allErrors = [...partition.localErrors, ...workerRes?.errors || []];
      if (allErrors.length > 0) {
        const batchCommitMessage = partition.validBatch?.commitMessage || queue[0]?.commitMessage;
        const batchOps = partition.validBatch?.payload.patches;
        const moveHint = formatLiveHeadMoveHint(workerRes, deps.config, true);
        const checkedPayload = partition.validBatch ? buildCanonicalV2Payload(partition.validBatch) : buildCanonicalV2Payload(queue);
        if (deps.dryRun && focusedPatch) {
          focusedPatch.reviewStatus = "revision-pending";
          try {
            const paths = Array.from(new Set(targetFiles.filter(Boolean)));
            markRevisionPending(focusedPatch.id, buildHudReviewScope(deps.config), paths);
          } catch {
          }
        }
        return handlePreflightFailure(
          {
            ...workerRes,
            status: "PREFLIGHT_FAILED",
            errors: allErrors
          },
          deps.config,
          deps.state,
          deps.updateState,
          `Holistic validation failed (${allErrors.length} error(s) across ${totalSnippets} snippet(s))${moveHint}.`,
          targetFiles,
          batchCommitMessage,
          batchOps,
          {
            checkedPayload,
            scopeLabel: focusedPatch ? "focused" : "batch",
            focusedPatchId: focusedPatch?.id,
            ...deps.dryRun ? {
              customStatusMessage: (scopeHint) => focusedPatch ? `\u26A0\uFE0F Check failed for this patch (${allErrors.length} error(s))${moveHint}.${scopeHint} No commit was made; review errors below or click "\u{1F527} Send Repair Prompt to Chat".` : `\u26A0\uFE0F Holistic check failed (${allErrors.length} error(s) across ${totalSnippets} snippet(s))${moveHint}.${scopeHint} Review errors below and click "\u{1F527} Send Repair Prompt to Chat" to insert the repair prompt (you confirm before sending).`
            } : {}
          }
        );
      }
      if (deps.dryRun) {
        if (workerRes?.status === "VALIDATED" || workerRes?.status === "NO_CHANGES_NEEDED") {
          applyPatchResponseOids(deps.config, deps.state, workerRes);
          const isNoChanges = workerRes.status === "NO_CHANGES_NEEDED";
          const checkedPayload = isNoChanges ? null : partition.validBatch ? buildCanonicalV2Payload(partition.validBatch) : buildCanonicalV2Payload(queue);
          deps.updateState({
            status: "IDLE",
            statusMessage: formatDryRunPassedMessage(workerRes, deps.config, {
              focused: Boolean(focusedPatch),
              totalSnippets,
              fileCount: targetFiles.length
            }),
            lastErrors: [],
            lastFileContexts: [],
            lastRepairMeta: void 0,
            ...isNoChanges ? createClearedCheckDiffState() : {
              lastCheckDiffs: workerRes.diffSummary || [],
              lastCheckedPayload: checkedPayload,
              lastCheckScopeLabel: focusedPatch ? "focused" : "batch",
              lastCheckFocusedPatchId: focusedPatch?.id,
              checkDiffExpanded: true
            },
            retryCount: 0,
            repairPromptInserted: false,
            nextBatchPromptInserted: false
          });
          return true;
        }
        deps.updateState({
          status: "ERROR",
          statusMessage: workerRes ? `\u274C Dry-run could not be validated: Unexpected worker response status: "${workerRes.status}"` : `\u274C Dry-run could not be validated: ${patchSnapshotRequiredMessage(deps.config, "batch queue")}`
        });
        return false;
      }
      if (workerRes?.status === "COMMITTED" || workerRes?.status === "NO_CHANGES_NEEDED") {
        recordSuccessfulPatchConfig(deps.config, deps.onConversationRepoBound);
        if (workerRes.status === "COMMITTED") {
          recordCommittedApplyInHistory(
            deps.config,
            workerRes,
            preApplyBatchOid,
            partition.validBatch?.commitMessage || queue[0]?.commitMessage || `Apply ${totalSnippets} snippet(s)`,
            targetFiles.length
          );
        }
        if (focusedPatch) {
          deps.state.harvestedPatches = removeHarvestedPatch(deps.state.harvestedPatches, focusedPatch.id);
          try {
            restoreRevisionPending(focusedPatch.id, buildHudReviewScope(deps.config));
          } catch {
          }
        } else {
          deps.state.harvestedPatches = deps.state.harvestedPatches.filter((p) => p.reviewStatus === "revision-pending");
        }
        applyPatchResponseOids(deps.config, deps.state, workerRes);
        const branchLabel = workerRes.targetBranch || deps.config.targetBranch?.trim() || deps.config.branch;
        const prMsg = workerRes.pullRequestUrl ? ` | \u{1F517} PR: ${workerRes.pullRequestUrl}` : "";
        const commitMsg = workerRes.status === "NO_CHANGES_NEEDED" ? "\u2139\uFE0F All snippets already up-to-date (no changes needed)." : `\u2705 Committed ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) to ${branchLabel}: ${workerRes.newHeadOid ? workerRes.newHeadOid.slice(0, 7) : "OK"}${prMsg}`;
        deps.updateState({
          status: workerRes.status === "NO_CHANGES_NEEDED" ? "IDLE" : "COMMITTED",
          statusMessage: commitMsg,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: void 0,
          lastCheckDiffs: [],
          lastCheckedPayload: null,
          lastCheckScopeLabel: void 0,
          lastCheckFocusedPatchId: void 0,
          expandedDiffKey: null,
          checkDiffExpanded: false,
          retryCount: 0,
          repairPromptInserted: false,
          nextBatchPromptInserted: false
        });
        if (workerRes.status === "COMMITTED") {
          deps.onPatchCommitted?.({
            branch: branchLabel,
            newHeadOid: workerRes.newHeadOid
          });
        }
        return true;
      }
      deps.updateState({
        status: "ERROR",
        statusMessage: workerRes ? `\u274C Holistic validation could not complete: Unexpected worker response status: "${workerRes.status}"` : `\u274C Holistic validation could not complete: ${patchSnapshotRequiredMessage(deps.config, "batch queue")}`
      });
      return false;
    } catch (err) {
      deps.updateState({
        status: "ERROR",
        statusMessage: `\u274C Holistic queue error: ${err.message || String(err)}`
      });
      return false;
    }
  }

  // src/ui/hudApplyPatch.ts
  async function applyHudPatch(patch, {
    config,
    state,
    openPanel,
    updateState,
    onApplyPatchCustom,
    onConversationRepoBound,
    onPatchCommitted
  }) {
    if (onApplyPatchCustom) return onApplyPatchCustom(patch);
    openPanel();
    const resolvedPaths = resolvePatchPaths(patch.payload, (index, total) => {
      if (typeof window === "undefined" || typeof window.prompt !== "function") return null;
      return window.prompt(`File path for patch ${index}/${total} (repo-relative, e.g. src/App.tsx):`, "");
    });
    if (resolvedPaths.cancelled) {
      updateState({
        status: "ERROR",
        statusMessage: `\u274C ${resolvedPaths.reason}`
      });
      return false;
    }
    const effectivePayload = resolvedPaths.payload;
    state.harvestedPatches = state.harvestedPatches.map(
      (entry) => entry.id === patch.id ? { ...entry, payload: effectivePayload } : entry
    );
    updateState({
      status: "PATCHING",
      statusMessage: `\u23F3 Applying patch: "${patch.commitMessage}"...`
    });
    try {
      await ensureSourceHeadOid(config, state, updateState, patch.commitMessage);
      if (state.headOid) {
        const preApplyOid = capturePreApplyBranchOid(config, state);
        const patchReq = buildWorkerPatchRequest(config, state, effectivePayload);
        const res = await requestWorkerPatch(config, patchReq);
        if (res.status === "COMMITTED") {
          recordSuccessfulPatchConfig(config, onConversationRepoBound);
          recordCommittedApplyInHistory(
            config,
            res,
            preApplyOid,
            effectivePayload.commitMessage || patch.commitMessage,
            effectivePayload.patches.length
          );
          state.harvestedPatches = removeHarvestedPatch(state.harvestedPatches, patch.id);
          applyPatchResponseOids(config, state, res);
          const branchLabel = res.targetBranch || config.branch;
          const prMsg = res.pullRequestUrl ? ` | \u{1F517} PR: ${res.pullRequestUrl}` : "";
          updateState({
            status: "COMMITTED",
            statusMessage: `\u2705 Committed to ${branchLabel}: ${res.newHeadOid ? res.newHeadOid.slice(0, 7) : "OK"} (${patch.commitMessage})${prMsg}`,
            retryCount: 0,
            lastErrors: [],
            lastFileContexts: [],
            lastRepairMeta: void 0,
            lastCheckDiffs: [],
            lastCheckedPayload: null,
            lastCheckScopeLabel: void 0,
            lastCheckFocusedPatchId: void 0,
            expandedDiffKey: null,
            checkDiffExpanded: false,
            repairPromptInserted: false,
            nextBatchPromptInserted: false
          });
          onPatchCommitted?.({ branch: branchLabel, newHeadOid: res.newHeadOid });
          return true;
        }
        if (res.status === "PREFLIGHT_FAILED") {
          const patchTargetFiles = Array.from(new Set(effectivePayload.patches.map((p) => p.path).filter(Boolean)));
          return handlePreflightFailure(
            res,
            config,
            state,
            updateState,
            "Preflight failed.",
            patchTargetFiles,
            effectivePayload.commitMessage || patch.commitMessage,
            effectivePayload.patches,
            {
              checkedPayload: buildCanonicalV2Payload({ ...patch, payload: effectivePayload }),
              scopeLabel: "focused",
              focusedPatchId: patch.id
            }
          );
        }
        if (res.status === "GIT_CONFLICT" || res.status === "ERROR" || res.status === "LOCAL_HEAD_MISMATCH") {
          return handleConflictOrError(res, config, state, updateState);
        }
        if (res.status === "VALIDATED") {
          applyPatchResponseOids(config, state, res);
          updateState({
            status: "IDLE",
            statusMessage: `\u2705 Patch passed preflight & syntax validation (dry-run): ${patch.commitMessage}${formatLiveHeadMoveHint(res, config)}`,
            lastErrors: [],
            lastFileContexts: [],
            lastRepairMeta: void 0,
            lastCheckDiffs: res.diffSummary || [],
            lastCheckedPayload: buildCanonicalV2Payload({ ...patch, payload: effectivePayload }),
            lastCheckScopeLabel: "focused",
            lastCheckFocusedPatchId: patch.id,
            checkDiffExpanded: true,
            retryCount: 0,
            repairPromptInserted: false,
            nextBatchPromptInserted: false
          });
          return true;
        }
        if (res.status === "NO_CHANGES_NEEDED") {
          recordSuccessfulPatchConfig(config, onConversationRepoBound);
          state.harvestedPatches = removeHarvestedPatch(state.harvestedPatches, patch.id);
          applyPatchResponseOids(config, state, res);
          updateState({
            status: "IDLE",
            statusMessage: `\u2139\uFE0F No changes needed (idempotent patch).`,
            lastErrors: [],
            lastFileContexts: [],
            lastRepairMeta: void 0,
            ...createClearedCheckDiffState(),
            expandedDiffKey: null,
            repairPromptInserted: false,
            nextBatchPromptInserted: false
          });
          return true;
        }
        throw new Error(`Unexpected worker response status: "${res.status}"`);
      }
      throw new Error(patchSnapshotRequiredMessage(config, patch.commitMessage));
    } catch (err) {
      updateState({
        status: "ERROR",
        statusMessage: `\u274C Patch error: ${err.message || String(err)}`
      });
      return false;
    }
  }

  // src/ui/hudQueueActions.ts
  function bindHudQueueActions(deps) {
    const {
      dom,
      config,
      state,
      openPanel,
      updateState,
      renderState,
      onApplyPatchCustom,
      onConversationRepoBound,
      onPatchCommitted
    } = deps;
    let supersededPatchIds = /* @__PURE__ */ new Set();
    const handleApplyPatch = (patch) => applyHudPatch(patch, {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      onApplyPatchCustom,
      onConversationRepoBound,
      onPatchCommitted
    });
    const handleCheckPatch = async (patch) => {
      openPanel();
      return runHolisticQueuePatch({
        config,
        state,
        openPanel,
        updateState: (partial) => updateState(partial),
        dryRun: true,
        isFocused: true,
        focusedPatchId: patch.id,
        focusedPatch: patch
      });
    };
    dom.clearQueueBtn.onclick = () => {
      state.harvestedPatches = [];
      state.expandedDiffKey = null;
      state.lastCheckDiffs = [];
      state.lastCheckedPayload = null;
      state.lastCheckScopeLabel = void 0;
      state.lastCheckFocusedPatchId = void 0;
      state.checkDiffExpanded = false;
      supersededPatchIds.clear();
      renderState();
    };
    if (dom.exportQueueBtn) {
      dom.exportQueueBtn.onclick = () => {
        if (activeQueue(state.harvestedPatches).length === 0) return;
        const nextKey = state.expandedDiffKey === "queue-batch" ? null : "queue-batch";
        updateState({
          expandedDiffKey: nextKey,
          ...nextKey && !state.batchDiffViewMode ? { batchDiffViewMode: "json" } : {}
        });
      };
    }
    dom.checkAllBtn.onclick = async () => {
      if (state.harvestedPatches.length === 0 || state.status === "PATCHING" || state.status === "MIXING") return;
      await runHolisticQueuePatch({
        config,
        state,
        openPanel,
        updateState: (partial) => updateState(partial),
        dryRun: true,
        isFocused: false
      });
    };
    dom.applyAllBtn.onclick = async () => {
      if (state.harvestedPatches.length === 0 || state.status === "PATCHING" || state.status === "MIXING") return;
      if (onApplyPatchCustom) {
        const { applied, total } = await runPatchQueue(
          state.harvestedPatches,
          handleApplyPatch,
          (patch, index, totalCount) => {
            updateState({
              status: "PATCHING",
              statusMessage: `\u23F3 [${index + 1}/${totalCount}] Applying patch: "${patch.commitMessage}"...`
            });
          }
        );
        if (applied === total) {
          updateState({
            status: "COMMITTED",
            statusMessage: `\u{1F389} All ${applied} patches successfully applied and committed!`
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
        onConversationRepoBound,
        onPatchCommitted
      });
    };
    dom.undoApplyBtn.onclick = async () => {
      await executeHudHistoryStep("undo", {
        config,
        state,
        openPanel,
        updateState: (partial) => updateState(partial)
      });
    };
    dom.redoApplyBtn.onclick = async () => {
      await executeHudHistoryStep("redo", {
        config,
        state,
        openPanel,
        updateState: (partial) => updateState(partial)
      });
    };
    const addHarvestedPatch = (patch) => {
      const duplicateId = findDuplicatePatchId(state.harvestedPatches, patch);
      if (duplicateId !== null) {
        supersededPatchIds.delete(duplicateId);
        return;
      }
      const scope = buildHudReviewScope(config);
      if (isRevisionPending(patch.id, scope)) {
        const parkedPatch = {
          ...patch,
          reviewStatus: "revision-pending"
        };
        const nextParked = enqueueHarvestedPatch(state.harvestedPatches, parkedPatch);
        if (nextParked === state.harvestedPatches) return;
        state.harvestedPatches = nextParked;
        Object.assign(state, createClearedCheckDiffState());
        renderState();
        return;
      }
      if (supersededPatchIds.size > 0) {
        state.harvestedPatches = state.harvestedPatches.filter((p) => !supersededPatchIds.has(p.id));
        supersededPatchIds.clear();
      }
      try {
        const pendingList = getPendingForScope(buildReviewScopeKey(scope));
        const thisPaths = (patch.payload?.patches || []).map((op) => op.path).filter((path) => Boolean(path));
        for (const pending of pendingList) {
          if (!pathsOverlap(thisPaths, pending.paths)) continue;
          if (pending.patchId === patch.id) continue;
          if (pending.patchId) {
            state.harvestedPatches = state.harvestedPatches.filter((p) => p.id !== pending.patchId);
          }
          restoreRevisionPending(pending.patchId, scope);
        }
      } catch {
      }
      const next = enqueueHarvestedPatch(state.harvestedPatches, patch);
      if (next === state.harvestedPatches) return;
      state.harvestedPatches = next;
      Object.assign(state, createClearedCheckDiffState());
      renderState();
    };
    return {
      handleApplyPatch,
      handleCheckPatch,
      addHarvestedPatch,
      markQueueSuperseded: (ids) => {
        supersededPatchIds = new Set(ids);
      },
      clearSupersededPatches: () => {
        supersededPatchIds.clear();
      }
    };
  }

  // src/ui/hudTriggerDrag.ts
  var DRAG_THRESHOLD_PX = 5;
  var HUD_TRIGGER_POS_KEY = "hud_trigger_pos";
  var DEFAULT_MARGIN_PX = 8;
  var FALLBACK_TRIGGER_SIZE = 36;
  var FALLBACK_PANEL_WIDTH = 440;
  var FALLBACK_PANEL_HEIGHT = 480;
  function clampTriggerPosition(x, y, triggerW, triggerH, viewportW, viewportH, margin = DEFAULT_MARGIN_PX) {
    const safeW = Number.isFinite(triggerW) && triggerW > 0 ? triggerW : FALLBACK_TRIGGER_SIZE;
    const safeH = Number.isFinite(triggerH) && triggerH > 0 ? triggerH : FALLBACK_TRIGGER_SIZE;
    const safeVW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1280;
    const safeVH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 800;
    const maxLeft = Math.max(margin, safeVW - safeW - margin);
    const maxTop = Math.max(margin, safeVH - safeH - margin);
    const safeX = Number.isFinite(x) ? x : margin;
    const safeY = Number.isFinite(y) ? y : margin;
    return {
      left: Math.min(Math.max(margin, Math.round(safeX)), maxLeft),
      top: Math.min(Math.max(margin, Math.round(safeY)), maxTop)
    };
  }
  function computePanelPosition(triggerRect, panelW, panelH, viewportW, viewportH, margin = DEFAULT_MARGIN_PX) {
    const safeVW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1280;
    const safeVH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 800;
    const safePanelW = Number.isFinite(panelW) && panelW > 0 ? panelW : FALLBACK_PANEL_WIDTH;
    const safePanelH = Number.isFinite(panelH) && panelH > 0 ? panelH : FALLBACK_PANEL_HEIGHT;
    const triggerCenterY = triggerRect.top + triggerRect.height / 2;
    const isUpperHalf = triggerCenterY <= safeVH / 2;
    const rawTop = isUpperHalf ? triggerRect.top : triggerRect.top + triggerRect.height - safePanelH;
    const triggerCenterX = triggerRect.left + triggerRect.width / 2;
    const isLeftHalf = triggerCenterX < safeVW / 2;
    const rawLeft = isLeftHalf ? triggerRect.left : triggerRect.left + triggerRect.width - safePanelW;
    const maxLeft = Math.max(margin, safeVW - safePanelW - margin);
    const maxTop = Math.max(margin, safeVH - safePanelH - margin);
    return {
      left: Math.min(Math.max(margin, Math.round(rawLeft)), maxLeft),
      top: Math.min(Math.max(margin, Math.round(rawTop)), maxTop)
    };
  }
  function loadTriggerPosition() {
    const raw = getStoredValue(HUD_TRIGGER_POS_KEY, "");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && typeof parsed.left === "number" && typeof parsed.top === "number" && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
        return { left: parsed.left, top: parsed.top };
      }
    } catch {
    }
    return null;
  }
  function saveTriggerPosition(pos) {
    if (!pos) {
      setStoredValue(HUD_TRIGGER_POS_KEY, "");
      return;
    }
    setStoredValue(HUD_TRIGGER_POS_KEY, JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }));
  }
  function applyTriggerPosition(trigger, pos) {
    if (!pos) {
      trigger.style.left = "";
      trigger.style.top = "";
      trigger.style.right = "";
      trigger.style.bottom = "";
      return;
    }
    trigger.style.left = `${pos.left}px`;
    trigger.style.top = `${pos.top}px`;
    trigger.style.right = "auto";
    trigger.style.bottom = "auto";
  }
  function positionPanelRelativeToTrigger(trigger, panel, margin = DEFAULT_MARGIN_PX) {
    const viewportW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const viewportH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
    const triggerRect = trigger.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const rawPanelW = Number.isFinite(panel.offsetWidth) && panel.offsetWidth > 0 ? panel.offsetWidth : panelRect.width;
    const rawPanelH = Number.isFinite(panel.offsetHeight) && panel.offsetHeight > 0 ? panel.offsetHeight : panelRect.height;
    const panelW = Number.isFinite(rawPanelW) && rawPanelW > 0 ? rawPanelW : Math.min(FALLBACK_PANEL_WIDTH, Math.max(200, viewportW - margin * 2));
    const panelH = Number.isFinite(rawPanelH) && rawPanelH > 0 ? rawPanelH : Math.min(FALLBACK_PANEL_HEIGHT, Math.max(160, viewportH - margin * 2));
    const pos = computePanelPosition(
      {
        left: triggerRect.left,
        top: triggerRect.top,
        width: triggerRect.width || FALLBACK_TRIGGER_SIZE,
        height: triggerRect.height || FALLBACK_TRIGGER_SIZE
      },
      panelW,
      panelH,
      viewportW,
      viewportH,
      margin
    );
    panel.style.left = `${pos.left}px`;
    panel.style.top = `${pos.top}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }
  function bindHudTriggerDrag({
    trigger,
    panel,
    onToggle,
    onTriggerReposition,
    onSyncPanel
  }) {
    const getViewport = () => ({
      width: typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280,
      height: typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800
    });
    const getTriggerSize = () => {
      const rect = trigger.getBoundingClientRect();
      return {
        width: rect.width || FALLBACK_TRIGGER_SIZE,
        height: rect.height || FALLBACK_TRIGGER_SIZE
      };
    };
    const applyClamped = (x, y) => {
      const vp = getViewport();
      const size = getTriggerSize();
      const clamped = clampTriggerPosition(x, y, size.width, size.height, vp.width, vp.height);
      applyTriggerPosition(trigger, clamped);
      return clamped;
    };
    const clearCustomPanelPos = () => {
      if (onTriggerReposition) {
        onTriggerReposition();
      } else {
        setStoredValue("hud_panel_pos", "");
      }
    };
    const resetToDefaultDock = () => {
      applyTriggerPosition(trigger, null);
      saveTriggerPosition(null);
      clearCustomPanelPos();
      if (panel.classList.contains("open")) {
        positionPanelRelativeToTrigger(trigger, panel);
      }
    };
    const savedPos = loadTriggerPosition();
    if (savedPos) {
      applyClamped(savedPos.left, savedPos.top);
    }
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let hasDragged = false;
    let lastPos = null;
    let suppressNextClick = false;
    let suppressTimer = null;
    const scheduleClickSuppression = () => {
      suppressNextClick = true;
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
      }
      suppressTimer = setTimeout(() => {
        suppressNextClick = false;
        suppressTimer = null;
      }, 50);
    };
    const onPointerDown = (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const rect = trigger.getBoundingClientRect();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      hasDragged = false;
      lastPos = null;
      try {
        trigger.setPointerCapture?.(e.pointerId);
      } catch {
      }
    };
    const onPointerMove = (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      if (e.altKey) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!hasDragged && Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      if (!hasDragged) {
        hasDragged = true;
        trigger.classList.add("dragging");
        clearCustomPanelPos();
      }
      lastPos = applyClamped(originLeft + dx, originTop + dy);
      if (panel.classList.contains("open")) {
        positionPanelRelativeToTrigger(trigger, panel);
      }
    };
    const finishPointer = (e, isCancel) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      activePointerId = null;
      try {
        trigger.releasePointerCapture?.(e.pointerId);
      } catch {
      }
      trigger.classList.remove("dragging");
      if (hasDragged) {
        hasDragged = false;
        scheduleClickSuppression();
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const finalPos = isCancel && lastPos ? lastPos : applyClamped(originLeft + dx, originTop + dy);
        saveTriggerPosition(finalPos);
        clearCustomPanelPos();
        if (panel.classList.contains("open")) {
          positionPanelRelativeToTrigger(trigger, panel);
        }
        return;
      }
      if (!isCancel) {
        scheduleClickSuppression();
        if (e.altKey) {
          resetToDefaultDock();
        } else {
          onToggle();
        }
      }
    };
    const onPointerUp = (e) => finishPointer(e, false);
    const onPointerCancel = (e) => finishPointer(e, true);
    const onClick = (e) => {
      if (suppressNextClick) {
        suppressNextClick = false;
        if (suppressTimer !== null) {
          clearTimeout(suppressTimer);
          suppressTimer = null;
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.altKey) {
        e.preventDefault();
        resetToDefaultDock();
        return;
      }
      onToggle();
    };
    const onDblClick = (e) => {
      e.preventDefault();
      resetToDefaultDock();
    };
    const onKeyDown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onToggle();
      }
    };
    const onResize = () => {
      if (trigger.style.left && trigger.style.top) {
        const parsedLeft = parseFloat(trigger.style.left);
        const parsedTop = parseFloat(trigger.style.top);
        const rect = trigger.getBoundingClientRect();
        const pos = applyClamped(
          Number.isFinite(parsedLeft) ? parsedLeft : rect.left,
          Number.isFinite(parsedTop) ? parsedTop : rect.top
        );
        saveTriggerPosition(pos);
      }
      if (panel.classList.contains("open")) {
        if (onSyncPanel) {
          onSyncPanel();
        } else if (!getStoredValue("hud_panel_pos", "")) {
          positionPanelRelativeToTrigger(trigger, panel);
        }
      }
    };
    trigger.addEventListener("pointerdown", onPointerDown);
    trigger.addEventListener("pointermove", onPointerMove);
    trigger.addEventListener("pointerup", onPointerUp);
    trigger.addEventListener("pointercancel", onPointerCancel);
    trigger.addEventListener("click", onClick);
    trigger.addEventListener("dblclick", onDblClick);
    trigger.addEventListener("keydown", onKeyDown);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", onResize);
    }
    return () => {
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
      trigger.removeEventListener("pointerdown", onPointerDown);
      trigger.removeEventListener("pointermove", onPointerMove);
      trigger.removeEventListener("pointerup", onPointerUp);
      trigger.removeEventListener("pointercancel", onPointerCancel);
      trigger.removeEventListener("click", onClick);
      trigger.removeEventListener("dblclick", onDblClick);
      trigger.removeEventListener("keydown", onKeyDown);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onResize);
      }
    };
  }

  // src/ui/hudPanelDrag.ts
  var HUD_PANEL_POS_KEY = "hud_panel_pos";
  var DEFAULT_MARGIN_PX2 = 8;
  var FALLBACK_PANEL_WIDTH2 = 440;
  var FALLBACK_PANEL_HEIGHT2 = 480;
  function getViewportSize() {
    return {
      width: typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280,
      height: typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800
    };
  }
  function getPanelDimensions(panel, viewportW, viewportH, margin = DEFAULT_MARGIN_PX2) {
    const rect = panel.getBoundingClientRect();
    const rawWidth = Number.isFinite(panel.offsetWidth) && panel.offsetWidth > 0 ? panel.offsetWidth : rect.width;
    const rawHeight = Number.isFinite(panel.offsetHeight) && panel.offsetHeight > 0 ? panel.offsetHeight : rect.height;
    return {
      width: Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : Math.min(FALLBACK_PANEL_WIDTH2, Math.max(200, viewportW - margin * 2)),
      height: Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : Math.min(FALLBACK_PANEL_HEIGHT2, Math.max(160, viewportH - margin * 2))
    };
  }
  function clampPanelPosition(x, y, panelW, panelH, viewportW, viewportH, margin = DEFAULT_MARGIN_PX2) {
    const safeW = Number.isFinite(panelW) && panelW > 0 ? panelW : FALLBACK_PANEL_WIDTH2;
    const safeH = Number.isFinite(panelH) && panelH > 0 ? panelH : FALLBACK_PANEL_HEIGHT2;
    return clampTriggerPosition(x, y, safeW, safeH, viewportW, viewportH, margin);
  }
  function loadPanelPosition() {
    const raw = getStoredValue(HUD_PANEL_POS_KEY, "");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && typeof parsed.left === "number" && typeof parsed.top === "number" && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
        return { left: parsed.left, top: parsed.top };
      }
    } catch {
    }
    return null;
  }
  function savePanelPosition(pos) {
    if (!pos) {
      setStoredValue(HUD_PANEL_POS_KEY, "");
      return;
    }
    setStoredValue(HUD_PANEL_POS_KEY, JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }));
  }
  function applyPanelPosition(panel, pos) {
    if (!pos) {
      panel.style.left = "";
      panel.style.top = "";
      panel.style.right = "";
      panel.style.bottom = "";
      return;
    }
    panel.style.left = `${pos.left}px`;
    panel.style.top = `${pos.top}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }
  function syncPanelPosition(trigger, panel, margin = DEFAULT_MARGIN_PX2) {
    const savedPos = loadPanelPosition();
    if (!savedPos) {
      positionPanelRelativeToTrigger(trigger, panel, margin);
      return;
    }
    const vp = getViewportSize();
    const size = getPanelDimensions(panel, vp.width, vp.height, margin);
    const clamped = clampPanelPosition(savedPos.left, savedPos.top, size.width, size.height, vp.width, vp.height, margin);
    applyPanelPosition(panel, clamped);
    if (clamped.left !== Math.round(savedPos.left) || clamped.top !== Math.round(savedPos.top)) {
      savePanelPosition(clamped);
    }
  }
  function isInteractiveHeaderTarget(target, header) {
    let node = target;
    while (node && node !== header) {
      const tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
      if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
        return true;
      }
      if (typeof node.getAttribute === "function" && node.getAttribute("role") === "button") {
        return true;
      }
      node = node.parentNode;
    }
    return false;
  }
  function bindHudPanelDrag({ header, trigger, panel, onMinimize }) {
    const applyClamped = (x, y) => {
      const vp = getViewportSize();
      const size = getPanelDimensions(panel, vp.width, vp.height);
      const clamped = clampPanelPosition(x, y, size.width, size.height, vp.width, vp.height);
      applyPanelPosition(panel, clamped);
      return clamped;
    };
    const resetToTriggerAnchor = () => {
      savePanelPosition(null);
      positionPanelRelativeToTrigger(trigger, panel);
    };
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let hasDragged = false;
    let pointerMovedBeyondThreshold = false;
    let lastPos = null;
    let suppressNextClick = false;
    let suppressTimer = null;
    const clearClickSuppression = () => {
      suppressNextClick = false;
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
    };
    const scheduleClickSuppression = () => {
      clearClickSuppression();
      suppressNextClick = true;
      suppressTimer = setTimeout(() => {
        suppressNextClick = false;
        suppressTimer = null;
      }, 300);
    };
    const onPointerDown = (e) => {
      clearClickSuppression();
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (isInteractiveHeaderTarget(e.target, header)) return;
      const rect = panel.getBoundingClientRect();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      hasDragged = false;
      pointerMovedBeyondThreshold = false;
      lastPos = null;
      try {
        header.setPointerCapture?.(e.pointerId);
      } catch {
      }
    };
    const onPointerMove = (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        pointerMovedBeyondThreshold = true;
      }
      if (e.altKey) return;
      if (!hasDragged && !pointerMovedBeyondThreshold) return;
      if (!hasDragged) {
        hasDragged = true;
        panel.classList.add("dragging");
      }
      lastPos = applyClamped(originLeft + dx, originTop + dy);
    };
    const finishPointer = (e, isCancel) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      activePointerId = null;
      const movedBeyondThreshold = pointerMovedBeyondThreshold || Math.hypot(e.clientX - startX, e.clientY - startY) > DRAG_THRESHOLD_PX;
      pointerMovedBeyondThreshold = false;
      try {
        header.releasePointerCapture?.(e.pointerId);
      } catch {
      }
      panel.classList.remove("dragging");
      if (hasDragged) {
        hasDragged = false;
        scheduleClickSuppression();
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const finalPos = isCancel && lastPos ? lastPos : applyClamped(originLeft + dx, originTop + dy);
        savePanelPosition(finalPos);
        return;
      }
      if (movedBeyondThreshold) {
        scheduleClickSuppression();
        return;
      }
      if (!isCancel && !isInteractiveHeaderTarget(e.target, header)) {
        if (e.altKey) {
          scheduleClickSuppression();
          resetToTriggerAnchor();
        } else if (onMinimize) {
          scheduleClickSuppression();
          onMinimize();
        }
      }
    };
    const onPointerUp = (e) => finishPointer(e, false);
    const onPointerCancel = (e) => finishPointer(e, true);
    const onClick = (e) => {
      if (suppressNextClick) {
        clearClickSuppression();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (isInteractiveHeaderTarget(e.target, header)) return;
      if (e.altKey) {
        e.preventDefault();
        resetToTriggerAnchor();
        return;
      }
      if (onMinimize) {
        e.preventDefault();
        onMinimize();
      }
    };
    const onResize = () => {
      if (panel.classList.contains("open") && loadPanelPosition() !== null) {
        syncPanelPosition(trigger, panel);
      }
    };
    header.addEventListener("pointerdown", onPointerDown);
    header.addEventListener("pointermove", onPointerMove);
    header.addEventListener("pointerup", onPointerUp);
    header.addEventListener("pointercancel", onPointerCancel);
    header.addEventListener("click", onClick);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", onResize);
    }
    return () => {
      clearClickSuppression();
      header.removeEventListener("pointerdown", onPointerDown);
      header.removeEventListener("pointermove", onPointerMove);
      header.removeEventListener("pointerup", onPointerUp);
      header.removeEventListener("pointercancel", onPointerCancel);
      header.removeEventListener("click", onClick);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onResize);
      }
    };
  }

  // src/ui/shadowHud.ts
  var activePanelEscapeHandler = null;
  function mountShadowHud(onApplyPatchCustom) {
    if (typeof document === "undefined") {
      throw new Error("mountShadowHud requires a DOM environment");
    }
    const config = loadHudConfig();
    const state = {
      ...loadPatchOidState(config),
      lastMixStats: null,
      status: "IDLE",
      statusMessage: config.workerSecret ? "Ready. Load Repo Mix or commit patches." : "Set your Worker Secret (WORKER_SECRET) in the panel before using the bridge.",
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      lastCheckDiffs: [],
      lastCheckedPayload: null,
      lastCheckScopeLabel: void 0,
      lastCheckFocusedPatchId: void 0,
      expandedDiffKey: null,
      itemDiffViewMode: "diff",
      batchDiffViewMode: "json",
      checkDiffViewMode: "diff",
      checkDiffExpanded: false,
      harvestedPatches: [],
      continuationQueue: []
    };
    const dom = buildHudDomTree(config, state);
    const ensureMounted = createHudHostMountEnsurer({
      host: dom.host,
      hostCssText: HUD_HOST_CSS_TEXT,
      onAfterEnsure: () => {
        if (dom.panel.classList?.contains("open")) {
          syncPanelPosition(dom.trigger, dom.panel);
        }
      }
    });
    const runningVersion = getRunningScriptVersion();
    if (runningVersion && dom.title) {
      dom.title.textContent = `\u26A1 Cloudflare Edge HUD v${runningVersion}`;
    }
    let updateBannerHandle = null;
    try {
      updateBannerHandle = initHudUpdateBanner(dom, {
        check: async (opts) => {
          let result = await checkForScriptUpdate(opts);
          let liveWorkerVersion = "";
          let workerReachable;
          if (opts?.force && config.workerSecret && (!result || !result.hasUpdate)) {
            try {
              const rel = await requestReleaseStatus(config, {
                repo: SELF_BRIDGE_REPO_SLUG,
                branch: "main",
                includePublishedScript: true
              });
              if (rel.workerVersion) {
                liveWorkerVersion = rel.workerVersion.trim();
                workerReachable = true;
              }
              const apiVer = (rel.publishedScriptVersion || "").trim();
              if (apiVer && runningVersion) {
                const evalApi = evaluateUpdateState(runningVersion, apiVer);
                if (evalApi.hasUpdate && (!result?.latestVersion || compareVersions(apiVer, result.latestVersion) > 0)) {
                  setCachedLatestVersion(apiVer);
                  if (rel.publishedScriptCommitSha) setCachedLatestCommitSha(rel.publishedScriptCommitSha);
                  result = { ...evalApi, commitSha: rel.publishedScriptCommitSha };
                }
              }
            } catch {
            }
          }
          if (result?.hasUpdate && config.workerUrl && !liveWorkerVersion) {
            try {
              const health = await checkWorkerHealth(config, { bustCache: true });
              liveWorkerVersion = (health?.version || "").trim();
              workerReachable = Boolean(health);
            } catch {
              workerReachable = false;
            }
          }
          if (result && (liveWorkerVersion || workerReachable !== void 0)) {
            return {
              ...result,
              ...liveWorkerVersion ? { liveWorkerVersion } : {},
              ...workerReachable !== void 0 ? { workerReachable } : {}
            };
          }
          return result;
        }
      });
    } catch (bannerErr) {
      console.warn("[Gemini Edge HUD] Failed to initialize update banner:", bannerErr);
    }
    let deployMonitor = null;
    try {
      deployMonitor = initHudDeployMonitor({
        dom,
        config,
        onScriptUpdateDetected: (publishedVersion, commitSha, workerStatus) => {
          updateBannerHandle?.notifyPublishedVersion(publishedVersion, commitSha, workerStatus);
        }
      });
    } catch (monitorErr) {
      console.warn("[Gemini Edge HUD] Failed to initialize deploy monitor:", monitorErr);
    }
    let ciChecks = null;
    let dismissMergeConfirm = () => {
    };
    function updateState(partial) {
      Object.assign(state, partial);
      renderState();
    }
    function resetPatchOidState(reason) {
      dismissMergeConfirm();
      clearPatchOidState(state);
      queueActions.clearSupersededPatches();
      state.continuationQueue = [];
      ciChecks?.stopPolling();
      updateState({
        status: "IDLE",
        statusMessage: `\u{1F504} ${reason} Snapshot OID reset \u2014 click "Load Repo Mix" before applying patches.`,
        retryCount: 0,
        lastErrors: [],
        lastFileContexts: [],
        lastRepairMeta: void 0,
        lastCheckDiffs: [],
        lastCheckedPayload: null,
        lastCheckScopeLabel: void 0,
        lastCheckFocusedPatchId: void 0,
        expandedDiffKey: null,
        checkDiffExpanded: false,
        repairPromptInserted: false,
        nextBatchPromptInserted: false,
        continuationQueue: []
      });
    }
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
        }
      });
      triggerDeployCheckIfVisible();
    }
    let hasInitialDeployCheckRun = false;
    const triggerDeployCheckIfVisible = () => {
      if (!deployMonitor) return;
      const visible = deployMonitor.syncVisibility();
      if (!visible) {
        hasInitialDeployCheckRun = false;
        return;
      }
      if (dom.panel.classList?.contains("open") && !hasInitialDeployCheckRun && config.workerSecret && !deployMonitor.isPolling()) {
        hasInitialDeployCheckRun = true;
        void deployMonitor.checkNow();
      }
    };
    let repoMismatchGuard = null;
    const openPanel = () => {
      const wasOpen = dom.panel.classList.contains("open");
      dom.panel.classList.add("open");
      dom.trigger.classList.add("expanded");
      dom.trigger.setAttribute("aria-hidden", "true");
      dom.trigger.setAttribute("aria-expanded", "true");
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
      dom.panel.classList.remove("open");
      dom.trigger.classList.remove("expanded");
      dom.trigger.setAttribute("aria-hidden", "false");
      dom.trigger.setAttribute("aria-expanded", "false");
      savePanelPosition(null);
    };
    if (activePanelEscapeHandler && typeof document.removeEventListener === "function") {
      document.removeEventListener("keydown", activePanelEscapeHandler);
      activePanelEscapeHandler = null;
    }
    const handlePanelEscape = (event) => {
      if (event.key !== "Escape") return;
      if (!dom.panel.classList.contains("open")) return;
      if (dom.repoHistoryMenu.style.display !== "none") return;
      if (dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== "none") return;
      closePanel();
    };
    dom.shadowRoot.addEventListener?.("keydown", handlePanelEscape);
    if (typeof document.addEventListener === "function") {
      activePanelEscapeHandler = handlePanelEscape;
      document.addEventListener("keydown", handlePanelEscape);
    }
    bindHudTriggerDrag({
      trigger: dom.trigger,
      panel: dom.panel,
      onToggle: () => {
        if (dom.panel.classList.contains("open")) {
          closePanel();
        } else {
          openPanel();
        }
      },
      onTriggerReposition: () => savePanelPosition(null),
      onSyncPanel: () => syncPanelPosition(dom.trigger, dom.panel)
    });
    bindHudPanelDrag({
      header: dom.header,
      trigger: dom.trigger,
      panel: dom.panel,
      onMinimize: closePanel
    });
    dom.closeBtn.onclick = closePanel;
    const resetTargetOidAndCiState = (st) => {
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
      }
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
      }
    });
    setRepoHistorySelectRefresher(refreshRepoHistoryDropdown);
    dom.repoInput?.addEventListener?.("input", () => triggerDeployCheckIfVisible());
    dom.ownerInput?.addEventListener?.("input", () => triggerDeployCheckIfVisible());
    dom.secretInput?.addEventListener?.("input", () => triggerDeployCheckIfVisible());
    dom.secretInput?.addEventListener?.("change", () => triggerDeployCheckIfVisible());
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
        if (baseBranch === "main") {
          deployMonitor?.startTracking({ mergeCommitOid, expectedBump: bump });
        }
      },
      onConversationRepoBound,
      onStopCiPolling: () => {
        ciChecks?.stopPolling();
      }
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
      }
    });
    try {
      ciChecks = initHudCiChecks({
        dom,
        config,
        state,
        updateState: (partial) => updateState(partial),
        onQueueWorkflowPatch: (payload) => {
          queueActions.addHarvestedPatch({
            id: createStablePatchId("v2_json", payload),
            mode: "v2_json",
            commitMessage: payload.commitMessage,
            payload,
            timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString()
          });
        }
      });
    } catch (ciErr) {
      console.warn("[Gemini Edge HUD] Failed to initialize CI checks monitor:", ciErr);
    }
    try {
      repoMismatchGuard = initHudRepoMismatchGuard({
        dom,
        config,
        onSwitchRepo: (detectedRepo) => {
          const slashIdx = detectedRepo.indexOf("/");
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
          const baseTitle = `Gemini Edge HUD (${config.repo}${config.branch ? ` @ ${config.branch}` : ""})`;
          const waiting = dom.trigger.getAttribute?.("data-update-version")?.trim() || "";
          dom.trigger.title = waiting ? `${baseTitle} \u2014 \u2B06 Update v${waiting} available` : baseTitle;
          saveHudConfig({ owner: config.owner, repo: config.repo });
          resetPatchOidState(`Switched to "${config.repo}".`);
          refreshRepoHistoryDropdown();
          renderState();
        }
      });
    } catch (mismatchErr) {
      console.warn("[Gemini Edge HUD] Failed to initialize repo mismatch guard:", mismatchErr);
    }
    const controller = {
      getState: () => ({ ...state }),
      updateState: (partial) => {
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
      }
    };
    renderState();
    return controller;
  }

  // src/dom/pathHints.ts
  var FILE_PATH_TOKEN = /^[A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+$/;
  var LABELED_HEADER_PATH = /(?:filepath|file[\s_-]?path|filename|dateiname|file|datei|pfad|path)\s*[:=]\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)/i;
  var PATH_COMMENT_LINE = /^(?:\/\/|#|\/\*+)\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)\s*\*?\/?$/;
  var DIFF_MARKER_LINE = /^<{7}/;
  var MAX_HEADER_ANCESTOR_DEPTH = 4;
  var MAX_HEADER_SIBLINGS = 3;
  var MAX_HEADER_TEXT_CHARS = 300;
  var CODE_BLOCK_TAGS = /* @__PURE__ */ new Set(["PRE", "CODE-BLOCK"]);
  var HEADER_SEARCH_STOP_TAGS = /* @__PURE__ */ new Set(["BODY", "HTML", "MESSAGE-CONTENT", "MODEL-RESPONSE", "USER-QUERY"]);
  function stripHeaderDecoration(raw) {
    let text = raw.replace(/\s+/g, " ").trim();
    for (let i = 0; i < 3; i += 1) {
      const next = text.replace(/^[*_`"'\s]+/, "").replace(/[*_`"'\s]+$/, "").replace(/^#{1,6}\s*/, "").replace(/^(?:[-*+•]|\d+[.)])\s+/, "").trim();
      if (next === text) break;
      text = next;
    }
    return text;
  }
  function matchHeaderPath(raw) {
    const text = stripHeaderDecoration(raw).replace(/[*`]/g, "");
    if (!text) return "";
    const labeled = text.match(LABELED_HEADER_PATH);
    if (labeled && labeled[1]) return labeled[1];
    const candidate = text.replace(/[:;,]+$/, "").trim();
    return FILE_PATH_TOKEN.test(candidate) ? candidate : "";
  }
  function elementTag(element) {
    return (element.tagName || "").toUpperCase();
  }
  function containsCodeBlock(element) {
    if (CODE_BLOCK_TAGS.has(elementTag(element))) return true;
    return typeof element.querySelector === "function" && !!element.querySelector("pre, code-block");
  }
  function isHeaderSearchBoundary(element) {
    if (HEADER_SEARCH_STOP_TAGS.has(elementTag(element))) return true;
    const className = typeof element.className === "string" ? element.className : "";
    return /(?:^|\s)(?:markdown|markdown-main-panel|response-content)(?:\s|$)/.test(className);
  }
  function collectHeaderElements(preElement) {
    const elements = [];
    let current = preElement ?? null;
    for (let depth = 0; current && depth <= MAX_HEADER_ANCESTOR_DEPTH; depth += 1) {
      let prev = current.previousElementSibling;
      for (let i = 0; i < MAX_HEADER_SIBLINGS && prev; i += 1) {
        if (containsCodeBlock(prev)) break;
        const text = (prev.textContent || "").trim();
        if (text && text.length <= MAX_HEADER_TEXT_CHARS && !elements.includes(prev)) {
          elements.push(prev);
        }
        prev = prev.previousElementSibling;
      }
      const parent = current.parentElement;
      if (!parent || isHeaderSearchBoundary(parent)) break;
      current = parent;
    }
    return elements;
  }
  function extractPathFromCode(codeText, preElement) {
    const inlineMatch = codeText.match(/(?:\/\/|#|\/\*)\s*(?:filepath|file|path):\s*([^\r\n*]+)/i);
    if (inlineMatch && inlineMatch[1]) {
      const inlinePath = inlineMatch[1].trim().replace(/^["']|["']$/g, "");
      return normalizeRepoPath(inlinePath);
    }
    const codeLines = codeText.split(/\r?\n/);
    const firstContentIndex = codeLines.findIndex((line) => line.trim().length > 0);
    const bareComment = firstContentIndex >= 0 ? codeLines[firstContentIndex].trim().match(PATH_COMMENT_LINE) : null;
    if (bareComment && bareComment[1]) {
      const nextLine = codeLines.slice(firstContentIndex + 1).find((line) => line.trim().length > 0)?.trim() ?? "";
      if (DIFF_MARKER_LINE.test(nextLine)) {
        return normalizeRepoPath(bareComment[1]);
      }
    }
    for (const element of collectHeaderElements(preElement)) {
      const headerPath = matchHeaderPath(element.textContent ?? "");
      if (headerPath) {
        return normalizeRepoPath(headerPath);
      }
    }
    return "";
  }
  function hasMissingPatchPath(patch) {
    return (patch.payload.patches || []).some((filePatch) => !filePatch.path);
  }
  function canInheritPathFromHeading(patch) {
    return (patch.payload.patches || []).length === 1 && hasMissingPatchPath(patch);
  }
  function fillMissingPatchPaths(patch, path) {
    if (!path) return false;
    let changed = false;
    for (const filePatch of patch.payload.patches || []) {
      if (!filePatch.path) {
        filePatch.path = path;
        changed = true;
      }
    }
    for (const file of patch.legacyPayload?.files || []) {
      if (!file.path) {
        file.path = path;
        changed = true;
      }
    }
    return changed;
  }
  function refreshPatchPathFromDom(patch, codeText, element) {
    if (!canInheritPathFromHeading(patch)) return;
    fillMissingPatchPaths(patch, extractPathFromCode(codeText, element));
  }

  // ../../shared/patchPayloadParser.ts
  function isValidPatchBlock(b) {
    return Boolean(b && typeof b === "object" && typeof b.search === "string" && typeof b.replace === "string");
  }
  function isValidPatchOperation(p) {
    if (!p || typeof p.path !== "string") return false;
    if (p.action === "modify") {
      const hasValidBlocks = Array.isArray(p.blocks) && p.blocks.length > 0 && p.blocks.every(isValidPatchBlock);
      const hasValidUnifiedDiff = typeof p.unifiedDiff === "string" && p.unifiedDiff.trim().length > 0 && p.unifiedDiff.includes("@@ ");
      return hasValidBlocks || hasValidUnifiedDiff || typeof p.fullContent === "string";
    }
    if (p.action === "create") {
      return typeof p.fullContent === "string";
    }
    return p.action === "delete";
  }
  function normalizePatchOperation(p) {
    if (!p || typeof p !== "object" || typeof p.path !== "string") return null;
    if (p.action === "create" && typeof p.fullContent !== "string" && typeof p.content === "string") {
      const { content, ...rest } = p;
      const normalized = { ...rest, fullContent: content };
      return isValidPatchOperation(normalized) ? normalized : null;
    }
    return isValidPatchOperation(p) ? p : null;
  }
  function extractBalancedJsonObject(text, startIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIndex; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return text.slice(startIndex, i + 1);
        }
      }
    }
    return null;
  }
  function tryParseGeminiPayload(candidate) {
    const trimmed = candidate.trim();
    let searchFrom = 0;
    while (searchFrom < trimmed.length) {
      const startIdx = trimmed.indexOf("{", searchFrom);
      if (startIdx === -1) break;
      const balanced = extractBalancedJsonObject(trimmed, startIdx);
      if (balanced) {
        try {
          const obj = JSON.parse(balanced);
          if (obj && typeof obj === "object" && typeof obj.commitMessage === "string" && Array.isArray(obj.patches) && obj.patches.length > 0) {
            const normalizedPatches = obj.patches.map(normalizePatchOperation);
            if (normalizedPatches.every((op) => op !== null)) {
              return { ...obj, patches: normalizedPatches };
            }
          }
        } catch {
        }
      }
      searchFrom = startIdx + 1;
    }
    return null;
  }
  function parseV2PatchPayloadFromCode(codeText) {
    if (!codeText || codeText.trim().length === 0) return null;
    let textToParse = codeText.trim();
    const fenceMatch = textToParse.match(/^```(?:json|md|markdown)?\s*([\s\S]*)\s*```$/i);
    if (fenceMatch) {
      textToParse = fenceMatch[1].trim();
    }
    const direct = tryParseGeminiPayload(textToParse);
    if (direct) return direct;
    const innerFenceOpen = textToParse.match(/```(?:json)?\s*\{/i);
    if (innerFenceOpen && innerFenceOpen.index !== void 0) {
      const fromBrace = textToParse.slice(innerFenceOpen.index + innerFenceOpen[0].length - 1);
      const lastFenceIdx = fromBrace.lastIndexOf("```");
      const innerCandidate = lastFenceIdx !== -1 ? fromBrace.slice(0, lastFenceIdx) : fromBrace;
      const innerParsed = tryParseGeminiPayload(innerCandidate);
      if (innerParsed) return innerParsed;
    }
    return null;
  }

  // src/dom/patchParser.ts
  function isSearchReplace(text) {
    return text.includes("<<<<<<<") && text.includes("=======") && text.includes(">>>>>>>");
  }
  var UNIFIED_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;
  function unwrapDiffFence(text) {
    const trimmed = text.trim();
    const match = trimmed.match(/^```(?:diff|patch|udiff)?\r?\n([\s\S]*?)\r?\n```$/i);
    return match ? match[1] : text;
  }
  function extractUnifiedHeaderPath(line, prefix) {
    const raw = line.slice(prefix.length).split("	")[0].trim().replace(/^["']|["']$/g, "");
    if (!raw || raw === "/dev/null") return "";
    const stripped = prefix === "--- " ? raw.replace(/^a\//, "") : raw.replace(/^b\//, "");
    return normalizeRepoPath(stripped);
  }
  function extractGitDiffTargetPath(line) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!match || !match[2]) return "";
    return normalizeRepoPath(match[2].trim().replace(/^["']|["']$/g, ""));
  }
  function parseUnifiedDiffSections(rawText, fallbackPath) {
    const unwrapped = unwrapDiffFence(rawText);
    const normalized = unwrapped.replace(/\r\n/g, "\n");
    const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
    const hasHeaderMarker = lines.some(
      (line) => UNIFIED_HUNK_HEADER_RE.test(line) || line.startsWith("diff --git ")
    );
    if (!hasHeaderMarker) {
      return { hasUnifiedMarker: false, sections: null };
    }
    const makeSection = () => ({
      path: "",
      lines: [],
      prelude: [],
      hunkCount: 0,
      hasFileHeader: false
    });
    const completed = [];
    let current = makeSection();
    let inHunk = null;
    const isHunkComplete = () => !inHunk || inHunk.oldSeen >= inHunk.oldCount && inHunk.newSeen >= inHunk.newCount && inHunk.oldSeen + inHunk.newSeen > 0;
    const flushCurrent = () => {
      if (current.hunkCount > 0 || current.hasFileHeader) {
        completed.push(current);
      }
      current = makeSection();
      inHunk = null;
    };
    for (const line of lines) {
      if (line.startsWith("diff --git ")) {
        if (!isHunkComplete()) return { hasUnifiedMarker: true, sections: null };
        if (current.hunkCount > 0 || current.hasFileHeader) flushCurrent();
        current.path = extractGitDiffTargetPath(line);
        current.hasFileHeader = true;
        current.lines.push(line);
        continue;
      }
      if (line.startsWith("--- ") && (!inHunk || isHunkComplete())) {
        if (current.hunkCount > 0) flushCurrent();
        const fromPath = extractUnifiedHeaderPath(line, "--- ");
        if (!current.path && fromPath) current.path = fromPath;
        current.hasFileHeader = true;
        current.lines.push(line);
        inHunk = null;
        continue;
      }
      if (line.startsWith("+++ ") && (!inHunk || isHunkComplete())) {
        const toPath = extractUnifiedHeaderPath(line, "+++ ");
        if (toPath) current.path = toPath;
        current.hasFileHeader = true;
        current.lines.push(line);
        inHunk = null;
        continue;
      }
      const hunkMatch = line.match(UNIFIED_HUNK_HEADER_RE);
      if (hunkMatch) {
        if (!isHunkComplete()) return { hasUnifiedMarker: true, sections: null };
        const oldCount = hunkMatch[2] !== void 0 ? parseInt(hunkMatch[2], 10) : 1;
        const newCount = hunkMatch[4] !== void 0 ? parseInt(hunkMatch[4], 10) : 1;
        inHunk = { oldCount, newCount, oldSeen: 0, newSeen: 0 };
        current.hunkCount++;
        if (!current.path && current.prelude.length > 0) {
          current.path = extractSectionPath(current.prelude.join("\n"));
        }
        current.lines.push(line);
        continue;
      }
      if (inHunk) {
        if (line.startsWith(" ")) {
          current.lines.push(line);
          inHunk.oldSeen++;
          inHunk.newSeen++;
        } else if (line.startsWith("-")) {
          current.lines.push(line);
          inHunk.oldSeen++;
        } else if (line.startsWith("+")) {
          current.lines.push(line);
          inHunk.newSeen++;
        } else if (line === "") {
          if (inHunk.oldSeen < inHunk.oldCount || inHunk.newSeen < inHunk.newCount) {
            current.lines.push(" ");
            inHunk.oldSeen++;
            inHunk.newSeen++;
          } else {
            current.lines.push(line);
          }
        } else {
          current.lines.push(line);
        }
        continue;
      }
      current.prelude.push(line);
      if (current.hasFileHeader) {
        current.lines.push(line);
      }
    }
    if (!isHunkComplete()) {
      return { hasUnifiedMarker: true, sections: null };
    }
    flushCurrent();
    if (completed.length === 0 || completed.some((sec) => sec.hunkCount === 0)) {
      return { hasUnifiedMarker: true, sections: null };
    }
    const trimEmptyBoundaryLines = (sectionLines) => {
      let start = 0;
      let end = sectionLines.length;
      while (start < end && sectionLines[start] === "") start += 1;
      while (end > start && sectionLines[end - 1] === "") end -= 1;
      return sectionLines.slice(start, end);
    };
    const sections = completed.map((sec) => ({
      path: sec.path || fallbackPath,
      unifiedDiff: trimEmptyBoundaryLines(sec.lines).join("\n")
    }));
    return { hasUnifiedMarker: true, sections };
  }
  function isUnifiedDiffBlock(text) {
    if (!text || text.includes("<<<<<<<")) return false;
    const { sections } = parseUnifiedDiffSections(text, "");
    return Boolean(sections && sections.length > 0);
  }
  function extractSectionPath(sectionText) {
    if (!sectionText || !sectionText.trim()) return "";
    const lines = sectionText.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmedLine = lines[i].trim();
      if (!trimmedLine) continue;
      const inlineMatch = trimmedLine.match(/(?:\/\/|#|\/\*)\s*(?:filepath|file|path):\s*([^\r\n*]+)/i);
      if (inlineMatch && inlineMatch[1]) {
        return normalizeRepoPath(inlineMatch[1].trim().replace(/^["']|["']$/g, ""));
      }
      const bareComment = trimmedLine.match(/^(?:\/\/|#|\/\*+)\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)\s*\*?\/?$/);
      if (bareComment && bareComment[1]) {
        return normalizeRepoPath(bareComment[1]);
      }
      const headerMatch = trimmedLine.match(/^#{1,6}\s+(.+)$/);
      if (headerMatch && headerMatch[1]) {
        const cleaned = headerMatch[1].replace(/[`*]/g, "").trim();
        const labeled = cleaned.match(/(?:filepath|file|path)\s*[:=]\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)/i);
        if (labeled && labeled[1]) return normalizeRepoPath(labeled[1]);
        const candidate = cleaned.replace(/[:;,]+$/, "").trim();
        if (/^[A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+$/.test(candidate)) {
          return normalizeRepoPath(candidate);
        }
      }
    }
    const fromCode = extractPathFromCode(sectionText);
    if (fromCode) return normalizeRepoPath(fromCode);
    return "";
  }
  function convertLegacyBlocksToV2Payload(codeText, defaultPath) {
    if (!codeText || codeText.trim().length === 0) return null;
    if (/^\s*(?:```(?:json|md|markdown)?\s*)?\{\s*"(?:commitMessage|patches)"/.test(codeText)) {
      return null;
    }
    if (codeText.includes("<<<<<<<")) {
      const openCount = (codeText.match(/^<{7}/gm) || []).length;
      const closeCount = (codeText.match(/^>{7}/gm) || []).length;
      if (openCount === 0 || openCount !== closeCount) {
        return null;
      }
    }
    const detectedPath = normalizeRepoPath(extractPathFromCode(codeText) || defaultPath || "");
    const hasDiffBlocks = isSearchReplace(codeText);
    const describePath = detectedPath || "no path detected";
    if (hasDiffBlocks) {
      const fileOpsMap = /* @__PURE__ */ new Map();
      const fileOrder = [];
      const regex = /<{7}[^\r\n]*\r?\n([\s\S]*?)\r?\n={7}\r?\n([\s\S]*?)\r?\n>{7}[^\r\n]*/g;
      let match;
      let lastIndex = 0;
      let currentPath = detectedPath;
      while ((match = regex.exec(codeText)) !== null) {
        const preceding = codeText.substring(lastIndex, match.index);
        const sectionPath = extractSectionPath(preceding);
        if (sectionPath) {
          currentPath = sectionPath;
        }
        const activePath = currentPath;
        if (!fileOpsMap.has(activePath)) {
          fileOpsMap.set(activePath, []);
          fileOrder.push(activePath);
        }
        fileOpsMap.get(activePath).push({
          search: match[1],
          replace: match[2]
        });
        lastIndex = regex.lastIndex;
      }
      if (fileOrder.length > 0) {
        const patches = fileOrder.map((path) => ({
          path,
          action: "modify",
          blocks: fileOpsMap.get(path)
        }));
        const commitMessage = patches.length === 1 ? `refactor(${patches[0].path || "no path detected"}): apply search/replace patch` : `refactor(multi-file): apply search/replace across ${patches.length} files`;
        const payload2 = {
          commitMessage,
          patches
        };
        const legacyPayload2 = {
          repo: "",
          message: payload2.commitMessage,
          files: patches.map((p) => ({
            path: p.path,
            diff: codeText,
            patches: p.blocks || []
          }))
        };
        return { payload: payload2, legacyPayload: legacyPayload2 };
      }
    }
    const unifiedResult = parseUnifiedDiffSections(codeText, detectedPath);
    if (unifiedResult.hasUnifiedMarker) {
      if (!unifiedResult.sections || unifiedResult.sections.length === 0) {
        return null;
      }
      const patches = unifiedResult.sections.map((sec) => ({
        path: sec.path,
        action: "modify",
        unifiedDiff: sec.unifiedDiff
      }));
      const commitMessage = patches.length === 1 ? `refactor(${patches[0].path || "no path detected"}): apply unified diff patch` : `refactor(multi-file): apply unified diff across ${patches.length} files`;
      const payload2 = {
        commitMessage,
        patches
      };
      const legacyPayload2 = {
        repo: "",
        message: payload2.commitMessage,
        files: patches.map((p) => ({
          path: p.path,
          diff: p.unifiedDiff
        }))
      };
      return { payload: payload2, legacyPayload: legacyPayload2 };
    }
    const fileOp = {
      path: detectedPath,
      action: "create",
      fullContent: codeText
    };
    const payload = {
      commitMessage: `feat(${describePath}): update file via Gemini Git Bridge`,
      patches: [fileOp]
    };
    const legacyPayload = {
      repo: "",
      message: payload.commitMessage,
      files: [
        {
          path: detectedPath,
          content: codeText
        }
      ]
    };
    return { payload, legacyPayload };
  }

  // src/dom/harvesterCanvas.ts
  var CANVAS_CONTAINER_SELECTOR = 'immersive-editor, code-immersive-panel, canvas-panel, [data-canvas-editor], [data-test-id*="canvas"]';
  var CANVAS_CONTENT_SELECTOR = '[contenteditable="true"], .cm-content, pre, code, [class*="editor-content"], [class*="canvas-content"]';
  var EXPORT_BUTTON_PATTERN = /export(?:ieren)?/i;
  var EXCLUDED_EXPORT_PATTERN = /export\s+to\s+(?:docs|sheets)|in\s+google\s+(?:docs|tabellen)/i;
  function isCanvasCodeExportButton(button) {
    const cls = button.className || "";
    if (cls.includes("ggb-canvas-btn") || cls.includes("ggb-inline-btn")) {
      return false;
    }
    const combinedLabel = `${button.textContent || ""} ${button.getAttribute("aria-label") || ""}`.trim();
    if (!combinedLabel || !EXPORT_BUTTON_PATTERN.test(combinedLabel)) {
      return false;
    }
    if (EXCLUDED_EXPORT_PATTERN.test(combinedLabel)) {
      return false;
    }
    return true;
  }
  function buildCanvasPatch(cardText) {
    const trimmed = cardText.trim();
    if (!trimmed) return null;
    const v2Payload = parseV2PatchPayloadFromCode(trimmed);
    if (v2Payload) {
      return {
        id: createStablePatchId("v2_json", v2Payload),
        mode: "v2_json",
        commitMessage: v2Payload.commitMessage,
        payload: v2Payload,
        timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString()
      };
    }
    const detectedPath = extractPathFromCode(trimmed, null);
    const converted = convertLegacyBlocksToV2Payload(trimmed, detectedPath || "");
    if (!converted) return null;
    const mode = isSearchReplace(trimmed) ? "v1_search_replace" : "v2_json";
    return {
      id: createStablePatchId(mode, converted.payload),
      mode,
      commitMessage: converted.payload.commitMessage,
      payload: converted.payload,
      legacyPayload: converted.legacyPayload,
      timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString()
    };
  }
  function createCanvasPushButton() {
    const btn = document.createElement("button");
    btn.className = "ggb-canvas-btn";
    btn.setAttribute("data-ggh-canvas-processed", "true");
    btn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 12px !important;
    background: #0284c7 !important;
    color: #ffffff !important;
    border: 1px solid #38bdf8 !important;
    border-radius: 8px !important;
    font-family: ui-sans-serif, system-ui, sans-serif !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    margin-right: 8px !important;
    z-index: 2147483647 !important;
  `;
    btn.textContent = "\u{1F680} Push Canvas to GitHub";
    return btn;
  }
  function processCanvasCards(onInlineApply) {
    const containers = Array.from(document.querySelectorAll(CANVAS_CONTAINER_SELECTOR));
    if (containers.length === 0) return;
    for (const container of containers) {
      const candidateButtons = Array.from(
        container.querySelectorAll("button:not([data-ggh-canvas-processed])")
      );
      for (const button of candidateButtons) {
        button.setAttribute("data-ggh-canvas-processed", "true");
        if (!isCanvasCodeExportButton(button)) {
          continue;
        }
        const headerBar = button.parentElement;
        if (!headerBar || headerBar.querySelector(".ggb-canvas-btn")) {
          continue;
        }
        const pushBtn = createCanvasPushButton();
        pushBtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const card = button.closest(CANVAS_CONTAINER_SELECTOR) || container;
          const contentArea = card.querySelector(CANVAS_CONTENT_SELECTOR);
          if (!contentArea) return;
          const patch = buildCanvasPatch(contentArea.textContent || "");
          if (patch) {
            onInlineApply(patch);
          }
        };
        headerBar.insertBefore(pushBtn, button);
      }
    }
  }

  // src/dom/harvesterThrottle.ts
  var DEFAULT_HARVEST_DEBOUNCE_MS = 300;
  var DEFAULT_HARVEST_MAX_WAIT_MS = 1200;
  var MAX_STREAMING_DEFER_POLLS = 20;
  var STREAMING_ATTRIBUTE_FILTER = ["aria-busy", "data-is-streaming", "data-streaming", "class"];
  var HUD_ROOT_ID2 = "gemini-edge-hud-root";
  var CANVAS_SELECTOR = 'immersive-editor, code-immersive-panel, canvas-panel, [data-canvas-editor], [data-test-id*="canvas"]';
  var STREAMING_SELECTOR = '[aria-busy="true"], [data-is-streaming="true"], .streaming, .response-streaming, .loading-indicator';
  var TURN_TAGS = /* @__PURE__ */ new Set(["MODEL-RESPONSE", "MS-CHAT-TURN", "MESSAGE-CONTENT"]);
  var TRANSCRIPT_ROOT_SELECTORS = [
    "chat-window",
    "ms-chat-session",
    "ms-autoscroll-container",
    ".chat-session-content",
    "infinite-scroller",
    "main",
    '[role="main"]'
  ];
  function isNodeInsideHudRoot(node) {
    let cur = node;
    while (cur && typeof cur === "object") {
      const el = cur;
      if (el.id === HUD_ROOT_ID2 || el.getAttribute?.("id") === HUD_ROOT_ID2) return true;
      cur = el.host ?? el.parentElement ?? el.parentNode ?? null;
    }
    return false;
  }
  function isHudInternalMutation(records) {
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.every((rec) => {
      if (isNodeInsideHudRoot(rec.target)) return true;
      if (rec.type !== "childList") return false;
      const added = rec.addedNodes ? Array.from(rec.addedNodes) : [];
      const removed = rec.removedNodes ? Array.from(rec.removedNodes) : [];
      return added.length + removed.length > 0 && added.every(isNodeInsideHudRoot) && removed.every(isNodeInsideHudRoot);
    });
  }
  function resolveHarvesterObserveTarget(doc) {
    if (!doc) return null;
    if (typeof doc.querySelector === "function") {
      const canvasEl = doc.querySelector(CANVAS_SELECTOR);
      for (const selector of TRANSCRIPT_ROOT_SELECTORS) {
        const candidate = doc.querySelector(selector);
        if (!candidate || isNodeInsideHudRoot(candidate)) continue;
        if (canvasEl && typeof candidate.contains === "function" && !candidate.contains(canvasEl)) continue;
        return candidate;
      }
    }
    return doc.body || doc.documentElement || null;
  }
  function hasActiveStopButton(container) {
    if (typeof container.querySelectorAll !== "function") return false;
    for (const btn of Array.from(container.querySelectorAll("button"))) {
      const cls = btn.className || "";
      if (cls.includes("ggb-inline-btn") || cls.includes("ggb-canvas-btn") || btn.disabled) continue;
      if (typeof btn.closest === "function" && btn.closest("pre, code-block, ms-code-block")) continue;
      const label = `${btn.getAttribute?.("aria-label") || ""} ${btn.textContent || ""}`.trim().toLowerCase();
      const testId = (btn.getAttribute?.("data-test-id") || "").toLowerCase();
      if (label === "stop" || /\bstop\b.*(?:generat|stream|respons)/.test(label) || cls.includes("stop-button") || testId.includes("stop")) {
        return true;
      }
    }
    return false;
  }
  function isElementActivelyStreaming(el) {
    for (let depth = 0, cur = el; depth < 12 && cur; depth += 1, cur = cur.parentElement) {
      const tag = (cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") break;
      if (cur.getAttribute?.("aria-busy") === "true" || cur.getAttribute?.("data-is-streaming") === "true" || cur.getAttribute?.("data-streaming") === "true") {
        return true;
      }
      const classes = String(cur.className || "").split(/\s+/);
      if (classes.some((c) => c === "streaming" || c === "response-streaming" || c === "is-streaming")) return true;
      const isTurn = TURN_TAGS.has(tag) || classes.includes("response-container") || classes.includes("model-response") || cur.getAttribute?.("data-turn-role") != null || cur.getAttribute?.("data-message-author-role") != null;
      if (isTurn && (cur.querySelector?.(STREAMING_SELECTOR) || hasActiveStopButton(cur))) return true;
    }
    return false;
  }
  function createDebouncedScheduler(fn, delayMs = DEFAULT_HARVEST_DEBOUNCE_MS, maxWaitMs = DEFAULT_HARVEST_MAX_WAIT_MS) {
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : DEFAULT_HARVEST_DEBOUNCE_MS;
    let isRunning = false;
    if (safeDelay === 0) {
      const runSync = () => {
        if (isRunning) return;
        isRunning = true;
        try {
          fn();
        } finally {
          isRunning = false;
        }
      };
      return { schedule: runSync, flush: runSync, cancel() {
      } };
    }
    let timerId = null;
    let firstAt = null;
    const clear = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };
    const invoke = () => {
      clear();
      firstAt = null;
      fn();
    };
    return {
      schedule() {
        clear();
        const now = Date.now();
        if (firstAt === null) firstAt = now;
        const wait = maxWaitMs > safeDelay ? Math.max(0, Math.min(safeDelay, maxWaitMs - (now - firstAt))) : safeDelay;
        if (wait === 0) return invoke();
        timerId = setTimeout(invoke, wait);
      },
      flush: invoke,
      cancel() {
        clear();
        firstAt = null;
      }
    };
  }
  function attachRootContainerWatcher(observedRoot, doc, onRootChange) {
    if (typeof MutationObserver !== "function" || !observedRoot || !doc) return null;
    const targets = [];
    const parent = observedRoot.parentElement;
    if (parent && parent !== doc.documentElement && !isNodeInsideHudRoot(parent)) {
      targets.push(parent);
    }
    if (doc.body && doc.body !== observedRoot && !targets.includes(doc.body) && !isNodeInsideHudRoot(doc.body)) {
      targets.push(doc.body);
    }
    if (targets.length === 0) return null;
    const watcher = new MutationObserver((records) => {
      if (isHudInternalMutation(records)) return;
      onRootChange();
    });
    for (const target of targets) {
      watcher.observe(target, { childList: true, subtree: false });
    }
    return watcher;
  }

  // src/dom/harvesterGuards.ts
  var REPAIR_PROMPT_HEADER_MARKER = "#solve Linter & Preflight Repair Prompt";
  var CI_FAILURE_PROMPT_HEADER_MARKER = "#solve CI Workflow Failure Repair Prompt";
  var USER_AUTHORED_SELECTOR = [
    "user-query",
    "user-query-content",
    '[data-message-author-role="user"]',
    ".user-query-bubble-with-background",
    ".query-text",
    ".user-prompt-container",
    '[data-turn-role="user"]',
    '[data-turn-role="User"]',
    ".chat-turn-container.user",
    'ms-prompt-chunk[data-role="user"]'
  ].join(", ");
  var TURN_CONTAINER_SELECTOR = [
    "user-query",
    "ms-chat-turn",
    "model-response",
    "message-content",
    ".chat-turn-container",
    ".user-prompt-container",
    "[data-message-author-role]",
    "[data-turn-role]",
    "article"
  ].join(", ");
  function isUserAuthoredElement(el) {
    if (typeof el.closest === "function" && el.closest(USER_AUTHORED_SELECTOR)) {
      return true;
    }
    let current = el;
    for (let depth = 0; depth < 8 && current; depth += 1) {
      if (typeof current.getAttribute === "function") {
        const turnRole = current.getAttribute("data-turn-role")?.toLowerCase();
        const authorRole = current.getAttribute("data-message-author-role")?.toLowerCase();
        if (turnRole === "user" || authorRole === "user") {
          return true;
        }
      }
      current = current.parentElement;
    }
    return false;
  }
  function isInsideRepairPromptContainer(el) {
    let current = el;
    while (current) {
      const tag = (current.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") break;
      if (typeof current.matches === "function" && current.matches(TURN_CONTAINER_SELECTOR)) {
        const trimmed = (current.textContent || "").trimStart();
        if (trimmed.startsWith(REPAIR_PROMPT_HEADER_MARKER) || trimmed.startsWith(CI_FAILURE_PROMPT_HEADER_MARKER)) {
          return true;
        }
      }
      current = current.parentElement;
    }
    return false;
  }
  function matchesCanonicalExampleEntry(op) {
    const canonical = CANONICAL_V2_PATCH_EXAMPLE.patches.find(
      (entry) => entry.path === op.path && entry.action === op.action
    );
    if (!canonical) return false;
    if (op.action === "modify") {
      const canonicalSearch = canonical.blocks?.[0]?.search;
      return Boolean(
        canonicalSearch && Array.isArray(op.blocks) && op.blocks.length > 0 && op.blocks.every((block) => block.search === canonicalSearch)
      );
    }
    if (op.action === "create") {
      return op.fullContent === canonical.fullContent;
    }
    return op.action === "delete";
  }
  function isCanonicalExamplePatchPayload(payload) {
    if (!payload || !Array.isArray(payload.patches) || payload.patches.length === 0) {
      return false;
    }
    const canonicalPaths = CANONICAL_V2_PATCH_EXAMPLE.patches.map((entry) => entry.path);
    const payloadPaths = new Set(payload.patches.map((entry) => (entry.path || "").trim()));
    if (canonicalPaths.every((canonicalPath) => payloadPaths.has(canonicalPath))) {
      return true;
    }
    return payload.patches.every(matchesCanonicalExampleEntry);
  }
  function resolveCodeBlockScope(pre) {
    const closestBlock = pre.closest("code-block, ms-code-block");
    if (closestBlock) return closestBlock;
    const parent = pre.parentElement;
    if (parent && typeof parent.querySelectorAll === "function") {
      const codeBlocksInParent = parent.querySelectorAll("pre, code-block, ms-code-block");
      if (codeBlocksInParent.length <= 1) {
        return parent;
      }
    }
    return pre;
  }
  function queryInlineButtons(roots) {
    let hasApplyBtn = false;
    let hasCheckBtn = false;
    for (const root of roots) {
      if (!root || typeof root.querySelector !== "function") continue;
      if (!hasApplyBtn && root.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")) {
        hasApplyBtn = true;
      }
      if (!hasCheckBtn && root.querySelector(".ggb-inline-check-btn")) {
        hasCheckBtn = true;
      }
      if (hasApplyBtn && hasCheckBtn) break;
    }
    return { hasApplyBtn, hasCheckBtn };
  }
  function removeInlineButtonsFromRoots(roots) {
    const seen = /* @__PURE__ */ new Set();
    for (const root of roots) {
      if (!root || typeof root.querySelectorAll !== "function") continue;
      const buttons = Array.from(root.querySelectorAll(".ggb-inline-btn"));
      for (const btn of buttons) {
        if (seen.has(btn)) continue;
        seen.add(btn);
        if (typeof btn.remove === "function") {
          btn.remove();
        } else if (btn.parentElement && typeof btn.parentElement.removeChild === "function") {
          btn.parentElement.removeChild(btn);
        } else if (btn.parentElement && Array.isArray(btn.parentElement.children)) {
          const list = btn.parentElement.children;
          const idx = list.indexOf(btn);
          if (idx !== -1) list.splice(idx, 1);
        }
      }
    }
  }
  function findCopyButton(roots) {
    for (const root of roots) {
      if (!root || typeof root.querySelector !== "function") continue;
      const bySelector = root.querySelector(
        'button[aria-label*="Copy"], button[aria-label*="copy"], button[aria-label*="Kopieren"], button[aria-label*="kopieren"], button[data-test-id*="copy"], button.copy-button, copy-button'
      );
      if (bySelector && !(bySelector.className || "").includes("ggb-inline-btn")) {
        return bySelector;
      }
      const allButtons = Array.from(root.querySelectorAll("button"));
      for (const btn of allButtons) {
        const cls = btn.className || "";
        if (cls.includes("ggb-inline-btn") || cls.includes("ggb-canvas-btn")) {
          continue;
        }
        const label = (btn.getAttribute("aria-label") || btn.textContent || "").toLowerCase();
        if (label.includes("copy") || label.includes("kopier")) {
          return btn;
        }
      }
    }
    return null;
  }
  function findCodeHeader(roots, pre, codeEl) {
    for (const root of roots) {
      if (!root || typeof root.querySelectorAll !== "function") continue;
      const candidates = Array.from(
        root.querySelectorAll('.code-block-decoration, .code-header, [class*="header"], header')
      );
      for (const el of candidates) {
        if (el === pre || el === codeEl || el === codeEl.parentElement) continue;
        if (typeof el.contains === "function" && el.contains(codeEl)) continue;
        return el;
      }
    }
    return null;
  }
  function createInlineCheckButton() {
    const checkBtn = document.createElement("button");
    checkBtn.className = "ggb-inline-btn ggb-inline-check-btn";
    checkBtn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 10px !important;
    background: linear-gradient(135deg, #334155, #1e293b) !important;
    color: #e2e8f0 !important;
    border: 1px solid #475569 !important;
    border-radius: 8px !important;
    font-family: ui-sans-serif, system-ui, sans-serif !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    box-shadow: 0 2px 8px rgba(0,0,0,0.35) !important;
    margin: 6px 0 6px 6px !important;
    z-index: 2147483647 !important;
    user-select: none !important;
    transition: all 0.2s ease !important;
  `;
    checkBtn.textContent = "\u{1F50D} Check Patch";
    checkBtn.title = "Check this patch only (dry-run, no commit). Does not include other queued changes.";
    return checkBtn;
  }
  function createInlineApplyButton(mode) {
    const btn = document.createElement("button");
    btn.className = "ggb-inline-btn";
    btn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 12px !important;
    background: linear-gradient(135deg, #0284c7, #0369a1) !important;
    color: #ffffff !important;
    border: 1px solid #38bdf8 !important;
    border-radius: 8px !important;
    font-family: ui-sans-serif, system-ui, sans-serif !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    box-shadow: 0 2px 8px rgba(0,0,0,0.35) !important;
    margin: 6px !important;
    z-index: 2147483647 !important;
    user-select: none !important;
    transition: all 0.2s ease !important;
  `;
    btn.textContent = mode === "v2_json" ? "\u26A1 Push Patch (/api/patch)" : "\u{1F680} Push via Bridge";
    return btn;
  }
  function attachInlineButtonsToBlock(options) {
    const { pre, codeEl, searchRoots, applyBtn, checkBtn, allowAbsoluteFallback = true } = options;
    if (!applyBtn && !checkBtn) return false;
    const copyBtn = findCopyButton(searchRoots);
    if (copyBtn && copyBtn.parentElement) {
      const parent = copyBtn.parentElement;
      if (applyBtn && !parent.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")) {
        parent.insertBefore(applyBtn, copyBtn);
      }
      if (checkBtn && !parent.querySelector(".ggb-inline-check-btn")) {
        const refNode = parent.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)") || copyBtn;
        parent.insertBefore(checkBtn, refNode);
      }
      return true;
    }
    const codeHeader = findCodeHeader(searchRoots, pre, codeEl);
    if (codeHeader) {
      if (applyBtn && !codeHeader.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")) {
        codeHeader.appendChild(applyBtn);
      }
      if (checkBtn && !codeHeader.querySelector(".ggb-inline-check-btn")) {
        codeHeader.appendChild(checkBtn);
      }
      return true;
    }
    if (!allowAbsoluteFallback) return false;
    pre.style.position = "relative";
    if (applyBtn) {
      applyBtn.style.position = "absolute";
      applyBtn.style.top = "8px";
      applyBtn.style.right = "190px";
      pre.appendChild(applyBtn);
    }
    if (checkBtn) {
      checkBtn.style.position = "absolute";
      checkBtn.style.top = "8px";
      checkBtn.style.right = "8px";
      pre.appendChild(checkBtn);
    }
    return true;
  }

  // src/dom/harvesterBlockProcessor.ts
  function readCodeBlock(pre) {
    const codeEl = (pre.shadowRoot || pre).querySelector("code") || pre.querySelector("code") || pre;
    const rawText = codeEl.textContent || "";
    const codeText = rawText.trim().length === 0 ? "" : rawText.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
    return { codeEl, codeText };
  }
  function getSearchRoots(pre, scope) {
    return [pre.shadowRoot, scope.shadowRoot, scope, pre];
  }
  function buildPatchFromCode(pre, codeText) {
    const v2Payload = parseV2PatchPayloadFromCode(codeText);
    if (v2Payload) {
      if (isCanonicalExamplePatchPayload(v2Payload)) return null;
      return {
        id: createStablePatchId("v2_json", v2Payload),
        mode: "v2_json",
        commitMessage: v2Payload.commitMessage,
        payload: v2Payload,
        timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString()
      };
    }
    if (!isSearchReplace(codeText) && !isUnifiedDiffBlock(codeText)) return null;
    const detectedPath = extractPathFromCode(codeText, pre);
    const converted = convertLegacyBlocksToV2Payload(codeText, detectedPath || void 0);
    if (!converted) return null;
    return {
      id: createStablePatchId("v1_search_replace", converted.payload),
      mode: "v1_search_replace",
      commitMessage: converted.payload.commitMessage,
      payload: converted.payload,
      legacyPayload: converted.legacyPayload,
      timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString()
    };
  }
  function isElementConnected(el, doc) {
    if (!el) return false;
    if (typeof el.isConnected === "boolean") return el.isConnected;
    let cur = el;
    while (cur) {
      if (cur === doc.documentElement || cur === doc.body) return true;
      cur = cur.parentElement ?? cur.parentNode ?? null;
    }
    return false;
  }
  function createHarvesterBlockProcessor({
    debounceMs,
    isManualFlush,
    scheduleScan,
    onPatchHarvested,
    onInlineApply,
    onInlineCheck
  }) {
    const processedSet = /* @__PURE__ */ new WeakSet();
    const harvestedBlocks = /* @__PURE__ */ new WeakMap();
    const inspectedBlocks = /* @__PURE__ */ new WeakMap();
    const pendingPathFills = [];
    function markElementProcessed(el) {
      processedSet.add(el);
      el.setAttribute("data-ggh-processed", "true");
    }
    function markProcessed(pre) {
      markElementProcessed(pre);
      const innerPre = (pre.shadowRoot || pre).querySelector("pre");
      if (innerPre) {
        markElementProcessed(innerPre);
      }
    }
    function buildBoundApplyButton(pre, patch, codeText) {
      const btn = createInlineApplyButton(patch.mode);
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        refreshPatchPathFromDom(patch, codeText, pre);
        onInlineApply(patch);
      };
      return btn;
    }
    function buildBoundCheckButton(pre, patch, codeText) {
      const checkBtn = createInlineCheckButton();
      checkBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        refreshPatchPathFromDom(patch, codeText, pre);
        if (typeof onInlineCheck === "function") {
          onInlineCheck(patch);
        }
      };
      return checkBtn;
    }
    function refreshPendingPathFills() {
      for (let index = pendingPathFills.length - 1; index >= 0; index -= 1) {
        const pending = pendingPathFills[index];
        if (!canInheritPathFromHeading(pending.patch) || pending.element.isConnected === false) {
          pendingPathFills.splice(index, 1);
          continue;
        }
        if (fillMissingPatchPaths(pending.patch, extractPathFromCode(pending.codeText, pending.element))) {
          pendingPathFills.splice(index, 1);
        }
      }
    }
    function reattachMissingInlineButtons(queryRoot) {
      const processed = queryRoot.querySelectorAll(
        'code-block[data-ggh-processed="true"], ms-code-block[data-ggh-processed="true"], pre[data-ggh-processed="true"]'
      );
      processed.forEach((el) => {
        if (el.tagName.toLowerCase() === "pre" && el.closest("code-block, ms-code-block")) {
          return;
        }
        if (isUserAuthoredElement(el) || isInsideRepairPromptContainer(el)) {
          return;
        }
        const { codeEl, codeText } = readCodeBlock(el);
        const cached = harvestedBlocks.get(el);
        if (!cached && codeText.length < 15) return;
        const scope = resolveCodeBlockScope(el);
        const searchRoots = getSearchRoots(el, scope);
        if (cached && cached.codeText !== codeText) {
          removeInlineButtonsFromRoots(searchRoots);
          if (codeText.length < 15) {
            harvestedBlocks.delete(el);
            return;
          }
          const nextPatch = buildPatchFromCode(el, codeText);
          if (!nextPatch) {
            harvestedBlocks.delete(el);
            return;
          }
          harvestedBlocks.set(el, { patch: nextPatch, codeText });
          attachInlineButtonsToBlock({
            pre: el,
            codeEl,
            searchRoots,
            applyBtn: buildBoundApplyButton(el, nextPatch, codeText),
            checkBtn: buildBoundCheckButton(el, nextPatch, codeText)
          });
          if (canInheritPathFromHeading(nextPatch)) {
            pendingPathFills.push({ element: el, codeText, patch: nextPatch });
          }
          onPatchHarvested(nextPatch);
          return;
        }
        const { hasApplyBtn, hasCheckBtn } = queryInlineButtons(searchRoots);
        if (hasApplyBtn && hasCheckBtn) return;
        if (codeText.length < 15) return;
        const patch = cached?.patch ?? buildPatchFromCode(el, codeText);
        if (!patch) return;
        if (!cached) {
          harvestedBlocks.set(el, { patch, codeText });
        }
        attachInlineButtonsToBlock({
          pre: el,
          codeEl,
          searchRoots,
          applyBtn: hasApplyBtn ? null : buildBoundApplyButton(el, patch, codeText),
          checkBtn: hasCheckBtn ? null : buildBoundCheckButton(el, patch, codeText)
        });
      });
    }
    function processCodeBlock(pre) {
      if (processedSet.has(pre) || pre.getAttribute("data-ggh-processed") === "true") {
        return;
      }
      if (isUserAuthoredElement(pre) || isInsideRepairPromptContainer(pre)) {
        markProcessed(pre);
        return;
      }
      const scope = resolveCodeBlockScope(pre);
      const searchRoots = getSearchRoots(pre, scope);
      const { hasApplyBtn, hasCheckBtn } = queryInlineButtons(searchRoots);
      if (hasApplyBtn && hasCheckBtn) {
        const { codeText: existingCodeText } = readCodeBlock(pre);
        if (existingCodeText.length >= 15) {
          const existingPatch = buildPatchFromCode(pre, existingCodeText);
          if (existingPatch) {
            harvestedBlocks.set(pre, {
              patch: existingPatch,
              codeText: existingCodeText
            });
          }
        }
        markProcessed(pre);
        return;
      }
      if (hasApplyBtn && !hasCheckBtn) {
        const { codeEl: retrofitCodeEl, codeText: retrofitCodeText } = readCodeBlock(pre);
        const retrofitPatch = buildPatchFromCode(pre, retrofitCodeText);
        if (retrofitPatch) {
          harvestedBlocks.set(pre, {
            patch: retrofitPatch,
            codeText: retrofitCodeText
          });
          attachInlineButtonsToBlock({
            pre,
            codeEl: retrofitCodeEl,
            searchRoots,
            applyBtn: null,
            checkBtn: buildBoundCheckButton(pre, retrofitPatch, retrofitCodeText),
            allowAbsoluteFallback: false
          });
        }
        markProcessed(pre);
        return;
      }
      const { codeEl, codeText } = readCodeBlock(pre);
      if (codeText.length < 15) return;
      const prevInspected = inspectedBlocks.get(pre);
      if (isElementActivelyStreaming(pre)) {
        const deferCount = prevInspected?.text === codeText ? (prevInspected.deferCount ?? 0) + 1 : 1;
        inspectedBlocks.set(pre, { text: codeText, status: "deferred", deferCount });
        if (debounceMs > 0 && deferCount < MAX_STREAMING_DEFER_POLLS) {
          scheduleScan();
        }
        return;
      }
      if (prevInspected && prevInspected.text === codeText && prevInspected.status === "non_patch") {
        return;
      }
      if (debounceMs > 0 && !isManualFlush() && prevInspected && codeText.length > prevInspected.text.length) {
        inspectedBlocks.set(pre, { text: codeText, status: "deferred" });
        scheduleScan();
        return;
      }
      const harvested = buildPatchFromCode(pre, codeText);
      if (!harvested) {
        inspectedBlocks.set(pre, { text: codeText, status: "non_patch" });
        return;
      }
      inspectedBlocks.delete(pre);
      markProcessed(pre);
      harvestedBlocks.set(pre, { patch: harvested, codeText });
      attachInlineButtonsToBlock({
        pre,
        codeEl,
        searchRoots,
        applyBtn: buildBoundApplyButton(pre, harvested, codeText),
        checkBtn: buildBoundCheckButton(pre, harvested, codeText)
      });
      if (canInheritPathFromHeading(harvested)) {
        pendingPathFills.push({ element: pre, codeText, patch: harvested });
      }
      onPatchHarvested(harvested);
    }
    return {
      markElementProcessed,
      refreshPendingPathFills,
      reattachMissingInlineButtons,
      processCodeBlock
    };
  }

  // src/dom/harvester.ts
  function startDomHarvester(onPatchHarvested, onInlineApply, onInlineCheck, options) {
    const debounceMs = options?.debounceMs ?? DEFAULT_HARVEST_DEBOUNCE_MS;
    let observedRoot = null;
    let rootWatcher = null;
    let isDisconnected = false;
    let isManualFlush = false;
    const obsOptions = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...STREAMING_ATTRIBUTE_FILTER]
    };
    const processor = createHarvesterBlockProcessor({
      debounceMs,
      isManualFlush: () => isManualFlush,
      scheduleScan: () => scheduler.schedule(),
      onPatchHarvested,
      onInlineApply,
      onInlineCheck
    });
    function scanDOM() {
      if (isDisconnected || typeof document === "undefined") return;
      ensureObserveTarget();
      const queryRoot = observedRoot || document;
      processor.refreshPendingPathFills();
      processor.reattachMissingInlineButtons(queryRoot);
      const blocks = queryRoot.querySelectorAll(
        "code-block:not([data-ggh-processed]), ms-code-block:not([data-ggh-processed]), pre:not([data-ggh-processed])"
      );
      blocks.forEach((el) => {
        if (el.tagName.toLowerCase() === "pre" && el.closest("code-block, ms-code-block")) {
          processor.markElementProcessed(el);
          return;
        }
        processor.processCodeBlock(el);
      });
      processCanvasCards(onInlineApply);
    }
    const scheduler = createDebouncedScheduler(scanDOM, debounceMs);
    const observer = new MutationObserver((records) => {
      if (isDisconnected || isHudInternalMutation(records)) return;
      ensureObserveTarget();
      scheduler.schedule();
    });
    const rawDisconnect = observer.disconnect.bind(observer);
    function ensureObserveTarget() {
      if (isDisconnected || typeof document === "undefined") return;
      const nextRoot = resolveHarvesterObserveTarget(document);
      if (!nextRoot) return;
      const currentConnected = isElementConnected(observedRoot, document);
      const canRefineRoot = observedRoot === document.body || observedRoot === document.documentElement || typeof nextRoot.contains === "function" && observedRoot !== null && nextRoot.contains(observedRoot);
      if (!observedRoot || !currentConnected || observedRoot !== nextRoot && canRefineRoot) {
        if (observedRoot) rawDisconnect();
        if (rootWatcher) {
          rootWatcher.disconnect();
          rootWatcher = null;
        }
        observedRoot = nextRoot;
        observer.observe(nextRoot, obsOptions);
        if (nextRoot !== document.body && nextRoot !== document.documentElement) {
          rootWatcher = attachRootContainerWatcher(nextRoot, document, () => {
            if (isDisconnected) return;
            ensureObserveTarget();
            scheduler.schedule();
          });
        }
      }
    }
    if (typeof document !== "undefined") {
      if (document.body || document.documentElement) {
        ensureObserveTarget();
      } else {
        document.addEventListener(
          "DOMContentLoaded",
          () => {
            if (isDisconnected) return;
            ensureObserveTarget();
            scheduler.schedule();
          },
          { once: true }
        );
      }
      isManualFlush = true;
      try {
        scanDOM();
      } finally {
        isManualFlush = false;
      }
    }
    observer.disconnect = () => {
      isDisconnected = true;
      scheduler.cancel();
      if (rootWatcher) {
        rootWatcher.disconnect();
        rootWatcher = null;
      }
      rawDisconnect();
    };
    observer.rescan = () => {
      if (isDisconnected) return;
      isManualFlush = true;
      try {
        scheduler.flush();
      } finally {
        isManualFlush = false;
      }
    };
    return observer;
  }

  // src/index.ts
  var controllerInstance = null;
  var stopMountGuard = null;
  var pendingBootListener = false;
  function initGeminiEdgeHud() {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return null;
    }
    if (window.top !== window.self) {
      return null;
    }
    if (controllerInstance) {
      controllerInstance.ensureMounted?.();
      return controllerInstance;
    }
    if (!resolveHudMountParent()) {
      if (!pendingBootListener && typeof document.addEventListener === "function") {
        pendingBootListener = true;
        document.addEventListener(
          "DOMContentLoaded",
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
      console.log(`[Gemini Edge HUD] Initializing (script v${runningVersion || "unknown"}) with config:`, {
        workerUrl: cfg.workerUrl,
        repo: cfg.repo,
        branch: cfg.branch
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
          controllerInstance?.handleCheckPatch?.(patch);
        }
      );
      stopMountGuard?.();
      stopMountGuard = startHudMountGuard({
        getHost: () => controllerInstance?.getHostElement?.() ?? null,
        ensureMounted: () => controllerInstance?.ensureMounted?.() ?? false,
        onRouteSettled: () => {
          harvesterObserver.rescan?.();
          controllerInstance?.checkRepoMismatch?.();
        }
      });
    } catch (error) {
      reportHudInitFailure(error);
      return null;
    }
    console.log(`\u26A1 [Gemini Edge HUD] Successfully mounted v${runningVersion || "unknown"} in Shadow DOM.`);
    return controllerInstance;
  }
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => initGeminiEdgeHud());
    } else {
      initGeminiEdgeHud();
    }
  }
})();
