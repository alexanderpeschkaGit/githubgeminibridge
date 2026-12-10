#!/usr/bin/env node
/**
 * Regression Suite: Chat / AI Studio Repo Context Detection & Mismatch Evaluation
 *
 * Asserts:
 * 1. Stable conversation key extraction (`extractStableConversationKey`) for Gemini & AI Studio URLs
 *    (accepting stable chat/prompt/app routes, rejecting bare/new-chat/unrelated URLs).
 * 2. Tier 1 conversation binding store (`recordConversationRepo` / `getConversationRepo`):
 *    - Round-trip, LRU bound (100 entries), 90-day TTL expiry, malformed JSON fallback,
 *      empty-key no-op, and P1 PAT storage guardrail.
 * 3. Tier 2–4 text extraction (`extractRepoCandidatesFromText`):
 *    - Bridge signatures (+10), known-owner & repo-history mentions (+6 / +3 bare >= 6 chars),
 *      repeated >= 2 third-party github.com URLs (+2, only when no Tier 2–3 winner),
 *      non-repo GitHub path & placeholder exclusions, and deterministic tie-breaking.
 * 4. DOM text collection (`collectConversationTextFromDom`):
 *    - Active conversation container prioritization without nested duplication,
 *      strict exclusion of #gemini-edge-hud-root, nav, aside, navigation role, sidebar aria-label,
 *      script/style/noscript, and maxChars capping.
 * 5. Mismatch evaluation (`detectChatRepoContext` / `evaluateRepoMismatch`):
 *    - Tier 1 precedence, case-insensitive matching, bare-repo owner resolution, and clean new-chat behavior.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

async function bundleModule(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
}

// ============================================================================
// Minimal GM Storage & Synthetic DOM Environment
// ============================================================================

const gmStore = new Map();
globalThis.GM_getValue = (key, def) =>
  gmStore.has(key) ? gmStore.get(key) : def;
globalThis.GM_setValue = (key, val) => {
  gmStore.set(key, val);
};
globalThis.window = {
  location: { href: "https://gemini.google.com/app/chat-default-123" },
};

class MockDomNode {
  constructor(
    tagName,
    { id = "", className = "", attrs = {}, text = "", nodeType = 1 } = {},
  ) {
    this.nodeType = nodeType;
    this.tagName = tagName ? tagName.toUpperCase() : undefined;
    this.id = id;
    this.className = className;
    this.attrs = new Map(Object.entries(attrs));
    this.parentNode = null;
    this.childNodes = [];
    this.children = [];
    this.nodeValue = nodeType === 3 ? text : null;
    if (nodeType === 1 && text) {
      this.appendChild(new MockDomNode(null, { text, nodeType: 3 }));
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    if (child.nodeType === 1) this.children.push(child);
    return child;
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue || "";
    return this.childNodes.map((c) => c.textContent).join("");
  }
  _matchesSingle(sel) {
    const s = sel.trim();
    if (!s || this.nodeType !== 1) return false;
    if (s.startsWith(".")) {
      return this.className.split(/\s+/).includes(s.slice(1));
    }
    if (s.startsWith("[") && s.endsWith("]")) {
      const attrName = s.slice(1, -1).split("=")[0].trim();
      return this.attrs.has(attrName);
    }
    return this.tagName === s.toUpperCase();
  }
  querySelectorAll(selector) {
    const parts = selector
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (parts.some((p) => child._matchesSingle(p))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

const modUrl = await bundleModule(
  "packages/userscript-hud/src/services/chatRepoContext.ts",
);
const {
  CONVO_REPO_MAP_KEY,
  extractStableConversationKey,
  getConversationRepo,
  recordConversationRepo,
  extractRepoCandidatesFromText,
  collectConversationTextFromDom,
  detectChatRepoContext,
  evaluateRepoMismatch,
} = await import(modUrl);

// ============================================================================
// 1. extractStableConversationKey
// ============================================================================
{
  // Gemini valid stable routes
  assert.equal(
    extractStableConversationKey("https://gemini.google.com/app/abc123def"),
    "gemini:app:abc123def",
  );
  assert.equal(
    extractStableConversationKey(
      "https://gemini.google.com/u/1/app/abc123def/",
    ),
    "gemini:app:abc123def",
  );
  assert.equal(
    extractStableConversationKey(
      "https://gemini.google.com/gem/my-gem/chat999?hl=en",
    ),
    "gemini:gem:my-gem:chat999",
  );

  // Gemini rejected landing / new-chat routes
  for (const bad of [
    "https://gemini.google.com/",
    "https://gemini.google.com/app",
    "https://gemini.google.com/app/",
    "https://gemini.google.com/u/0/app",
    "https://gemini.google.com/u/2/app/",
    "https://gemini.google.com/gem/my-gem",
    "https://gemini.google.com/app/new_chat",
  ]) {
    assert.equal(
      extractStableConversationKey(bad),
      "",
      `Gemini route must be rejected: ${bad}`,
    );
  }

  // AI Studio valid stable routes
  assert.equal(
    extractStableConversationKey(
      "https://aistudio.google.com/prompts/1AbCdEfGh",
    ),
    "aistudio:prompts:1AbCdEfGh",
  );
  assert.equal(
    extractStableConversationKey(
      "https://aistudio.google.com/app/prompts/1AbCdEfGh",
    ),
    "aistudio:prompts:1AbCdEfGh",
  );
  assert.equal(
    extractStableConversationKey(
      "https://aistudio.google.com/apps/drive/driveFile42",
    ),
    "aistudio:apps:drive:driveFile42",
  );
  assert.equal(
    extractStableConversationKey("https://aistudio.google.com/apps/applet-xyz"),
    "aistudio:apps:applet-xyz",
  );

  // AI Studio rejected new-chat / bare routes & unrelated hosts
  for (const bad of [
    "https://aistudio.google.com/",
    "https://aistudio.google.com/prompts",
    "https://aistudio.google.com/prompts/new_chat",
    "https://aistudio.google.com/app/prompts/new_chat",
    "https://aistudio.google.com/apps",
    "https://aistudio.google.com/apps/",
    "https://aistudio.google.com/apps/drive",
    "https://example.com/app/abc123",
    "not-a-valid-url",
    "",
  ]) {
    assert.equal(
      extractStableConversationKey(bad),
      "",
      `Route must be rejected: ${bad}`,
    );
  }
  console.log(
    "PASS: extractStableConversationKey accepts stable Gemini/AI Studio URLs and rejects new/bare/unrelated routes",
  );
}

// ============================================================================
// 2. Tier 1: recordConversationRepo & getConversationRepo (LRU, TTL, PAT guard)
// ============================================================================
{
  gmStore.clear();
  const baseNow = 1_700_000_000_000;

  assert.equal(getConversationRepo("gemini:app:missing", baseNow), "");

  // Round-trip + owner canonicalization
  recordConversationRepo(
    "githubgeminibridge",
    "alexanderpeschkaGit",
    "gemini:app:c1",
    baseNow,
  );
  assert.equal(
    getConversationRepo("gemini:app:c1", baseNow + 1000),
    "alexanderpeschkaGit/githubgeminibridge",
  );

  // Empty convoKey is a no-op
  recordConversationRepo("acme/other", "acme", "", baseNow);
  assert.equal(getConversationRepo("", baseNow), "");

  // Malformed JSON gracefully returns empty string
  gmStore.set(CONVO_REPO_MAP_KEY, "{corrupt-json");
  assert.equal(getConversationRepo("gemini:app:c1", baseNow), "");

  // TTL expiry (> 90 days)
  gmStore.clear();
  recordConversationRepo("acme/old-repo", "acme", "gemini:app:old", baseNow);
  const ninetyOneDays = 91 * 24 * 60 * 60 * 1000;
  assert.equal(
    getConversationRepo("gemini:app:old", baseNow + ninetyOneDays),
    "",
    "entry older than 90 days expires",
  );

  // LRU eviction (> 100 entries keeps newest 100)
  gmStore.clear();
  for (let i = 1; i <= 105; i++) {
    recordConversationRepo(
      `acme/repo-${i}`,
      "acme",
      `gemini:app:chat-${i}`,
      baseNow + i * 1000,
    );
  }
  const storedMap = JSON.parse(gmStore.get(CONVO_REPO_MAP_KEY));
  assert.equal(
    Object.keys(storedMap).length,
    100,
    "convo_repo_map_v1 bounded to 100 entries",
  );
  assert.equal(
    getConversationRepo("gemini:app:chat-1", baseNow + 200_000),
    "",
    "oldest entry evicted by LRU",
  );
  assert.equal(
    getConversationRepo("gemini:app:chat-5", baseNow + 200_000),
    "",
    "5th oldest entry evicted by LRU",
  );
  assert.equal(
    getConversationRepo("gemini:app:chat-6", baseNow + 200_000),
    "acme/repo-6",
    "6th entry retained",
  );
  assert.equal(
    getConversationRepo("gemini:app:chat-105", baseNow + 200_000),
    "acme/repo-105",
    "newest entry retained",
  );

  // P1 PAT guardrail rejects GitHub tokens
  assert.throws(
    () =>
      recordConversationRepo(
        "acme/ghp_123456789012345678901234567890",
        "acme",
        "gemini:app:pat",
        baseNow,
      ),
    /Security Guardrail/i,
    "ghp_ PAT must be rejected",
  );
  assert.throws(
    () =>
      recordConversationRepo(
        "repo",
        "github_pat_1234567890123456789012345678901234",
        "gemini:app:pat",
        baseNow,
      ),
    /Security Guardrail/i,
    "github_pat_ PAT must be rejected",
  );
  console.log(
    "PASS: recordConversationRepo/getConversationRepo enforce LRU (100), 90-day TTL, malformed fallback, and PAT guardrail",
  );
}

// ============================================================================
// 3. Tier 2–4: extractRepoCandidatesFromText
// ============================================================================
{
  // Tier 2: all bridge signatures (+10 each)
  const bridgeSamples = [
    "Output patch targeting acme/BridgeAlpha@main (base headOid: 1234567).",
    'The previous patch for repository "acme/BridgeBeta" on branch "main" was rejected.',
    "[RepoMix Continuation: Parts 11-20 for acme/BridgeGamma @ main]",
    "Repository: acme/BridgeDelta\nBranch: main",
    "Repo: acme/BridgeEpsilon",
    '<repository_summary repo="acme/BridgeZeta" branch="main">',
    '<repository repo="acme/BridgeEta" branch="main" headOid="abc1234">',
  ];
  const expectedRepos = [
    "acme/BridgeAlpha",
    "acme/BridgeBeta",
    "acme/BridgeGamma",
    "acme/BridgeDelta",
    "acme/BridgeEpsilon",
    "acme/BridgeZeta",
    "acme/BridgeEta",
  ];
  bridgeSamples.forEach((sample, idx) => {
    const res = extractRepoCandidatesFromText(sample, { knownOwner: "other" });
    assert.equal(
      res[0]?.repo,
      expectedRepos[idx],
      `Tier 2 signature #${idx + 1} detected`,
    );
    assert.equal(res[0]?.source, "bridge_signature");
    assert.equal(res[0]?.score, 10);
    assert.equal(res[0]?.confidence, "high");
  });

  // Fenced markdown blocks (closed ``` / ~~~, trailing unclosed ```, empty fence) must be ignored
  const closedBacktickFence = [
    "Here is a test fixture snippet:",
    "```js",
    "const msg = 'Next batch — targeting alexGit/ActualChatRepo@main (base headOid: abc1234)';",
    "```",
    "No live repo target outside the code block.",
  ].join("\n");
  assert.equal(
    extractRepoCandidatesFromText(closedBacktickFence, {
      knownOwner: "alexGit",
    }).length,
    0,
    "closed ``` fenced code block must not produce repo candidates",
  );

  const closedTildeFence = [
    "~~~ts",
    "Repo: alexGit/TildeFencedRepo",
    "~~~",
  ].join("\n");
  assert.equal(
    extractRepoCandidatesFromText(closedTildeFence, { knownOwner: "alexGit" })
      .length,
    0,
    "closed ~~~ fenced code block must not produce repo candidates",
  );

  const unclosedTrailingFence = [
    "Working on Repo: acme/LiveBeforeFence",
    "```json",
    '{"note": "Next batch — targeting alexGit/ActualChatRepo@main"}',
  ].join("\n");
  const unclosedRes = extractRepoCandidatesFromText(unclosedTrailingFence, {
    knownOwner: "other",
  });
  assert.equal(
    unclosedRes.length,
    1,
    "trailing unclosed fenced block must be ignored",
  );
  assert.equal(unclosedRes[0]?.repo, "acme/LiveBeforeFence");

  const emptyFenceFollowedByProse = [
    "```js",
    "```",
    "Repo: acme/AfterEmptyFence",
  ].join("\n");
  assert.equal(
    extractRepoCandidatesFromText(emptyFenceFollowedByProse, {
      knownOwner: "other",
    })[0]?.repo,
    "acme/AfterEmptyFence",
    "empty fenced block must not swallow subsequent prose",
  );

  // Tier 3: known owner + repoHistory (+6 owner/repo, +3 bare repo >= 6 chars, ignore short bare < 6)
  const history = [
    { owner: "alexGit", repo: "Portfolio_V2" },
    { owner: "alexGit", repo: "tiny" },
  ];
  const tier3Full = extractRepoCandidatesFromText(
    "Please inspect https://github.com/alexGit/NewService/blob/main/index.ts for bugs.",
    { knownOwner: "alexGit", repoHistory: history },
  );
  assert.equal(tier3Full[0]?.repo, "alexGit/NewService");
  assert.equal(tier3Full[0]?.source, "known_repo_mention");
  assert.equal(tier3Full[0]?.score, 6);

  const tier3Bare = extractRepoCandidatesFromText(
    "Earlier we refactored Portfolio_V2. Also check tiny.",
    { knownOwner: "alexGit", repoHistory: history },
  );
  assert.equal(
    tier3Bare.length,
    1,
    "short bare repo name (<6 chars) must not trigger false match",
  );
  assert.equal(tier3Bare[0]?.repo, "alexGit/Portfolio_V2");
  assert.equal(tier3Bare[0]?.score, 3);
  assert.equal(tier3Bare[0]?.confidence, "medium");

  // Tier 4: repeated third-party github.com URLs (>= 2 mentions, no Tier 2–3 winner)
  const singleThirdParty = extractRepoCandidatesFromText(
    "See https://github.com/vercel/next.js for reference.",
    { knownOwner: "alexGit" },
  );
  assert.equal(
    singleThirdParty.length,
    0,
    "single offhand third-party GitHub link must not trigger",
  );

  const repeatedThirdParty = extractRepoCandidatesFromText(
    "Compare https://github.com/vercel/next.js/issues/1 and https://github.com/vercel/next.js/pull/2.",
    { knownOwner: "alexGit" },
  );
  assert.equal(repeatedThirdParty.length, 1);
  assert.equal(repeatedThirdParty[0]?.repo, "vercel/next.js");
  assert.equal(repeatedThirdParty[0]?.source, "github_url");
  assert.equal(repeatedThirdParty[0]?.score, 4);
  assert.equal(repeatedThirdParty[0]?.matches, 2);

  // Tier 2–3 winner suppresses Tier 4
  const mixedTier = extractRepoCandidatesFromText(
    "https://github.com/vercel/next.js and https://github.com/vercel/next.js and https://github.com/vercel/next.js plus Repo: alexGit/MyBridge",
    { knownOwner: "alexGit" },
  );
  assert.equal(mixedTier.length, 1);
  assert.equal(mixedTier[0]?.repo, "alexGit/MyBridge");
  assert.equal(mixedTier[0]?.source, "bridge_signature");

  // Non-repo GitHub paths & placeholder slugs excluded
  const excludedText = [
    "https://github.com/settings/tokens https://github.com/settings/tokens",
    "https://github.com/features/actions https://github.com/features/actions",
    "https://github.com/orgs/acme https://github.com/orgs/acme",
    "https://github.com/apps/mybot https://github.com/apps/mybot",
    "https://github.com/docs/guide https://github.com/docs/guide",
    "Repo: owner/repo",
    "targeting your-owner/your-repo@main",
    'repository "username/reponame"',
  ].join("\n");
  assert.equal(
    extractRepoCandidatesFromText(excludedText, { knownOwner: "alexGit" })
      .length,
    0,
  );

  // Tie-breaking: equal score -> higher tier wins; same score & tier -> later mention wins
  const tieByTier = extractRepoCandidatesFromText(
    "alexGit/RepoOld and alexGit/RepoOld plus Repo: alexGit/RepoNew",
    { knownOwner: "alexGit" },
  );
  // RepoOld has 2 * 6 = 12, RepoNew has 10 -> score wins (RepoOld)
  assert.equal(tieByTier[0]?.repo, "alexGit/RepoOld");

  const tieByRecency = extractRepoCandidatesFromText(
    "Repo: alexGit/FirstRepo\nLater turn switched to Repo: alexGit/SecondRepo",
    { knownOwner: "alexGit" },
  );
  assert.equal(
    tieByRecency[0]?.repo,
    "alexGit/SecondRepo",
    "equal score & tier picks later mention",
  );

  console.log(
    "PASS: extractRepoCandidatesFromText scores Tiers 2–4, excludes non-repo/placeholders, and breaks ties cleanly",
  );
}

// ============================================================================
// 4. collectConversationTextFromDom (Exclusions, Container Priority & Cap)
// ============================================================================
{
  const body = new MockDomNode("body");

  // Excluded regions that contain misleading repo names
  const nav = new MockDomNode("nav", { text: "Repo: alexGit/SidebarNavRepo" });
  const aside = new MockDomNode("aside", { text: "Repo: alexGit/AsideRepo" });
  const roleNav = new MockDomNode("div", {
    attrs: { role: "navigation" },
    text: "Repo: alexGit/RoleNavRepo",
  });
  const sidebarDiv = new MockDomNode("div", {
    attrs: { "aria-label": "Chat history sidebar" },
    text: "Repo: alexGit/AriaSidebarRepo",
  });
  const hudHost = new MockDomNode("div", {
    id: "gemini-edge-hud-root",
    text: "Repo: alexGit/HudSelfRepo",
  });
  body.appendChild(nav);
  body.appendChild(aside);
  body.appendChild(roleNav);
  body.appendChild(sidebarDiv);
  body.appendChild(hudHost);

  // Active conversation container with nested turn + embedded excluded script/style/aside
  const main = new MockDomNode("main");
  const turn = new MockDomNode("user-query");
  turn.appendChild(
    new MockDomNode("div", {
      text: "Working on targeting alexGit/RealChatRepo@main",
    }),
  );
  turn.appendChild(
    new MockDomNode("script", { text: "Repo: alexGit/ScriptRepo" }),
  );
  turn.appendChild(
    new MockDomNode("style", { text: "/* Repo: alexGit/StyleRepo */" }),
  );
  turn.appendChild(
    new MockDomNode("noscript", { text: "Repo: alexGit/NoScriptRepo" }),
  );
  main.appendChild(turn);
  body.appendChild(main);

  const collected = collectConversationTextFromDom(body);
  assert.ok(
    collected.includes("alexGit/RealChatRepo"),
    "collects active conversation text",
  );
  // Nested user-query inside main must not duplicate text
  assert.equal(
    collected.split("alexGit/RealChatRepo").length - 1,
    1,
    "nested conversation containers must not duplicate extracted text",
  );
  for (const forbidden of [
    "SidebarNavRepo",
    "AsideRepo",
    "RoleNavRepo",
    "AriaSidebarRepo",
    "HudSelfRepo",
    "ScriptRepo",
    "StyleRepo",
    "NoScriptRepo",
  ]) {
    assert.equal(
      collected.includes(forbidden),
      false,
      `excluded subtree leaked: ${forbidden}`,
    );
  }

  // Enforces maxChars cap
  const bigMain = new MockDomNode("main", { text: "A".repeat(5000) });
  const capped = collectConversationTextFromDom(bigMain, 128);
  assert.equal(
    capped.length,
    128,
    "collectConversationTextFromDom strictly enforces maxChars cap",
  );

  // Two-tier scoping: <main> with sibling editors + <ms-chat-turn> only collects <ms-chat-turn>
  const studioBody = new MockDomNode("body");
  const studioMain = new MockDomNode("main");
  const monacoPane = new MockDomNode("div", {
    className: "pane monaco-editor",
    text: "Next batch — targeting alexGit/ActualChatRepo@main",
  });
  const msEditor = new MockDomNode("ms-code-editor", {
    text: "Repo: alexGit/MsCodeEditorRepo",
  });
  const msFileViewer = new MockDomNode("ms-file-viewer", {
    text: "Repo: alexGit/MsFileViewerRepo",
  });
  const msDiffViewer = new MockDomNode("ms-diff-viewer", {
    text: "Repo: alexGit/MsDiffViewerRepo",
  });
  const studioTurn = new MockDomNode("ms-chat-turn");
  const inlineProse = new MockDomNode("p", { text: "Repo: " });
  inlineProse.appendChild(
    new MockDomNode("code", { text: "alexGit/InlineCodeRepo" }),
  );
  studioTurn.appendChild(inlineProse);
  studioTurn.appendChild(
    new MockDomNode("pre", { text: "targeting alexGit/PreCodeBlockRepo@main" }),
  );
  studioTurn.appendChild(
    new MockDomNode("code-block", {
      text: "targeting alexGit/CodeBlockTagRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("ms-code-block", {
      text: "targeting alexGit/MsCodeBlockRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("textarea", {
      text: "targeting alexGit/TextareaDraftRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("div", {
      attrs: { contenteditable: "true" },
      text: "targeting alexGit/ContentEditableRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("div", {
      attrs: { role: "textbox" },
      text: "targeting alexGit/RoleTextboxRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("div", {
      attrs: { role: "code" },
      text: "targeting alexGit/RoleCodeRepo@main",
    }),
  );
  studioTurn.appendChild(
    new MockDomNode("div", {
      className: "cm-editor",
      text: "targeting alexGit/CodeMirrorRepo@main",
    }),
  );
  studioMain.appendChild(monacoPane);
  studioMain.appendChild(msEditor);
  studioMain.appendChild(msFileViewer);
  studioMain.appendChild(msDiffViewer);
  studioMain.appendChild(studioTurn);
  studioBody.appendChild(studioMain);

  const studioText = collectConversationTextFromDom(studioBody);
  assert.ok(
    studioText.includes("alexGit/InlineCodeRepo"),
    "inline <code> inside prose must still be collected",
  );
  for (const excluded of [
    "ActualChatRepo",
    "MsCodeEditorRepo",
    "MsFileViewerRepo",
    "MsDiffViewerRepo",
    "PreCodeBlockRepo",
    "CodeBlockTagRepo",
    "MsCodeBlockRepo",
    "TextareaDraftRepo",
    "ContentEditableRepo",
    "RoleTextboxRepo",
    "RoleCodeRepo",
    "CodeMirrorRepo",
  ]) {
    assert.equal(
      studioText.includes(excluded),
      false,
      `editor/code-block/input leaked: ${excluded}`,
    );
  }

  // Minimal DOM without specific chat containers still falls back to <main> while excluding editors
  const fallbackBody = new MockDomNode("body");
  const fallbackMain = new MockDomNode("main");
  fallbackMain.appendChild(
    new MockDomNode("p", { text: "Repo: alexGit/MainFallbackRepo" }),
  );
  fallbackMain.appendChild(
    new MockDomNode("pre", { text: "Repo: alexGit/MainFallbackPre" }),
  );
  fallbackBody.appendChild(fallbackMain);
  const fallbackText = collectConversationTextFromDom(fallbackBody);
  assert.ok(
    fallbackText.includes("alexGit/MainFallbackRepo"),
    "<main> fallback works when no specific chat container exists",
  );
  assert.equal(
    fallbackText.includes("MainFallbackPre"),
    false,
    "<pre> remains excluded inside <main> fallback",
  );

  console.log(
    "PASS: collectConversationTextFromDom prioritizes active chat containers, excludes HUD/sidebars/scripts/editors/code blocks, preserves inline <code>, and enforces maxChars",
  );
}

// ============================================================================
// 5. detectChatRepoContext & evaluateRepoMismatch
// ============================================================================
{
  gmStore.clear();
  const now = 1_700_000_000_000;
  const geminiHref = "https://gemini.google.com/app/convo-777";
  const aiStudioHref = "https://aistudio.google.com/apps/drive/app-888";

  // Mismatch from DOM text on Gemini
  const res1 = evaluateRepoMismatch(
    { owner: "alexGit", repo: "alexGit/SelectedWrongRepo" },
    {
      href: geminiHref,
      text: "Next batch — targeting alexGit/ActualChatRepo@main (base headOid: abc1234)",
      repoHistory: [],
      nowMs: now,
    },
  );
  assert.equal(res1.hasMismatch, true);
  assert.equal(res1.convoKey, "gemini:app:convo-777");
  assert.equal(res1.hudRepo, "alexGit/SelectedWrongRepo");
  assert.equal(res1.detected?.repo, "alexGit/ActualChatRepo");
  assert.equal(res1.detected?.source, "bridge_signature");

  // Matching repo (case-insensitive) -> no mismatch
  const resMatch = evaluateRepoMismatch(
    { owner: "alexGit", repo: "ALEXGIT/actualchatrepo" },
    {
      href: geminiHref,
      text: "Next batch — targeting alexGit/ActualChatRepo@main",
      repoHistory: [],
      nowMs: now,
    },
  );
  assert.equal(
    resMatch.hasMismatch,
    false,
    "case-insensitive repo match must not flag mismatch",
  );

  // Tier 1 conversation binding overrides DOM text on AI Studio
  recordConversationRepo(
    "alexGit/BoundStudioRepo",
    "alexGit",
    "aistudio:apps:drive:app-888",
    now,
  );
  const resBound = evaluateRepoMismatch(
    { owner: "alexGit", repo: "alexGit/OtherRepo" },
    {
      href: aiStudioHref,
      text: "Repo: alexGit/OtherRepo",
      repoHistory: [],
      nowMs: now + 1000,
    },
  );
  assert.equal(resBound.hasMismatch, true);
  assert.equal(
    resBound.detected?.source,
    "conversation_binding",
    "Tier 1 binding takes priority over DOM mentions",
  );
  assert.equal(resBound.detected?.repo, "alexGit/BoundStudioRepo");

  // Clean new chat without DOM repo mentions -> no mismatch
  const resNew = evaluateRepoMismatch(
    { owner: "alexGit", repo: "alexGit/Portfolio_V2" },
    {
      href: "https://aistudio.google.com/prompts/new_chat",
      text: "Hello, help me brainstorm a color palette.",
      repoHistory: [{ owner: "alexGit", repo: "Portfolio_V2" }],
      nowMs: now,
    },
  );
  assert.equal(resNew.convoKey, "");
  assert.equal(resNew.detected, null);
  assert.equal(resNew.hasMismatch, false);

  // Direct detectChatRepoContext returns null on blank text
  assert.equal(
    detectChatRepoContext(
      { owner: "alexGit", repo: "alexGit/Portfolio_V2" },
      { href: "https://gemini.google.com/app", text: "   " },
    ),
    null,
  );

  // HUD-repo corroboration guard: unknown-owner fixture mention cannot override corroborated HUD repo
  const selfHostHistory = [
    { owner: "alexanderpeschkaGit", repo: "githubgeminibridge" },
  ];
  const resCorroborated = evaluateRepoMismatch(
    {
      owner: "alexanderpeschkaGit",
      repo: "alexanderpeschkaGit/githubgeminibridge",
    },
    {
      href: "https://aistudio.google.com/apps/drive/self-host-1",
      text: "Debugging githubgeminibridge test fixture that says targeting alexGit/ActualChatRepo@main in prose.",
      repoHistory: selfHostHistory,
      nowMs: now,
    },
  );
  assert.equal(
    resCorroborated.hasMismatch,
    false,
    "corroborated HUD repo suppresses unknown-owner false positive",
  );
  assert.equal(
    resCorroborated.detected?.repo,
    "alexanderpeschkaGit/githubgeminibridge",
  );

  // Unknown-owner repo still triggers a real mismatch when HUD repo is absent from chat
  const resUnknownNoHud = evaluateRepoMismatch(
    {
      owner: "alexanderpeschkaGit",
      repo: "alexanderpeschkaGit/githubgeminibridge",
    },
    {
      href: "https://aistudio.google.com/apps/drive/client-app-1",
      text: "Next batch — targeting otherOrg/ClientApp@main (base headOid: 9999999)",
      repoHistory: selfHostHistory,
      nowMs: now,
    },
  );
  assert.equal(
    resUnknownNoHud.hasMismatch,
    true,
    "unknown-owner repo without HUD corroboration must still flag mismatch",
  );
  assert.equal(resUnknownNoHud.detected?.repo, "otherOrg/ClientApp");

  // Known-owner other repo outscoring HUD repo still triggers a real mismatch
  const resKnownOutscore = evaluateRepoMismatch(
    {
      owner: "alexanderpeschkaGit",
      repo: "alexanderpeschkaGit/githubgeminibridge",
    },
    {
      href: "https://aistudio.google.com/apps/drive/other-owned-1",
      text: "Earlier we compared with githubgeminibridge, now targeting alexanderpeschkaGit/OtherApp@main.",
      repoHistory: selfHostHistory,
      nowMs: now,
    },
  );
  assert.equal(
    resKnownOutscore.hasMismatch,
    true,
    "known-owner repo outscoring HUD repo must still flag mismatch",
  );
  assert.equal(resKnownOutscore.detected?.repo, "alexanderpeschkaGit/OtherApp");

  console.log(
    "PASS: detectChatRepoContext & evaluateRepoMismatch handle Tier 1 priority, corroboration guard, dual platforms, and clean new chats",
  );
}

// ============================================================================
// 6. Static Hygiene: Zero innerHTML, Zero Alert/Confirm, Type-Only Import
// ============================================================================
{
  const checkedFiles = [
    "packages/userscript-hud/src/ui/hudRepoMismatchPopup.ts",
    "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
    "packages/userscript-hud/src/ui/shadowHud.ts",
    "packages/userscript-hud/src/ui/hudConfigBindings.ts",
    "packages/userscript-hud/src/ui/hudRepoHistoryDropdown.ts",
    "packages/userscript-hud/src/ui/hudMixAction.ts",
    "packages/userscript-hud/src/ui/hudApplyPatch.ts",
    "packages/userscript-hud/src/ui/hudMergeAction.ts",
    "packages/userscript-hud/src/index.ts",
  ];
  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(
      /\binnerHTML\b/.test(src),
      false,
      `Zero raw innerHTML invariant violated in ${rel}`,
    );
    const lineCount = src.split(/\r?\n/).length;
    assert.ok(
      lineCount < 500,
      `${rel} must stay < 500 lines (got ${lineCount})`,
    );
  }

  const popupSrc = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudRepoMismatchPopup.ts"),
    "utf8",
  );
  assert.equal(
    /\b(?:window\.)?(?:alert|confirm)\s*\(/.test(popupSrc),
    false,
    "popup must never call alert/confirm",
  );
  assert.ok(
    /import\s+type\s+\{\s*HudDomElements\s*\}\s+from\s+['"]\.\/hudStylesAndDom['"]/.test(
      popupSrc,
    ),
    "hudRepoMismatchPopup.ts must use type-only import of HudDomElements to prevent circular runtime imports",
  );
  console.log(
    "PASS: Static hygiene verified (zero innerHTML, zero alert/confirm, type-only import, <500 lines)",
  );
}

// ============================================================================
// 7. Shadow-DOM UI & mountShadowHud Integration (Non-Blocking, Dismiss, Switch, SPA)
// ============================================================================
{
  class FakeClassList {
    constructor(el) {
      this.el = el;
    }
    _tokens() {
      return (this.el.className || "").split(/\s+/).filter(Boolean);
    }
    _set(tokens) {
      this.el.className = Array.from(new Set(tokens)).join(" ");
    }
    contains(cls) {
      return this._tokens().includes(cls);
    }
    add(...classes) {
      this._set([...this._tokens(), ...classes]);
    }
    remove(...classes) {
      this._set(this._tokens().filter((t) => !classes.includes(t)));
    }
    toggle(cls, force) {
      const next = force !== undefined ? Boolean(force) : !this.contains(cls);
      if (next) this.add(cls);
      else this.remove(cls);
      return next;
    }
  }

  class FakeUiElement {
    constructor(tag = "div", nodeType = 1) {
      this.nodeType = nodeType;
      this.tagName = tag ? tag.toUpperCase() : undefined;
      this.id = "";
      this.className = "";
      this.classList = new FakeClassList(this);
      this.style = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.shadowRoot = null;
      this._text = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.onclick = null;
      this.onchange = null;
      this.offsetWidth = 440;
      this.offsetHeight = 420;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get parentElement() {
      return this.parentNode;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this._text = String(val);
      if (val === "") this.children.length = 0;
    }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this)
        child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx === -1) return this.appendChild(newNode);
      newNode.parentNode = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((x) => x !== fn),
      );
    }
    dispatchEvent(evt) {
      try {
        if (!evt.target) evt.target = this;
      } catch {}
      if (evt.type === "click" && typeof this.onclick === "function")
        this.onclick(evt);
      for (const fn of this.listeners.get(evt.type) || []) fn(evt);
    }
    attachShadow() {
      this.shadowRoot = new FakeUiElement("shadow-root");
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
    getBoundingClientRect() {
      return {
        left: 1228,
        top: 72,
        width: this.offsetWidth || 36,
        height: this.offsetHeight || 36,
        right: 1264,
        bottom: 108,
      };
    }
    _matches(sel) {
      const s = sel.trim();
      if (!s) return false;
      if (s.startsWith("#")) return this.id === s.slice(1);
      if (s.startsWith(".")) {
        return s
          .slice(1)
          .split(".")
          .filter(Boolean)
          .every((c) => this.classList.contains(c));
      }
      if (s.startsWith("[") && s.endsWith("]")) {
        const attr = s.slice(1, -1).split("=")[0].trim();
        return this.attributes.has(attr);
      }
      return this.tagName === s.toUpperCase();
    }
    querySelectorAll(selector) {
      const parts = selector
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some((p) => child._matches(p))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const fakeBody = new FakeUiElement("body");
  const fakeHtml = new FakeUiElement("html");
  fakeHtml.appendChild(fakeBody);

  const chatMain = new FakeUiElement("main");
  const chatTurn = new FakeUiElement("user-query");
  chatTurn.textContent =
    "Continue work targeting alexGit/ActualChatRepo@main (base headOid: 1234567).";
  chatMain.appendChild(chatTurn);
  fakeBody.appendChild(chatMain);

  const docListeners = new Map();
  globalThis.document = {
    documentElement: fakeHtml,
    body: fakeBody,
    head: new FakeUiElement("head"),
    createElement: (tag) => new FakeUiElement(tag),
    querySelector: (sel) => fakeHtml.querySelector(sel),
    querySelectorAll: (sel) => fakeHtml.querySelectorAll(sel),
    getElementById: (id) => fakeHtml.querySelector(`#${id}`),
    addEventListener: (t, fn) => {
      const arr = docListeners.get(t) || [];
      arr.push(fn);
      docListeners.set(t, arr);
    },
    removeEventListener: (t, fn) => {
      const arr = docListeners.get(t) || [];
      docListeners.set(
        t,
        arr.filter((x) => x !== fn),
      );
    },
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "https://gemini.google.com/app/convo-mismatch-1" },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  gmStore.clear();
  gmStore.set("owner", "alexGit");
  gmStore.set("owner_repo", "alexGit/WrongSelectedRepo");
  gmStore.set("branch", "main");
  gmStore.set("worker_secret", "test-secret");
  gmStore.set("head_oid", "a".repeat(40));
  gmStore.set("head_oid_scope", "alexGit/WrongSelectedRepo#main");

  let customApplyCalled = 0;
  const shadowHudUrl = await bundleModule(
    "packages/userscript-hud/src/ui/shadowHud.ts",
  );
  const { mountShadowHud } = await import(shadowHudUrl);
  const controller = mountShadowHud(async () => {
    customApplyCalled += 1;
    return true;
  });

  const host = controller.getHostElement();
  const root = host.shadowRoot;
  const popup = root.querySelector(".hud-mismatch-popup");
  const banner = root.querySelector(".hud-mismatch-banner");
  const trigger = root.querySelector(".hud-trigger");
  const switchBtn = root.querySelector(".hud-mismatch-switch-btn");
  const dismissBtn = root.querySelector(".hud-mismatch-dismiss-btn");
  const detectedChip = root.querySelector(".hud-mismatch-repo-chip.detected");
  const selectedChip = root.querySelector(".hud-mismatch-repo-chip.selected");

  // 7.1: Initial mismatch shows floating popup, inline banner, and trigger hazard glow
  assert.ok(
    popup && banner && trigger && switchBtn && dismissBtn,
    "mismatch UI elements mounted inside Shadow DOM",
  );
  assert.equal(
    popup.classList.contains("open"),
    true,
    "mismatch opens floating warning popup",
  );
  assert.equal(
    banner.classList.contains("open"),
    true,
    "mismatch opens inline HUD panel banner",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    true,
    "mismatch sets trigger .repo-mismatch hazard state",
  );
  assert.equal(detectedChip.textContent, "alexGit/ActualChatRepo");
  assert.equal(selectedChip.textContent, "alexGit/WrongSelectedRepo");
  assert.ok(
    popup.textContent.includes("Warning only — actions are NOT blocked"),
    "non-blocking note displayed",
  );

  // 7.2: Non-blocking guarantee — HUD action buttons remain enabled and patch actions execute normally while popup is open
  controller.addHarvestedPatch({
    id: "patch-nonblock-1",
    mode: "v2_json",
    commitMessage: "test non-blocking apply",
    payload: {
      commitMessage: "test",
      patches: [{ path: "src/app.ts", action: "modify", blocks: [] }],
    },
    timestamp: Date.now(),
  });
  const buttons = root.querySelectorAll("button");
  const mixBtn = buttons.find((b) => b.textContent.includes("Load Repo Mix"));
  const batchBtn = buttons.find((b) => b.textContent.includes("Batch Formula"));
  const checkAllBtn = buttons.find((b) => b.textContent.includes("Check All"));
  const applyAllBtn = buttons.find((b) => b.textContent.includes("Apply All"));
  assert.equal(
    mixBtn.disabled,
    false,
    "Load Repo Mix remains enabled while mismatch popup is open",
  );
  assert.equal(
    batchBtn.disabled,
    false,
    "Batch Formula remains enabled while mismatch popup is open",
  );
  assert.equal(
    checkAllBtn.disabled,
    false,
    "Check All remains enabled while mismatch popup is open",
  );
  assert.equal(
    applyAllBtn.disabled,
    false,
    "Apply All remains enabled while mismatch popup is open",
  );

  const applyResult = await controller.handleApplyPatch({
    id: "patch-nonblock-1",
    mode: "v2_json",
    commitMessage: "test non-blocking apply",
    payload: {
      commitMessage: "test",
      patches: [{ path: "src/app.ts", action: "modify", blocks: [] }],
    },
    timestamp: Date.now(),
  });
  assert.equal(
    applyResult,
    true,
    "patch action succeeds normally while mismatch popup is visible",
  );
  assert.equal(
    customApplyCalled,
    1,
    "custom apply handler executed without being blocked",
  );

  // 7.3: Dismiss per tuple hides floating popup while retaining inline banner + trigger hazard state
  dismissBtn.onclick();
  assert.equal(
    popup.classList.contains("open"),
    false,
    "dismiss closes floating popup",
  );
  assert.equal(
    banner.classList.contains("open"),
    true,
    "dismiss preserves inline panel warning banner",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    true,
    "dismiss preserves minimised trigger hazard state",
  );

  // Re-checking the exact same tuple keeps popup dismissed
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    false,
    "same mismatch tuple stays dismissed on re-check",
  );

  // Changing HUD repo to another DIFFERENT mismatched repo re-opens the popup
  const inputs = root.querySelectorAll("input");
  const repoInput = inputs.find((i) => i.value === "alexGit/WrongSelectedRepo");
  assert.ok(repoInput, "repo input located");
  repoInput.value = "alexGit/AnotherWrongRepo";
  repoInput.onchange();
  assert.equal(
    popup.classList.contains("open"),
    true,
    "switching to a different mismatched repo re-opens popup",
  );
  assert.equal(selectedChip.textContent, "alexGit/AnotherWrongRepo");

  // 7.4: 1-click Switch HUD updates config, inputs, persists storage, resets OID, and clears all warnings
  controller.updateState({ headOid: "b".repeat(40) });
  switchBtn.onclick();
  assert.equal(
    repoInput.value,
    "alexGit/ActualChatRepo",
    "1-click switch updates repoInput",
  );
  assert.equal(
    gmStore.get("owner_repo"),
    "alexGit/ActualChatRepo",
    "1-click switch persists owner_repo",
  );
  assert.equal(
    controller.getState().headOid,
    "",
    "1-click switch resets snapshot OID",
  );
  assert.equal(
    popup.classList.contains("open"),
    false,
    "1-click switch closes floating popup",
  );
  assert.equal(
    banner.classList.contains("open"),
    false,
    "1-click switch hides inline banner",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    false,
    "1-click switch clears trigger hazard state",
  );

  // 7.5: Simulated SPA route change to an AI Studio app bound to a different repo re-evaluates and opens popup
  recordConversationRepo(
    "otherOrg/StudioAppRepo",
    "otherOrg",
    "aistudio:apps:drive:app-999",
  );
  globalThis.window.location.href =
    "https://aistudio.google.com/apps/drive/app-999";
  chatTurn.textContent = "Unrelated prompt text";
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    true,
    "SPA route change to bound AI Studio app re-triggers mismatch popup",
  );
  assert.equal(detectedChip.textContent, "otherOrg/StudioAppRepo");
  assert.equal(selectedChip.textContent, "alexGit/ActualChatRepo");

  // Switching to otherOrg/StudioAppRepo also updates owner input
  const ownerInput = inputs.find((i) => i.value === "alexGit");
  switchBtn.onclick();
  assert.equal(
    ownerInput.value,
    "otherOrg",
    "1-click switch updates ownerInput when owner differs",
  );
  assert.equal(repoInput.value, "otherOrg/StudioAppRepo");
  assert.equal(
    popup.classList.contains("open"),
    false,
    "cross-owner switch clears popup",
  );

  // 7.6: Intentionally proceeding with a HUD action (Batch Formula) while mismatch is active binds Tier 1 and immediately clears warning UI
  globalThis.window.location.href =
    "https://gemini.google.com/app/convo-rebind-42";
  chatTurn.textContent =
    "Earlier prompt targeting alexGit/OldDetectedRepo@main";
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    true,
    "mismatch opens before intentional action",
  );
  assert.equal(
    banner.classList.contains("open"),
    true,
    "banner opens before intentional action",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    true,
    "trigger hazard opens before intentional action",
  );

  const promptTextarea = new FakeUiElement("textarea");
  promptTextarea.offsetParent = fakeBody;
  promptTextarea.focus = () => {};
  fakeBody.appendChild(promptTextarea);
  batchBtn.onclick();
  assert.equal(
    getConversationRepo("gemini:app:convo-rebind-42"),
    "otherOrg/StudioAppRepo",
    "Batch Formula binds active conversation to HUD selected repo in Tier 1",
  );
  assert.equal(
    popup.classList.contains("open"),
    false,
    "binding conversation repo immediately closes mismatch popup",
  );
  assert.equal(
    banner.classList.contains("open"),
    false,
    "binding conversation repo immediately clears inline mismatch banner",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    false,
    "binding conversation repo immediately clears trigger hazard state",
  );

  // 7.7: 1-click "📌 Always use <hudRepo> here" binds Tier 1 and clears warnings permanently across re-checks
  const bindBtn = root.querySelector(".hud-mismatch-bind-btn");
  assert.ok(bindBtn, "permanent bind button mounted inside Shadow DOM popup");

  globalThis.window.location.href =
    "https://gemini.google.com/app/convo-bind-btn-77";
  chatTurn.textContent =
    "Earlier prompt targeting alexGit/FixtureNoiseRepo@main";
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    true,
    "mismatch opens on stable convo before permanent bind",
  );
  assert.equal(
    bindBtn.style.display,
    "",
    "bind button is visible when convoKey is present",
  );
  assert.equal(
    bindBtn.textContent,
    "📌 Always use otherOrg/StudioAppRepo here",
  );

  bindBtn.onclick();
  assert.equal(
    getConversationRepo("gemini:app:convo-bind-btn-77"),
    "otherOrg/StudioAppRepo",
    "1-click bind persists HUD repo as Tier 1 conversation binding",
  );
  assert.equal(
    popup.classList.contains("open"),
    false,
    "1-click bind closes floating popup",
  );
  assert.equal(
    banner.classList.contains("open"),
    false,
    "1-click bind hides inline banner",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    false,
    "1-click bind clears trigger hazard state",
  );

  // Re-checking keeps warnings permanently cleared
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    false,
    "permanent bind keeps popup closed on re-check",
  );
  assert.equal(
    banner.classList.contains("open"),
    false,
    "permanent bind keeps banner closed on re-check",
  );
  assert.equal(
    trigger.classList.contains("repo-mismatch"),
    false,
    "permanent bind keeps trigger clear on re-check",
  );

  // 7.8: Empty convoKey (e.g. new_chat) with DOM mismatch hides bind button
  globalThis.window.location.href =
    "https://aistudio.google.com/prompts/new_chat";
  chatTurn.textContent =
    "Next batch — targeting alexGit/UnboundMismatchRepo@main";
  controller.checkRepoMismatch();
  assert.equal(
    popup.classList.contains("open"),
    true,
    "DOM mismatch opens on new_chat",
  );
  assert.equal(
    bindBtn.style.display,
    "none",
    "bind button is hidden when convoKey is empty",
  );

  // Navigating to a clean new chat with no DOM mentions keeps warnings cleared
  chatTurn.textContent = "Fresh brainstorm session";
  controller.checkRepoMismatch();
  assert.equal(popup.classList.contains("open"), false);
  assert.equal(banner.classList.contains("open"), false);
  assert.equal(trigger.classList.contains("repo-mismatch"), false);

  console.log(
    "PASS: Shadow-DOM mismatch popup UI, non-blocking actions, dismiss-per-tuple, 1-click switch, 1-click permanent bind, immediate rebind clear, and SPA route re-evaluation",
  );
}

console.log("HUD repo mismatch context suite: PASS");
