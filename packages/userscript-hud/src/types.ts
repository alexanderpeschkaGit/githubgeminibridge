export * from '../../../shared/types';
export { estimateMixTokens, clampPlatformTotalChars } from '../../../shared/platformLimits';
import type {
  CiPrettierMode,
  GeminiPatchPayload,
  CommitRequest,
  LinterError,
  MixPart,
  MixTopSizeDrivers,
  PatchFileContext,
  PatchFileDiffSummary,
  WorkerHistoryMode,
} from '../../../shared/types';

export interface HudConfig {
  workerUrl: string;
  workerSecret: string;
  owner: string;
  repo: string;
  branch: string;
  targetBranch?: string;
  includePaths: string[];
  onlyIncludePaths: boolean;
  includeFiles: string[];
  onlyIncludeFiles: boolean;
  includeFilesRelated?: boolean;
  persistToGitHub: boolean;
  maxChunkChars: number;
  maxTotalChars?: number;
  includeRecentCommits: boolean;
  onlyLastCommits: boolean;
  lastCommitsCount: number;
  includeDiffs: boolean;
  includeRelatedFiles: boolean;
  disableRepomixIgnore: boolean;
  disableRepomixIgnoreCf: boolean;
  ciRunCheck?: boolean;
  ciRunTest?: boolean;
  ciPrettierMode?: CiPrettierMode;
  ciRunBuild?: boolean;
  ciRunAudit?: boolean;
  ciPrettierPlugins?: boolean;
  ciAutoTriggerOnCommit?: boolean;
  ciChecksExpanded?: boolean;
  deployMonitorExpanded?: boolean;
  undoMode?: WorkerHistoryMode;
}

export interface HarvestedPatch {
  id: string;
  mode: 'v2_json' | 'v1_search_replace';
  commitMessage: string;
  payload: GeminiPatchPayload;
  legacyPayload?: CommitRequest;
  timestamp: string;
  reviewStatus?: 'active' | 'revision-pending' | 'superseded';
}

export type HudStatus =
  | 'IDLE'
  | 'MIXING'
  | 'PATCHING'
  | 'COMMITTED'
  | 'MERGE_PENDING'
  | 'PREFLIGHT_FAILED'
  | 'GIT_CONFLICT'
  | 'ERROR';

export interface HudState {
  /** Source branch OID returned by /api/mix; never overwritten by target-only commits. */
  headOid: string;
  targetHeadOid: string;
  targetHeadBranch: string;
  lastMixStats: {
    fileCount: number;
    estimatedTokens: number;
    charCount?: number;
    contextBudgetChars?: number;
    topSizeDrivers?: MixTopSizeDrivers;
    recentCommitsCount?: number;
    volatileFilesCount?: number;
    changedFileCount?: number;
    changedFilesCapped?: boolean;
    relatedFileCount?: number;
    diffFileCount?: number;
    diffChars?: number;
    diffTruncated?: boolean;
  } | null;
  status: HudStatus;
  statusMessage: string;
  retryCount: number;
  lastErrors: LinterError[];
  lastFileContexts?: PatchFileContext[];
  lastRepairMeta?: {
    commitMessage?: string;
    targetFiles?: string[];
    evaluatedBranch?: string;
    evaluatedHeadOid?: string;
    likelyWrongRepoOrBranch?: boolean;
    missingModifyCount?: number;
  };
  repairPromptInserted?: boolean;
  nextBatchPromptInserted?: boolean;
  lastCheckDiffs?: PatchFileDiffSummary[];
  lastCheckedPayload?: GeminiPatchPayload | null;
  lastCheckScopeLabel?: 'focused' | 'batch';
  lastCheckFocusedPatchId?: string;
  expandedDiffKey?: string | null;
  itemDiffViewMode?: 'diff' | 'json';
  batchDiffViewMode?: 'diff' | 'json';
  checkDiffViewMode?: 'diff' | 'json';
  checkDiffExpanded?: boolean;
  harvestedPatches: HarvestedPatch[];
  continuationQueue: MixPart[];
}

// Tampermonkey & Trusted Types Ambient Declarations
declare global {
  interface Window {
    trustedTypes?: {
      createPolicy: (
        name: string,
        rules: {
          createHTML?: (s: string) => string;
          createScript?: (s: string) => string;
          createScriptURL?: (s: string) => string;
        },
      ) => {
        createHTML: (s: string) => string;
      };
      defaultPolicy?: {
        createHTML: (s: string) => string;
      };
    };
  }

  function GM_getValue<T = string>(key: string, defaultValue?: T): T;
  function GM_setValue<T = string>(key: string, value: T): void;
  function GM_notification(options: { title?: string; text: string; timeout?: number }): void;
  function GM_addStyle(css: string): HTMLStyleElement;
  const GM_info: { script?: { name?: string; version?: string; versionString?: string } } | undefined;

  interface GMXmlHttpRequestHeaders {
    [key: string]: string;
  }

  interface GMXmlHttpRequestResponse {
    status: number;
    statusText: string;
    responseText: string;
    responseHeaders: string;
  }

  interface GMXmlHttpRequestOptions {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';
    url: string;
    headers?: GMXmlHttpRequestHeaders;
    data?: string;
    timeout?: number;
    onload?: (response: GMXmlHttpRequestResponse) => void;
    onerror?: (error: any) => void;
    ontimeout?: () => void;
  }

  function GM_xmlhttpRequest(options: GMXmlHttpRequestOptions): any;

  namespace GM {
    function xmlHttpRequest(options: GMXmlHttpRequestOptions): Promise<GMXmlHttpRequestResponse>;
  }
}
