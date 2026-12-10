import type { HudConfig } from "../types";
import {
  formatFullRepoName,
  getStoredValue,
  sanitizeNoGithubPat,
  sanitizeRepo,
  setStoredValue,
} from "./storage";
import { loadRepoHistory, type RepoHistoryEntry } from "./repoHistory";

export const CONVO_REPO_MAP_KEY = "convo_repo_map_v1";

const MAX_CONVO_BINDINGS = 100;
const CONVO_BINDING_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DOM_CHARS = 120_000;
const MIN_BARE_REPO_LEN = 6;

export type RepoDetectionSource =
  | "conversation_binding"
  | "bridge_signature"
  | "known_repo_mention"
  | "github_url";

export interface DetectedChatRepo {
  repo: string;
  source: RepoDetectionSource;
  confidence: "high" | "medium";
  score: number;
  matches: number;
}
export interface RepoMismatchResult {
  hasMismatch: boolean;
  convoKey: string;
  hudRepo: string;
  detected: DetectedChatRepo | null;
}
export interface ExtractRepoCandidatesOptions {
  knownOwner?: string;
  repoHistory?: Array<Pick<RepoHistoryEntry, "owner" | "repo">>;
}
export interface DetectChatRepoOptions extends ExtractRepoCandidatesOptions {
  href?: string;
  domRoot?: ParentNode | null;
  text?: string;
  nowMs?: number;
  maxChars?: number;
}
interface StoredConvoBinding {
  repo: string;
  updatedAt: number;
}
interface CandidateBucket {
  repo: string;
  source: RepoDetectionSource;
  score: number;
  matches: number;
  lastIndex: number;
}
interface ElementLike {
  id?: string;
  tagName?: string;
  className?: string;
  nodeType?: number;
  nodeValue?: string | null;
  textContent?: string | null;
  parentNode?: ElementLike | null;
  childNodes?: ArrayLike<unknown>;
  children?: ArrayLike<unknown>;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<ElementLike>;
}

const SLUG_RE = "([A-Za-z0-9][A-Za-z0-9-]{0,38}\\/[A-Za-z0-9._-]{1,100})";
const SOURCE_RANK: Record<RepoDetectionSource, number> = {
  conversation_binding: 4,
  bridge_signature: 3,
  known_repo_mention: 2,
  github_url: 1,
};
const NON_REPO_GITHUB_OWNERS = new Set([
  "settings",
  "features",
  "orgs",
  "topics",
  "login",
  "marketplace",
  "sponsors",
  "explore",
  "search",
  "issues",
  "pulls",
  "notifications",
  "pricing",
  "about",
  "security",
  "docs",
  "enterprise",
  "apps",
  "collections",
  "events",
  "trending",
  "new",
  "signup",
  "join",
  "contact",
  "site",
  "solutions",
  "resources",
  "team",
  "mobile",
  "codespaces",
  "copilot",
  "actions",
  "packages",
  "discussions",
  "users",
  "organizations",
  "repositories",
  "account",
  "sessions",
  "logout",
]);
const PLACEHOLDER_REPO_SLUGS = new Set([
  "owner/repo",
  "your-owner/your-repo",
  "username/reponame",
  "user/repo",
  "org/repo",
  "my-org/my-repo",
  "example/repo",
  "foo/bar",
]);
const REJECTED_CONVO_SEGMENTS = new Set(["new", "new_chat", "create"]);
const EXCLUDED_TAG_NAMES = new Set([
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
  "MS-CONSOLE-PANEL",
]);
const EXCLUDED_CLASS_NAMES = new Set([
  "monaco-editor",
  "cm-editor",
  "code-block",
  "code-container",
]);
const SPECIFIC_CONVERSATION_SELECTOR = [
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
  "ms-system-instructions",
].join(", ");
const FALLBACK_CONVERSATION_SELECTOR = "main";

function normalizeCandidateSlug(raw: string): string {
  const cleaned = sanitizeRepo(raw || "").replace(/[.,;:!?)\]>'"`]+$/, "");
  const parts = cleaned.split("/");
  if (parts.length !== 2) return "";
  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) return "";
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === "." || repo === "..")
    return "";
  const full = `${owner}/${repo}`;
  if (
    NON_REPO_GITHUB_OWNERS.has(owner.toLowerCase()) ||
    PLACEHOLDER_REPO_SLUGS.has(full.toLowerCase())
  )
    return "";
  return full;
}

export function extractStableConversationKey(href?: string): string {
  const raw =
    href !== undefined
      ? href
      : typeof window !== "undefined"
        ? window.location?.href || ""
        : "";
  if (!raw) return "";
  let url: URL;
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
    if (appM && !REJECTED_CONVO_SEGMENTS.has(appM[1].toLowerCase()))
      return `gemini:app:${appM[1]}`;
    const gemM = path.match(/^(?:\/u\/\d+)?\/gem\/([^/?#]+)\/([^/?#]+)$/);
    if (gemM && !REJECTED_CONVO_SEGMENTS.has(gemM[2].toLowerCase()))
      return `gemini:gem:${gemM[1]}:${gemM[2]}`;
    return "";
  }

  if (host === "aistudio.google.com" || host.endsWith(".aistudio.google.com")) {
    const promptM = path.match(/^(?:\/app)?\/prompts\/([^/?#]+)$/);
    if (promptM && !REJECTED_CONVO_SEGMENTS.has(promptM[1].toLowerCase()))
      return `aistudio:prompts:${promptM[1]}`;
    const driveM = path.match(/^\/apps\/drive\/([^/?#]+)$/);
    if (driveM && !REJECTED_CONVO_SEGMENTS.has(driveM[1].toLowerCase()))
      return `aistudio:apps:drive:${driveM[1]}`;
    const appM = path.match(/^\/apps\/([^/?#]+)$/);
    if (
      appM &&
      appM[1].toLowerCase() !== "drive" &&
      !REJECTED_CONVO_SEGMENTS.has(appM[1].toLowerCase())
    ) {
      return `aistudio:apps:${appM[1]}`;
    }
  }
  return "";
}

function loadConvoRepoMap(nowMs: number): Record<string, StoredConvoBinding> {
  const raw = getStoredValue(CONVO_REPO_MAP_KEY, "");
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<
      string,
      Partial<StoredConvoBinding>
    > | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const valid: Record<string, StoredConvoBinding> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (!key || !entry || typeof entry !== "object") continue;
      if (typeof entry.repo !== "string" || typeof entry.updatedAt !== "number")
        continue;
      if (
        !Number.isFinite(entry.updatedAt) ||
        nowMs - entry.updatedAt > CONVO_BINDING_TTL_MS
      )
        continue;
      const slug = normalizeCandidateSlug(entry.repo);
      if (slug) valid[key] = { repo: slug, updatedAt: entry.updatedAt };
    }
    return valid;
  } catch {
    return {};
  }
}

export function getConversationRepo(
  convoKey?: string,
  nowMs = Date.now(),
): string {
  const key = (
    convoKey !== undefined ? convoKey : extractStableConversationKey()
  ).trim();
  return key ? loadConvoRepoMap(nowMs)[key]?.repo || "" : "";
}

export function recordConversationRepo(
  repoFullName: string,
  owner?: string,
  convoKey?: string,
  nowMs = Date.now(),
): void {
  sanitizeNoGithubPat(repoFullName || "", "repo");
  sanitizeNoGithubPat(owner || "", "owner");
  const key = (
    convoKey !== undefined ? convoKey : extractStableConversationKey()
  ).trim();
  if (!key) return;
  const slug = normalizeCandidateSlug(formatFullRepoName(repoFullName, owner));
  if (!slug) return;

  const map = loadConvoRepoMap(nowMs);
  map[key] = { repo: slug, updatedAt: nowMs };
  const bounded: Record<string, StoredConvoBinding> = {};
  for (const [k, v] of Object.entries(map)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_CONVO_BINDINGS)) {
    bounded[k] = v;
  }
  setStoredValue(CONVO_REPO_MAP_KEY, JSON.stringify(bounded));
}

function overlapsSpan(
  spans: Array<[number, number]>,
  start: number,
  end: number,
): boolean {
  return spans.some(([s, e]) => start < e && end > s);
}

function addScore(
  buckets: Map<string, CandidateBucket>,
  slug: string,
  source: RepoDetectionSource,
  weight: number,
  index: number,
): void {
  const key = slug.toLowerCase();
  const cur = buckets.get(key);
  if (!cur) {
    buckets.set(key, {
      repo: slug,
      source,
      score: weight,
      matches: 1,
      lastIndex: index,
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

function stripFencedCodeBlocks(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(
      /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\1[ \t]*(?=\n|$)/g,
      "\n",
    )
    .replace(/(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*$/, "\n");
}

interface KnownRepoSet {
  primaryOwner: string;
  knownOwners: Set<string>;
  knownFullRepos: Map<string, string>;
  bareCandidates: Map<string, Set<string>>;
}

function collectKnownRepoSet(
  knownOwner?: string,
  repoHistory?: Array<Pick<RepoHistoryEntry, "owner" | "repo">>,
): KnownRepoSet {
  const knownOwners = new Set<string>();
  const knownFullRepos = new Map<string, string>();
  const bareCandidates = new Map<string, Set<string>>();
  const primaryOwner = (knownOwner || "").trim().toLowerCase();
  if (primaryOwner) knownOwners.add(primaryOwner);

  for (const entry of repoHistory || []) {
    const full = normalizeCandidateSlug(
      formatFullRepoName(entry.repo, entry.owner),
    );
    if (!full) continue;
    const [o, r] = full.split("/");
    knownOwners.add(o.toLowerCase());
    knownFullRepos.set(full.toLowerCase(), full);
    if (r.length >= MIN_BARE_REPO_LEN) {
      const k = r.toLowerCase();
      bareCandidates.set(
        k,
        (bareCandidates.get(k) || new Set<string>()).add(full),
      );
    }
  }
  return { primaryOwner, knownOwners, knownFullRepos, bareCandidates };
}

export function extractRepoCandidatesFromText(
  text: string,
  options?: ExtractRepoCandidatesOptions,
): DetectedChatRepo[] {
  const scanText = stripFencedCodeBlocks(text);
  if (!scanText.trim()) return [];
  const buckets = new Map<string, CandidateBucket>();
  const claimed: Array<[number, number]> = [];
  const recordMatch = (
    rawSlug: string,
    idx: number,
    fullMatch: string,
    source: RepoDetectionSource,
    weight: number,
    target: Map<string, CandidateBucket>,
    resolve?: (slug: string) => string | null,
  ): void => {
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

  // Tier 2: Bridge-generated signatures (+10/match)
  const tier2Regexes = [
    new RegExp(`\\btargeting\\s+${SLUG_RE}@[^\\s)\\],;]+`, "gi"),
    new RegExp(`\\brepository\\s+["'\`]${SLUG_RE}["'\`]`, "gi"),
    new RegExp(`\\[RepoMix\\s+Continuation:[^\\]]*\\bfor\\s+${SLUG_RE}`, "gi"),
    new RegExp(
      `(?:^|[\\s(*_>-])(?:Repository|Repo)\\*{0,2}\\s*:\\s*\\*{0,2}["'\`]?${SLUG_RE}["'\`]?`,
      "gim",
    ),
    new RegExp(`<repository\\b[^>]*\\brepo=["']${SLUG_RE}["'][^>]*>`, "gi"),
    new RegExp(
      `<repository_summary\\b[^>]*\\brepo=["']${SLUG_RE}["'][^>]*>`,
      "gi",
    ),
  ];
  for (const re of tier2Regexes) {
    for (let m = re.exec(scanText); m !== null; m = re.exec(scanText))
      recordMatch(m[1], m.index, m[0], "bridge_signature", 10, buckets);
  }

  // Tier 3: Known-owner & repo-history mentions (+6 owner/repo, +3 bare history repo >= 6 chars)
  const { primaryOwner, knownOwners, knownFullRepos, bareCandidates } =
    collectKnownRepoSet(options?.knownOwner, options?.repoHistory);

  const ghUrlRegex = new RegExp(
    `(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/${SLUG_RE}(?=$|[\\s/?#"'\\x60),.;:\\]>])`,
    "gi",
  );
  if (knownOwners.size > 0 || knownFullRepos.size > 0) {
    const resolveKnown = (slug: string) => {
      const [o] = slug.split("/");
      const lf = slug.toLowerCase();
      return knownOwners.has(o.toLowerCase()) || knownFullRepos.has(lf)
        ? knownFullRepos.get(lf) || slug
        : null;
    };
    const bareOwnerRepoRe = new RegExp(
      `(?<![A-Za-z0-9._/-])${SLUG_RE}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_-])`,
      "gi",
    );
    for (const re of [new RegExp(ghUrlRegex.source, "gi"), bareOwnerRepoRe]) {
      for (let m = re.exec(scanText); m !== null; m = re.exec(scanText))
        recordMatch(
          m[1],
          m.index,
          m[0],
          "known_repo_mention",
          6,
          buckets,
          resolveKnown,
        );
    }
    for (const [bareLower, fullSet] of bareCandidates.entries()) {
      const resolved =
        fullSet.size === 1
          ? Array.from(fullSet)[0]
          : primaryOwner
            ? Array.from(fullSet).find((f) =>
                f.toLowerCase().startsWith(`${primaryOwner}/`),
              ) || ""
            : "";
      if (!resolved) continue;
      const escaped = bareLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const bareRe = new RegExp(
        `(?<![A-Za-z0-9._/-])${escaped}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_-])`,
        "gi",
      );
      for (
        let m = bareRe.exec(scanText);
        m !== null;
        m = bareRe.exec(scanText)
      ) {
        const start = m.index;
        const end = start + m[0].length;
        if (overlapsSpan(claimed, start, end)) continue;
        claimed.push([start, end]);
        addScore(buckets, resolved, "known_repo_mention", 3, start);
      }
    }
  }

  // Tier 4: Repeated third-party github.com/<owner>/<repo> URLs (+2/match, >= 2 mentions, only if no Tier 2–3 winner)
  if (buckets.size === 0) {
    const urlBuckets = new Map<string, CandidateBucket>();
    for (
      let m = ghUrlRegex.exec(scanText);
      m !== null;
      m = ghUrlRegex.exec(scanText)
    ) {
      const slug = normalizeCandidateSlug(m[1]);
      if (!slug) continue;
      const start = m.index + m[0].indexOf(m[1]);
      if (!overlapsSpan(claimed, start, start + m[1].length))
        addScore(urlBuckets, slug, "github_url", 2, start);
    }
    for (const [k, v] of urlBuckets.entries())
      if (v.matches >= 2) buckets.set(k, v);
  }

  return Array.from(buckets.values())
    .sort(
      (a, b) =>
        b.score - a.score ||
        SOURCE_RANK[b.source] - SOURCE_RANK[a.source] ||
        b.lastIndex - a.lastIndex ||
        b.matches - a.matches,
    )
    .map((b) => ({
      repo: b.repo,
      source: b.source,
      confidence:
        b.source === "bridge_signature" || b.score >= 6 ? "high" : "medium",
      score: b.score,
      matches: b.matches,
    }));
}

function isExcludedElement(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as ElementLike;
  if (el.id === "gemini-edge-hud-root") return true;
  if (
    typeof el.tagName === "string" &&
    EXCLUDED_TAG_NAMES.has(el.tagName.toUpperCase())
  )
    return true;
  const classStr =
    `${typeof el.className === "string" ? el.className : ""} ${typeof el.getAttribute === "function" ? el.getAttribute("class") || "" : ""}`.trim();
  if (
    classStr &&
    classStr
      .split(/\s+/)
      .some((cls) => EXCLUDED_CLASS_NAMES.has(cls.toLowerCase()))
  )
    return true;
  if (typeof el.getAttribute === "function") {
    const role = (el.getAttribute("role") || "").trim().toLowerCase();
    if (role === "navigation" || role === "code" || role === "textbox")
      return true;
    const contentEditable = (el.getAttribute("contenteditable") || "")
      .trim()
      .toLowerCase();
    if (contentEditable === "true" || contentEditable === "plaintext-only")
      return true;
    if ((el.getAttribute("aria-label") || "").toLowerCase().includes("sidebar"))
      return true;
  }
  return false;
}

function appendText(
  raw: string,
  chunks: string[],
  state: { len: number; max: number },
): void {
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

function collectNodeText(
  node: unknown,
  chunks: string[],
  state: { len: number; max: number },
): void {
  if (!node || state.len >= state.max) return;
  if (typeof node === "string") {
    appendText(node, chunks, state);
    return;
  }
  const el = node as ElementLike;
  if (el.nodeType === 3) {
    if (el.nodeValue) appendText(el.nodeValue, chunks, state);
    return;
  }
  if (isExcludedElement(el)) return;
  const kids = el.childNodes?.length
    ? el.childNodes
    : el.children?.length
      ? el.children
      : null;
  if (kids) {
    if (typeof el.nodeType !== "number" && el.textContent)
      appendText(el.textContent, chunks, state);
    for (let i = 0; i < kids.length && state.len < state.max; i++)
      collectNodeText(kids[i], chunks, state);
    return;
  }
  if (el.textContent) appendText(el.textContent, chunks, state);
}

export function collectConversationTextFromDom(
  root?: ParentNode | null,
  maxChars = DEFAULT_MAX_DOM_CHARS,
): string {
  const safeMax =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : DEFAULT_MAX_DOM_CHARS;
  const searchRoot = (root ??
    (typeof document !== "undefined"
      ? document.body || document.documentElement
      : null)) as ElementLike | null;
  if (!searchRoot) return "";
  const chunks: string[] = [];
  const state = { len: 0, max: safeMax };

  const filterValid = (nodes: ElementLike[]): ElementLike[] =>
    nodes.filter((el) => {
      for (
        let cur: ElementLike | null | undefined = el;
        cur;
        cur = cur === searchRoot ? null : cur.parentNode
      ) {
        if (isExcludedElement(cur)) return false;
      }
      return true;
    });

  let valid: ElementLike[] = [];
  if (typeof searchRoot.querySelectorAll === "function") {
    valid = filterValid(
      Array.from(searchRoot.querySelectorAll(SPECIFIC_CONVERSATION_SELECTOR)),
    );
    if (valid.length === 0) {
      valid = filterValid(
        Array.from(searchRoot.querySelectorAll(FALLBACK_CONVERSATION_SELECTOR)),
      );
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
      if (!nested && state.len < state.max)
        collectNodeText(container, chunks, state);
    }
    return chunks.join("");
  }
  collectNodeText(searchRoot, chunks, state);
  return chunks.join("");
}

function reposMatch(a: string, b: string): boolean {
  const la = a.trim().toLowerCase(),
    lb = b.trim().toLowerCase();
  return Boolean(
    la &&
      lb &&
      (la === lb ||
        (!la.includes("/") && lb.endsWith(`/${la}`)) ||
        (!lb.includes("/") && la.endsWith(`/${lb}`))),
  );
}

export function detectChatRepoContext(
  config: Pick<HudConfig, "owner" | "repo">,
  options?: DetectChatRepoOptions,
): DetectedChatRepo | null {
  const convoKey = extractStableConversationKey(options?.href);
  const boundRepo = convoKey
    ? getConversationRepo(convoKey, options?.nowMs)
    : "";
  if (boundRepo)
    return {
      repo: boundRepo,
      source: "conversation_binding",
      confidence: "high",
      score: 100,
      matches: 1,
    };
  const maxChars = options?.maxChars ?? DEFAULT_MAX_DOM_CHARS;
  const text =
    options?.text !== undefined
      ? options.text.slice(0, maxChars)
      : collectConversationTextFromDom(options?.domRoot, maxChars);
  if (!text.trim()) return null;
  const repoHistory = options?.repoHistory ?? loadRepoHistory();
  const candidates = extractRepoCandidatesFromText(text, {
    knownOwner: config.owner,
    repoHistory,
  });
  if (candidates.length === 0) return null;
  const top = candidates[0];
  const hudRepo = formatFullRepoName(config.repo, config.owner);
  if (hudRepo && !reposMatch(top.repo, hudRepo)) {
    const { knownOwners, knownFullRepos } = collectKnownRepoSet(
      config.owner,
      repoHistory,
    );
    const topOwner = top.repo.split("/")[0]?.toLowerCase() || "";
    const isKnownTop =
      knownOwners.has(topOwner) || knownFullRepos.has(top.repo.toLowerCase());
    const hudCandidate = candidates.find(
      (c) =>
        reposMatch(c.repo, hudRepo) &&
        (c.source === "bridge_signature" || c.source === "known_repo_mention"),
    );
    if (!isKnownTop && hudCandidate) return hudCandidate;
  }
  return top;
}

export function evaluateRepoMismatch(
  config: Pick<HudConfig, "owner" | "repo">,
  options?: DetectChatRepoOptions,
): RepoMismatchResult {
  const convoKey = extractStableConversationKey(options?.href);
  const hudRepo = formatFullRepoName(config.repo, config.owner);
  const detected = detectChatRepoContext(config, options);
  return {
    hasMismatch: Boolean(
      detected && hudRepo && !reposMatch(detected.repo, hudRepo),
    ),
    convoKey,
    hudRepo,
    detected,
  };
}
