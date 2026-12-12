// packages/edge-worker/src/utils/encoding.ts
function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  const CHUNK_SIZE = 32768;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

// shared/repoPaths.ts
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
function hasRepoPathIgnoreCase(paths, targetPath) {
  if (!paths || paths.size === 0) return false;
  const canonical = normalizeRepoPath(targetPath);
  if (!canonical) return false;
  if (paths.has(canonical)) return true;
  const lower = canonical.toLowerCase();
  if (paths.has(lower)) return true;
  for (const candidate of paths) {
    if (normalizeRepoPath(candidate).toLowerCase() === lower) {
      return true;
    }
  }
  return false;
}

// packages/edge-worker/src/utils/githubRepo.ts
function parseRepoOwner(repoInput, ownerInput) {
  if (ownerInput && repoInput && !repoInput.includes("/")) {
    return { owner: ownerInput.trim(), repo: repoInput.trim() };
  }
  const parts = repoInput.trim().replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository format "${repoInput}". Expected "owner/repo".`);
  }
  return {
    owner: parts[0],
    repo: parts.slice(1).join("/")
  };
}

// packages/edge-worker/src/utils/githubError.ts
var ClientValidationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ClientValidationError";
  }
};
var UpstreamRequestError = class extends Error {
  httpStatus;
  errorCode;
  retryable;
  constructor(message, httpStatus = 502, errorCode = "UPSTREAM_ERROR", retryable = false) {
    super(message);
    this.name = "UpstreamRequestError";
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
    this.retryable = retryable;
  }
};
var GitHubApiError = class extends Error {
  code;
  httpStatus;
  graphqlTypes;
  actualHeadOid;
  retryable;
  constructor(params) {
    super(params.message);
    this.name = "GitHubApiError";
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.graphqlTypes = params.graphqlTypes || [];
    this.actualHeadOid = params.actualHeadOid;
    this.retryable = params.retryable;
  }
};
function extractConflictingHeadOid(message) {
  if (!message) return void 0;
  const match = message.match(/but it points to ["']?([0-9a-fA-F]{40})["']?/i) || message.match(/branch [^\n]*? is at ["']?([0-9a-fA-F]{40})["']?/i) || message.match(/was at ["']?([0-9a-fA-F]{40})["']? but expected/i);
  return match ? match[1].toLowerCase() : void 0;
}
var BRANCH_PROTECTION_PATTERN = /protected branch|repository rule violations|Changes must be made through a pull request|Required status check|GH006|GH013|push declined due to repository rule|ruleset/i;
var GIT_CONFLICT_PATTERN = /expectedHeadOid|Expected branch to point to|but it points to|fast[- ]forward|Head sha|reference update failed|cannot lock ref|was at [0-9a-f]{7,40} but expected|stale (?:ref|head|branch|commit)|merge conflict/i;
var RATE_LIMIT_PATTERN = /rate limit|secondary rate limit|abuse detection|HTTP error 429/i;
var AUTH_FORBIDDEN_PATTERN = /Bad credentials|Resource not accessible by (?:personal access token|integration)|INSUFFICIENT_SCOPES|requires one of the following scopes|must have push access|write access to repository not granted|without [`'"]?workflow[`'"]? scope|refusing to allow[^\n]*workflow|workflows?:?\s*read and write|HTTP error 401|HTTP error 403/i;
var WORKFLOW_PATH_PATTERN = /(?:^|\/)\.github\/workflows\//i;
var WORKFLOW_PERMISSION_ERROR_PATTERN = /without [`'"]?workflow[`'"]? scope|refusing to allow[^\n]*workflow|workflows?:?\s*read and write|requires[^\n]*[`'"]workflow[`'"]/i;
var NOT_FOUND_404_PATTERN = /HTTP error 404|\b404\b[^\n]*not found|resource not found/i;
function hasWorkflowFilePath(paths) {
  return Array.isArray(paths) && paths.some((p) => typeof p === "string" && WORKFLOW_PATH_PATTERN.test(p));
}
function isWorkflowAuthFailure(body, paths) {
  const touchesWorkflow = hasWorkflowFilePath(paths) || WORKFLOW_PATH_PATTERN.test(body);
  return WORKFLOW_PERMISSION_ERROR_PATTERN.test(body) || (isAuthFailureBody(body) || NOT_FOUND_404_PATTERN.test(body) || REPO_NOT_FOUND_PATTERN.test(body)) && touchesWorkflow;
}
function isAuthFailureBody(body) {
  return AUTH_FORBIDDEN_PATTERN.test(body);
}
function buildAuthFixHint(repo) {
  const repoLabel = repo ? ` for "${repo}"` : "";
  return ` [Actionable Fix: Verify that the Worker's GITHUB_PAT / GITHUB_TOKEN has "Contents: Read and write" permission and repository access${repoLabel}.]`;
}
function buildWorkflowAuthFixHint(repo) {
  const repoLabel = repo ? ` for "${repo}"` : "";
  return ` [Actionable Fix: Modifying ".github/workflows/*" requires the "Workflows: Read and write" repository permission (Fine-grained PAT) or the "workflow" scope (Classic PAT) in addition to "Contents: Read and write" on the Worker's GITHUB_PAT / GITHUB_TOKEN${repoLabel}.]`;
}
function buildPullRequestAuthFixHint(repo) {
  const repoLabel = repo ? ` for "${repo}"` : "";
  return ` [Actionable Fix: Creating or merging Pull Requests requires "Pull requests: Read and write" permission (Fine-grained PAT) or the "repo" scope (Classic PAT) on the Worker's GITHUB_PAT / GITHUB_TOKEN${repoLabel}.]`;
}
function isRateLimitBody(body) {
  return RATE_LIMIT_PATTERN.test(body);
}
function buildRateLimitHint(repo) {
  const repoLabel = repo ? ` for "${repo}"` : "";
  return ` [Actionable Fix: GitHub API rate limit reached${repoLabel}. Wait 30-60 seconds and retry.]`;
}
function buildForbiddenFixHint(repo) {
  const repoLabel = repo ? ` for "${repo}"` : "";
  return ` [Actionable Fix: Verify that the Worker's GITHUB_PAT / GITHUB_TOKEN has "Contents: Read and write" permission${repoLabel}, that SSO is authorized for the organization, that the token can access the repository, and that the GitHub rate limit is not exhausted.]`;
}
var REPO_NOT_FOUND_PATTERN = /Could not resolve to a Repository|Repository .* was not found|not accessible with the provided token/i;
var BRANCH_NOT_FOUND_PATTERN = /Branch .* was not found|Reference does not exist|ref .* not found/i;
function classifyGitHubError(err, context) {
  const rawMessage = err instanceof Error ? err.message : String(err || "Unknown GitHub error");
  const errName = err instanceof Error ? err.name : "";
  const graphqlTypes = err instanceof GitHubApiError ? err.graphqlTypes.map((t) => t.toUpperCase()) : [];
  const actualHeadOid = (err instanceof GitHubApiError ? err.actualHeadOid : void 0) || extractConflictingHeadOid(rawMessage);
  if (BRANCH_PROTECTION_PATTERN.test(rawMessage)) {
    const branchLabel = context?.branch ? `"${context.branch}"` : "the target branch";
    const hint = ` [Actionable Fix: Branch ${branchLabel} is protected by GitHub branch protection or rulesets. Set a separate "Target Branch" (e.g. "feature/patch") in the HUD to commit to a new branch and open a Pull Request.]`;
    return {
      code: "BRANCH_PROTECTED",
      httpStatus: 403,
      patchStatus: "ERROR",
      message: rawMessage.includes("Actionable Fix:") ? rawMessage : `${rawMessage}${hint}`,
      retryable: false
    };
  }
  if (errName === "BranchNotFoundError" || BRANCH_NOT_FOUND_PATTERN.test(rawMessage)) {
    return {
      code: "BRANCH_NOT_FOUND",
      httpStatus: 404,
      patchStatus: "ERROR",
      message: rawMessage,
      retryable: false
    };
  }
  if (graphqlTypes.includes("RATE_LIMITED") || RATE_LIMIT_PATTERN.test(rawMessage)) {
    const hint = " [Actionable Fix: GitHub API rate limit reached. Wait 30-60 seconds and retry.]";
    return {
      code: "RATE_LIMITED",
      httpStatus: 429,
      patchStatus: "ERROR",
      message: rawMessage.includes("Actionable Fix:") ? rawMessage : `${rawMessage}${hint}`,
      retryable: true
    };
  }
  const touchesWorkflowPath = hasWorkflowFilePath(context?.paths) || WORKFLOW_PATH_PATTERN.test(rawMessage);
  const isWorkflowMessage = WORKFLOW_PERMISSION_ERROR_PATTERN.test(rawMessage);
  const isAuthForbidden = graphqlTypes.includes("INSUFFICIENT_SCOPES") || graphqlTypes.includes("FORBIDDEN") || AUTH_FORBIDDEN_PATTERN.test(rawMessage) || err instanceof GitHubApiError && (err.httpStatus === 401 || err.httpStatus === 403);
  const isNotFoundStatus = graphqlTypes.includes("NOT_FOUND") || REPO_NOT_FOUND_PATTERN.test(rawMessage) || NOT_FOUND_404_PATTERN.test(rawMessage) || err instanceof GitHubApiError && err.httpStatus === 404;
  if (isWorkflowMessage || touchesWorkflowPath && (isAuthForbidden || isNotFoundStatus)) {
    const hint = buildWorkflowAuthFixHint(context?.repo);
    const cleanedMessage = rawMessage.replace(/\s*\[Actionable Fix:[^\]]*\]/g, "");
    return {
      code: "AUTH_FORBIDDEN",
      httpStatus: /HTTP error 401|Bad credentials/i.test(rawMessage) ? 401 : 403,
      patchStatus: "ERROR",
      message: `${cleanedMessage}${hint}`,
      retryable: false
    };
  }
  if (graphqlTypes.includes("NOT_FOUND") || REPO_NOT_FOUND_PATTERN.test(rawMessage)) {
    return {
      code: "REPO_NOT_FOUND",
      httpStatus: 404,
      patchStatus: "ERROR",
      message: rawMessage,
      retryable: false
    };
  }
  if (isAuthForbidden) {
    const isPullRequestOp = context?.operation === "pull_request" || /GitHub REST (?:create PR|merge PR|list pulls) HTTP error (?:401|403)/i.test(rawMessage);
    const hint = isPullRequestOp ? buildPullRequestAuthFixHint(context?.repo) : buildAuthFixHint(context?.repo);
    return {
      code: "AUTH_FORBIDDEN",
      httpStatus: /HTTP error 401|Bad credentials/i.test(rawMessage) ? 401 : 403,
      patchStatus: "ERROR",
      message: rawMessage.includes("Actionable Fix:") ? rawMessage : `${rawMessage}${hint}`,
      retryable: false
    };
  }
  if (err instanceof GitHubApiError && err.code === "GIT_CONFLICT" || GIT_CONFLICT_PATTERN.test(rawMessage)) {
    return {
      code: "GIT_CONFLICT",
      httpStatus: 409,
      patchStatus: "GIT_CONFLICT",
      message: rawMessage,
      actualHeadOid,
      retryable: true
    };
  }
  if (graphqlTypes.includes("UNPROCESSABLE") || /HTTP error 422|UNPROCESSABLE/i.test(rawMessage)) {
    return {
      code: "VALIDATION_FAILED",
      httpStatus: 422,
      patchStatus: "ERROR",
      message: rawMessage,
      retryable: false
    };
  }
  return {
    code: "UPSTREAM_ERROR",
    httpStatus: err instanceof GitHubApiError ? err.httpStatus : 502,
    patchStatus: "ERROR",
    message: rawMessage,
    retryable: true
  };
}
function createGitHubHttpError(status, statusText, bodyText) {
  const message = `GitHub GraphQL HTTP error ${status} (${statusText}): ${bodyText}`;
  const classified = classifyGitHubError(new Error(message));
  return new GitHubApiError({
    message,
    code: classified.code,
    httpStatus: status >= 400 ? status : classified.httpStatus,
    actualHeadOid: classified.actualHeadOid,
    retryable: status === 429 || status >= 500 || classified.retryable
  });
}
function createGitHubGraphQLError(errors) {
  const msg = errors.map((e) => e?.message || "Unknown GraphQL error").join(" | ");
  const graphqlTypes = errors.map((e) => typeof e?.type === "string" ? e.type.trim() : "").filter(Boolean);
  const message = `GitHub GraphQL error: ${msg}`;
  const probe = new GitHubApiError({
    message,
    code: "UPSTREAM_ERROR",
    httpStatus: 502,
    graphqlTypes,
    actualHeadOid: extractConflictingHeadOid(msg),
    retryable: false
  });
  const classified = classifyGitHubError(probe);
  return new GitHubApiError({
    message,
    code: classified.code,
    httpStatus: classified.httpStatus,
    graphqlTypes,
    actualHeadOid: classified.actualHeadOid,
    retryable: classified.retryable
  });
}

// packages/edge-worker/src/utils/githubGraphQL.ts
var GITHUB_GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
var BranchNotFoundError = class extends Error {
  defaultBranch;
  constructor(owner, repo, branch, defaultBranch) {
    super(`Branch "${branch}" was not found in repository "${owner}/${repo}".`);
    this.name = "BranchNotFoundError";
    this.defaultBranch = defaultBranch || void 0;
  }
};
async function executeGraphQL(query, variables, token) {
  const res = await fetch(GITHUB_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ query, variables })
  });
  if (!res.ok) {
    const text = await res.text();
    throw createGitHubHttpError(res.status, res.statusText, text);
  }
  const json = await res.json();
  if (json.errors && json.errors.length > 0) {
    throw createGitHubGraphQLError(json.errors);
  }
  return json.data;
}
async function getBranchHeadOid(owner, repo, branch, token) {
  const qualifiedBranch = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
  const query = `
    query GetBranchHead($owner: String!, $repo: String!, $branch: String!) {
      repository(owner: $owner, name: $repo) {
        id
        ref(qualifiedName: $branch) { name target { oid } }
        defaultBranchRef { name target { oid } }
      }
    }
  `;
  const data = await executeGraphQL(query, { owner, repo, branch: qualifiedBranch }, token);
  const repository = data?.repository;
  if (!repository) {
    throw new Error(`Repository "${owner}/${repo}" was not found or is not accessible with the provided token.`);
  }
  if (repository.ref?.target?.oid) {
    return {
      headOid: repository.ref.target.oid,
      resolvedBranch: repository.ref.name,
      repositoryId: repository.id
    };
  }
  if (!branch && repository.defaultBranchRef?.target?.oid) {
    return {
      headOid: repository.defaultBranchRef.target.oid,
      resolvedBranch: repository.defaultBranchRef.name,
      repositoryId: repository.id
    };
  }
  throw new BranchNotFoundError(owner, repo, branch || qualifiedBranch, repository.defaultBranchRef?.name);
}
async function createBranchRef(owner, repo, branchName, oid, token, repositoryId) {
  const cleanBranch = branchName.replace(/^refs\/heads\//, "");
  const qualifiedName = `refs/heads/${cleanBranch}`;
  if (repositoryId) {
    const mutation = `
      mutation CreateRef($input: CreateRefInput!) {
        createRef(input: $input) { ref { name target { oid } } }
      }
    `;
    try {
      const data = await executeGraphQL(mutation, { input: { repositoryId, name: qualifiedName, oid } }, token);
      const ref = data?.createRef?.ref;
      if (ref?.name) return { refName: ref.name, oid: ref.target?.oid || oid };
    } catch {
    }
  }
  const restUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`;
  const res = await fetch(restUrl, {
    method: "POST",
    headers: {
      "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ ref: qualifiedName, sha: oid })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw createGitHubHttpError(res.status, res.statusText, errText);
  }
  const json = await res.json();
  return { refName: json.ref, oid: json.object?.sha || oid };
}
async function fetchFileContent(owner, repo, branch, path, token) {
  const expression = `${branch}:${path}`;
  const query = `
    query GetFileBlob($owner: String!, $repo: String!, $expression: String!) {
      repository(owner: $owner, name: $repo) {
        object(expression: $expression) {
          ... on Blob {
            text
            isTruncated
          }
        }
      }
    }
  `;
  try {
    const data = await executeGraphQL(query, { owner, repo, expression }, token);
    const blob = data?.repository?.object;
    if (blob && typeof blob.text === "string" && !blob.isTruncated) {
      return blob.text;
    }
  } catch {
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const restUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(restUrl, {
    headers: {
      "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.raw+json"
    }
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch file "${path}" from "${owner}/${repo}" on branch "${branch}": HTTP ${res.status}`);
  }
  return await res.text();
}

// packages/edge-worker/src/utils/githubBatchRead.ts
async function fetchMultipleFilesViaGraphQL(arg1, arg2, arg3, arg4, arg5) {
  let owner;
  let repo;
  let branch;
  let paths;
  let token;
  if (typeof arg1 === "object" && arg1 !== null) {
    const parsed = parseRepoOwner(arg1.repo);
    owner = parsed.owner;
    repo = parsed.repo;
    branch = arg1.branch;
    paths = arg1.paths;
    token = arg1.token;
  } else if (Array.isArray(arg3) && typeof arg4 === "string") {
    const parsed = parseRepoOwner(arg1);
    owner = parsed.owner;
    repo = parsed.repo;
    branch = arg2;
    paths = arg3;
    token = arg4;
  } else {
    owner = arg1;
    repo = arg2;
    branch = arg3;
    paths = arg4;
    token = arg5;
  }
  const uniquePaths = Array.from(new Set(paths.map((p) => normalizeRepoPath(p)))).filter(Boolean);
  const result = {};
  if (uniquePaths.length === 0) {
    return result;
  }
  const varDefs = ["$owner: String!", "$repo: String!"];
  const fields = [];
  const variables = { owner, repo };
  uniquePaths.forEach((p, idx) => {
    const varName = `exp_${idx}`;
    varDefs.push(`$${varName}: String!`);
    variables[varName] = `${branch}:${p}`;
    fields.push(`
      f${idx}: object(expression: $${varName}) {
        ... on Blob {
          text
          isTruncated
        }
      }
    `);
  });
  const query = `
    query BatchGetFileBlobs(${varDefs.join(", ")}) {
      repository(owner: $owner, name: $repo) {
        ${fields.join("\n")}
      }
    }
  `;
  const data = await executeGraphQL(query, variables, token);
  const repoObj = data?.repository;
  if (!repoObj) {
    throw new Error(`Repository "${owner}/${repo}" was not found or is not accessible.`);
  }
  const MAX_TRUNCATED_FETCH_CONCURRENCY = 6;
  const truncatedPaths = [];
  for (let idx = 0; idx < uniquePaths.length; idx++) {
    const p = uniquePaths[idx];
    const blob = repoObj[`f${idx}`];
    if (!blob) {
      result[p] = null;
    } else if (blob.isTruncated) {
      truncatedPaths.push(p);
    } else {
      result[p] = typeof blob.text === "string" ? blob.text : null;
    }
  }
  let nextTruncatedIndex = 0;
  const workerCount = Math.min(MAX_TRUNCATED_FETCH_CONCURRENCY, truncatedPaths.length);
  const fallbackWorkers = Array.from({ length: workerCount }, async () => {
    while (nextTruncatedIndex < truncatedPaths.length) {
      const path = truncatedPaths[nextTruncatedIndex++];
      result[path] = await fetchFileContent(owner, repo, branch, path, token);
    }
  });
  await Promise.all(fallbackWorkers);
  return result;
}

// packages/edge-worker/src/utils/githubCommit.ts
async function createCommitOnBranch(owner, repo, branch, expectedHeadOid, message, additions, deletions, token) {
  const mutation = `
    mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
      createCommitOnBranch(input: $input) {
        commit {
          oid
          url
          messageHeadline
        }
      }
    }
  `;
  const headline = message.split("\n")[0].trim();
  const body = message.includes("\n") ? message.split("\n").slice(1).join("\n").trim() : void 0;
  const fileChanges = {};
  if (additions.length > 0) {
    fileChanges.additions = additions.map((addition) => ({
      ...addition,
      path: normalizeRepoPath(addition.path)
    }));
  }
  if (deletions.length > 0) {
    fileChanges.deletions = deletions.map((deletion) => ({
      path: normalizeRepoPath(deletion.path)
    }));
  }
  const cleanBranch = branch.replace(/^refs\/heads\//, "");
  const variables = {
    input: {
      branch: {
        repositoryNameWithOwner: `${owner}/${repo}`,
        branchName: cleanBranch
      },
      expectedHeadOid,
      message: {
        headline,
        body: body || null
      },
      fileChanges
    }
  };
  const data = await executeGraphQL(mutation, variables, token);
  const commit = data?.createCommitOnBranch?.commit;
  if (!commit?.oid) {
    throw new Error("createCommitOnBranch did not return commit information.");
  }
  return {
    oid: commit.oid,
    url: commit.url,
    messageHeadline: commit.messageHeadline
  };
}
async function commitSingleFileViaGraphQL(arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8) {
  if (typeof arg1 === "object" && arg1 !== null) {
    const { owner: owner2, repo: repo2 } = parseRepoOwner(arg1.repo);
    const encoded2 = utf8ToBase64(arg1.content);
    return createCommitOnBranch(
      owner2,
      repo2,
      arg1.branch,
      arg1.expectedHeadOid,
      arg1.commitMessage,
      [{ path: arg1.path, contents: encoded2 }],
      [],
      arg1.token
    );
  }
  if (typeof arg8 === "string") {
    const encoded2 = utf8ToBase64(arg6);
    return createCommitOnBranch(
      arg1,
      arg2,
      arg3,
      arg4,
      arg7,
      [{ path: arg5, contents: encoded2 }],
      [],
      arg8
    );
  }
  const { owner, repo } = parseRepoOwner(arg1);
  const encoded = utf8ToBase64(arg5);
  return createCommitOnBranch(
    owner,
    repo,
    arg2,
    arg3,
    arg6,
    [{ path: arg4, contents: encoded }],
    [],
    arg7
  );
}

// packages/edge-worker/src/modules/branchResolver.ts
var normalizeBranch = (branch) => branch.replace(/^refs\/heads\//, "");
async function resolveOrCreateTarget(params) {
  let targetInfo = params.sourceInfo;
  let createdBranch = false;
  try {
    targetInfo = await getBranchHeadOid(params.owner, params.repo, params.effectiveTargetBranch, params.githubToken);
    return { targetInfo, createdBranch };
  } catch (err) {
    if (!(err instanceof BranchNotFoundError)) {
      throw err;
    }
    if (params.expectedTargetHeadOid) {
      throw err;
    } else if (params.dryRun) {
      targetInfo = {
        headOid: params.baseOidForCreate,
        resolvedBranch: normalizeBranch(params.effectiveTargetBranch),
        repositoryId: params.sourceInfo.repositoryId
      };
      return { targetInfo, createdBranch: false, simulatedMissingTarget: true };
    } else if (params.createBranchIfNeeded === false) {
      throw err;
    } else {
      try {
        const createdRef = await createBranchRef(
          params.owner,
          params.repo,
          params.effectiveTargetBranch,
          params.baseOidForCreate,
          params.githubToken,
          params.sourceInfo.repositoryId
        );
        createdBranch = true;
        targetInfo = {
          headOid: createdRef.oid || params.baseOidForCreate,
          resolvedBranch: normalizeBranch(params.effectiveTargetBranch),
          repositoryId: params.sourceInfo.repositoryId
        };
        return { targetInfo, createdBranch };
      } catch (createErr) {
        try {
          targetInfo = await getBranchHeadOid(
            params.owner,
            params.repo,
            params.effectiveTargetBranch,
            params.githubToken
          );
          return { targetInfo, createdBranch: false };
        } catch (resolveErr) {
          throw createErr;
        }
      }
    }
  }
}

// packages/edge-worker/src/modules/gitOrchestrator.ts
function toUpstreamError(err, repoSlug, branch, messagePrefix, options) {
  const classified = classifyGitHubError(err, {
    repo: repoSlug,
    branch,
    ...options?.operation ? { operation: options.operation } : {},
    ...options?.paths ? { paths: options.paths } : {}
  });
  const prefixedMessage = `${messagePrefix}${classified.message}`;
  return {
    kind: "UPSTREAM_ERROR",
    httpStatus: classified.httpStatus,
    errorCode: classified.code,
    retryable: classified.retryable,
    ...options?.includeTargetBranch ? { targetBranch: branch } : {},
    errorMessage: prefixedMessage,
    rawMessage: options?.preservePrefixInRaw ? prefixedMessage : classified.message
  };
}
async function executeGitPatchPipeline(params) {
  const { owner, repo, baseBranch, effectiveTargetBranch, githubToken } = params;
  const repoSlug = `${owner}/${repo}`;
  const isDistinctTarget = normalizeBranch(effectiveTargetBranch) !== normalizeBranch(baseBranch);
  const allTargetPaths = params.pathsToFetch;
  const canPrefetchSameBranch = !isDistinctTarget && Boolean(params.expectedHeadOid) && allTargetPaths.length > 0;
  const headPromise = getBranchHeadOid(owner, repo, baseBranch, githubToken);
  const filesPromise = canPrefetchSameBranch ? fetchMultipleFilesViaGraphQL(owner, repo, params.expectedHeadOid, allTargetPaths, githubToken) : void 0;
  filesPromise?.catch(() => void 0);
  let sourceInfo;
  try {
    sourceInfo = await headPromise;
  } catch (err) {
    return toUpstreamError(err, repoSlug, baseBranch, `Failed to resolve branch "${baseBranch}": `);
  }
  let headMoved = false;
  let headMovedBranch;
  let previousHeadOid;
  let sourceHeadStale = false;
  if (params.expectedHeadOid && sourceInfo.headOid !== params.expectedHeadOid) {
    if (!params.dryRun) {
      return {
        kind: "GIT_CONFLICT",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        newHeadOid: sourceInfo.headOid,
        errorMessage: `Expected HEAD "${params.expectedHeadOid}" but branch "${sourceInfo.resolvedBranch}" is at "${sourceInfo.headOid}". Branch moved since your last snapshot; retry against the latest HEAD or reload Repo Mix if the same files changed.`
      };
    }
    headMoved = true;
    headMovedBranch = sourceInfo.resolvedBranch;
    previousHeadOid = params.expectedHeadOid;
    sourceHeadStale = true;
  }
  let prefetchedFiles;
  if (filesPromise && !sourceHeadStale) {
    try {
      prefetchedFiles = await filesPromise;
    } catch (err) {
      return toUpstreamError(err, repoSlug, baseBranch, "Batch fetch failed for target files: ");
    }
  }
  let targetInfo = sourceInfo;
  let createdBranch = false;
  let targetBranchPendingCreate = false;
  if (isDistinctTarget) {
    try {
      const resolved = await resolveOrCreateTarget({
        owner,
        repo,
        baseBranch,
        effectiveTargetBranch,
        sourceInfo,
        expectedTargetHeadOid: params.expectedTargetHeadOid,
        createBranchIfNeeded: params.createBranchIfNeeded,
        dryRun: params.dryRun,
        githubToken,
        baseOidForCreate: params.dryRun ? sourceInfo.headOid : params.expectedHeadOid || sourceInfo.headOid
      });
      targetInfo = resolved.targetInfo;
      createdBranch = resolved.createdBranch;
      targetBranchPendingCreate = Boolean(resolved.simulatedMissingTarget);
    } catch (err) {
      if (!(err instanceof BranchNotFoundError)) {
        return toUpstreamError(
          err,
          repoSlug,
          effectiveTargetBranch,
          `Failed to resolve target branch "${effectiveTargetBranch}": `
        );
      }
      if (params.expectedTargetHeadOid) {
        return {
          kind: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          targetBranch: normalizeBranch(effectiveTargetBranch),
          errorMessage: `Target branch "${effectiveTargetBranch}" no longer exists at expected HEAD "${params.expectedTargetHeadOid}".`
        };
      }
      if (params.createBranchIfNeeded === false) {
        return {
          kind: "BRANCH_NOT_FOUND_DISALLOWED",
          errorMessage: `Target branch "${effectiveTargetBranch}" does not exist and createBranchIfNeeded is false.`
        };
      }
      return toUpstreamError(
        err,
        repoSlug,
        effectiveTargetBranch,
        `Target branch "${effectiveTargetBranch}" does not exist and could not be created: `
      );
    }
    if (params.expectedTargetHeadOid && targetInfo.headOid !== params.expectedTargetHeadOid) {
      if (!params.dryRun) {
        return {
          kind: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          newHeadOid: targetInfo.headOid,
          targetBranch: targetInfo.resolvedBranch,
          errorMessage: `Expected target HEAD "${params.expectedTargetHeadOid}" but branch "${targetInfo.resolvedBranch}" is at "${targetInfo.headOid}".`
        };
      }
      headMoved = true;
      headMovedBranch = targetInfo.resolvedBranch;
      previousHeadOid = params.expectedTargetHeadOid;
    }
  }
  const commitBranch = targetInfo.resolvedBranch;
  const commitExpectedHeadOid = targetInfo.headOid;
  let existingFiles;
  if (prefetchedFiles !== void 0) {
    existingFiles = prefetchedFiles;
  } else if (allTargetPaths.length === 0) {
    existingFiles = {};
  } else {
    try {
      existingFiles = await fetchMultipleFilesViaGraphQL(
        owner,
        repo,
        commitExpectedHeadOid,
        allTargetPaths,
        githubToken
      );
    } catch (err) {
      return toUpstreamError(err, repoSlug, commitBranch, "Batch fetch failed for target files: ");
    }
  }
  const decision = await params.onApply({
    existingFiles,
    sourceInfo,
    targetInfo,
    commitBranch,
    commitExpectedHeadOid,
    createdBranch,
    isDistinctTarget,
    headMoved,
    headMovedBranch,
    previousHeadOid,
    targetBranchPendingCreate
  });
  if (decision.kind === "EARLY_RETURN") {
    return { kind: "EARLY_RETURN", response: decision.response };
  }
  try {
    const commitResult = await createCommitOnBranch(
      owner,
      repo,
      commitBranch,
      commitExpectedHeadOid,
      decision.commitMessage,
      decision.additions,
      decision.deletions,
      githubToken
    );
    const compareUrl = `https://github.com/${repoSlug}/compare/${sourceInfo.resolvedBranch}...${commitBranch}?expand=1`;
    return {
      kind: "COMMITTED",
      commit: commitResult,
      previousHeadOid: commitExpectedHeadOid,
      newHeadOid: commitResult.oid,
      commitUrl: commitResult.url,
      sourceBranch: sourceInfo.resolvedBranch,
      targetBranch: commitBranch,
      createdBranch,
      isDistinctTarget,
      pullRequestUrl: isDistinctTarget ? compareUrl : void 0,
      filesChanged: decision.additions.length + decision.deletions.length
    };
  } catch (err) {
    const touchedPaths = [...decision.additions.map((a) => a.path), ...decision.deletions.map((d) => d.path)];
    const classified = classifyGitHubError(err, {
      repo: repoSlug,
      branch: commitBranch,
      operation: "commit",
      paths: touchedPaths
    });
    if (classified.code === "GIT_CONFLICT") {
      const latestHead = classified.actualHeadOid ? { headOid: classified.actualHeadOid } : await getBranchHeadOid(owner, repo, commitBranch, githubToken).catch(() => ({
        headOid: commitExpectedHeadOid
      }));
      return {
        kind: "GIT_CONFLICT",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        newHeadOid: latestHead.headOid,
        ...isDistinctTarget ? { targetBranch: commitBranch } : {},
        errorMessage: classified.message
      };
    }
    return toUpstreamError(err, repoSlug, commitBranch, "Commit execution failed: ", {
      operation: "commit",
      paths: touchedPaths,
      includeTargetBranch: isDistinctTarget,
      preservePrefixInRaw: true
    });
  }
}

// packages/edge-worker/src/modules/searchReplace.ts
var LLM_PLACEHOLDER_PATTERNS = [
  /\/\/\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /#\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /\/\*\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*\*\//i,
  /<!--\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*-->/i,
  /\.{3,}\s*(?:existing|rest of)\s*code\s*\.{3,}/i,
  /\/\/\s*\.{3,}\s*$/m
];
function validateNoPlaceholders(content, filePath) {
  const examplePlaceholder = "// ... existing code ...";
  for (const pattern of LLM_PLACEHOLDER_PATTERNS) {
    if (pattern.test(content)) {
      throw new Error(
        `Hard Guardrail Rejection: File "${filePath}" contains forbidden LLM placeholder text (e.g. "${examplePlaceholder}"). Commit rejected to prevent accidental code truncation.`
      );
    }
  }
}
function checkPlaceholderErrors(content, filePath) {
  const errors = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const unquotedLine = line.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, "");
    for (const pattern of LLM_PLACEHOLDER_PATTERNS) {
      if (pattern.test(unquotedLine)) {
        errors.push({
          file: filePath,
          stage: "CUSTOM_RULE",
          line: i + 1,
          message: `Forbidden LLM placeholder pattern detected: "${line.trim()}"`,
          codeSnippet: line.trim()
        });
        break;
      }
    }
  }
  return errors;
}
function parseSearchReplaceBlocks(text) {
  const blocks = [];
  const regex = /<{5,9}\s*(?:SEARCH|ORIGINAL|HEAD)?\r?\n([\s\S]*?)\r?\n={5,9}\r?\n([\s\S]*?)\r?\n>{5,9}\s*(?:REPLACE|MODIFIED|UPDATED)?/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    blocks.push({
      search: match[1],
      replace: match[2]
    });
  }
  return blocks;
}
function applySearchReplace(original, search, replace, filePath = "") {
  if (original.includes(search)) {
    return original.replace(search, () => replace);
  }
  const normOriginal = original.replace(/\r\n/g, "\n");
  const normSearch = search.replace(/\r\n/g, "\n");
  const normReplace = replace.replace(/\r\n/g, "\n");
  if (normOriginal.includes(normSearch)) {
    const updated = normOriginal.replace(normSearch, () => normReplace);
    if (original.includes("\r\n")) {
      return updated.replace(/\n/g, "\r\n");
    }
    return updated;
  }
  const origLines = normOriginal.split("\n");
  const searchLines = normSearch.split("\n");
  let matchStart = -1;
  for (let i = 0; i <= origLines.length - searchLines.length; i++) {
    let matches = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (origLines[i + j].trim() !== searchLines[j].trim()) {
        matches = false;
        break;
      }
    }
    if (matches) {
      matchStart = i;
      break;
    }
  }
  if (matchStart !== -1) {
    const before = origLines.slice(0, matchStart).join("\n");
    const after = origLines.slice(matchStart + searchLines.length).join("\n");
    const updated = (before ? before + "\n" : "") + normReplace + (after ? "\n" + after : "");
    if (original.includes("\r\n")) {
      return updated.replace(/\n/g, "\r\n");
    }
    return updated;
  }
  const snippet = search.length > 200 ? `${search.slice(0, 200)}...` : search;
  throw new Error(`Search block could not be resolved for file "${filePath}". Target snippet:
${snippet}`);
}

// packages/edge-worker/src/modules/patchDiagnostics.ts
var FULL_FILE_MAX_LINES = 140;
var FULL_FILE_MAX_CHARS = 4500;
var MAX_FILE_CONTEXT_CHARS = 4800;
var MAX_TOTAL_CONTEXT_CHARS = 16e3;
var MAX_DIAGNOSTIC_FILE_CHARS = 2e5;
var CONTEXT_PADDING_LINES = 8;
var FALLBACK_HEAD_LINES = 60;
var MAX_CANDIDATE_STARTS = 320;
function stripTargetSnippetTail(message) {
  return message.replace(/\s*Target snippet:\r?\n[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, "").trim();
}
function compactSnippetPreview(text, maxChars = 140) {
  const normalized = text.replace(/\r\n/g, "\n");
  const nonEmpty = normalized.split("\n").map((l) => l.trim()).filter(Boolean);
  const preview = (nonEmpty.length > 0 ? nonEmpty.slice(0, 2) : [normalized.trim()]).join("\n");
  if (preview.length <= maxChars) return preview;
  return maxChars <= 3 ? preview.slice(0, maxChars) : `${preview.slice(0, maxChars - 3)}...`;
}
var normLine = (line) => line.trim().replace(/\s+/g, " ");
var tokenize = (text) => text.match(/[A-Za-z0-9_$]+/g) ?? [];
function jaccardSimilarity(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) if (setB.has(item)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
function collectCandidateStarts(normFileLines, fileLineTokens, normSearchLines, searchTokens, windowLen) {
  const maxStart = Math.max(0, normFileLines.length - windowLen);
  if (maxStart <= MAX_CANDIDATE_STARTS) return Array.from({ length: maxStart + 1 }, (_, i) => i);
  const lineIndex = /* @__PURE__ */ new Map();
  for (let i = 0; i < normFileLines.length; i++) {
    const key = normFileLines[i];
    if (key) {
      const list = lineIndex.get(key);
      if (list) list.push(i);
      else lineIndex.set(key, [i]);
    }
  }
  const candidates = /* @__PURE__ */ new Set();
  for (let j = 0; j < normSearchLines.length && candidates.size < MAX_CANDIDATE_STARTS; j++) {
    for (const hit of lineIndex.get(normSearchLines[j]) ?? []) {
      candidates.add(Math.max(0, Math.min(maxStart, hit - j)));
      if (candidates.size >= MAX_CANDIDATE_STARTS) break;
    }
  }
  if (candidates.size < 24 && searchTokens.length > 0) {
    const searchSet = new Set(searchTokens.filter((t) => t.length >= 3));
    const half = Math.floor(windowLen / 2);
    for (let i = 0; i < fileLineTokens.length && candidates.size < MAX_CANDIDATE_STARTS; i++) {
      if (fileLineTokens[i].some((t) => searchSet.has(t))) candidates.add(Math.max(0, Math.min(maxStart, i - half)));
    }
  }
  if (candidates.size === 0) {
    const step = Math.max(1, Math.floor(maxStart / MAX_CANDIDATE_STARTS));
    for (let i = 0; i <= maxStart; i += step) candidates.add(i);
  }
  return Array.from(candidates);
}
var preparedFileCache = null;
function findClosestSearchMatch(fileContent, search) {
  const normFile = fileContent.replace(/\r\n/g, "\n");
  const normSearch = search.replace(/\r\n/g, "\n");
  const searchLines = normSearch.split("\n");
  const normSearchLines = searchLines.map(normLine);
  const searchTokens = tokenize(normSearch);
  if (!normFile || searchTokens.length === 0 && normSearchLines.every((l) => !l)) {
    return { overlapPct: 0 };
  }
  if (normFile.length > MAX_DIAGNOSTIC_FILE_CHARS) {
    return {
      overlapPct: 0,
      matchHint: "File exceeds closest-match diagnostic cap (200,000 chars); regenerate the patch from a focused RepoMix excerpt."
    };
  }
  if (!preparedFileCache || preparedFileCache.content !== normFile) {
    const cacheLines = normFile.split("\n");
    preparedFileCache = {
      content: normFile,
      fileLines: cacheLines,
      normFileLines: cacheLines.map(normLine),
      fileLineTokens: cacheLines.map(tokenize)
    };
  }
  const { fileLines, normFileLines, fileLineTokens } = preparedFileCache;
  const windowLen = Math.min(searchLines.length, fileLines.length);
  const searchLineTokens = searchLines.map(tokenize);
  const starts = collectCandidateStarts(normFileLines, fileLineTokens, normSearchLines, searchTokens, windowLen);
  let bestStart = 0;
  let bestScore = -1;
  for (const start of starts) {
    let lineSum = 0;
    const windowTokens = [];
    for (let j = 0; j < windowLen; j++) {
      const fTokens = fileLineTokens[start + j];
      windowTokens.push(...fTokens);
      lineSum += normFileLines[start + j] === normSearchLines[j] ? normSearchLines[j] ? 1 : 0.4 : jaccardSimilarity(searchLineTokens[j], fTokens) * 0.85;
    }
    const score = 0.65 * (windowLen > 0 ? lineSum / windowLen : 0) + 0.35 * jaccardSimilarity(searchTokens, windowTokens);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  const overlapPct = Math.max(0, Math.min(100, Math.round(bestScore * 100)));
  if (overlapPct === 0)
    return {
      overlapPct: 0,
      matchHint: "No similar block found in current file."
    };
  const actualLineStart = bestStart + 1;
  const actualLineEnd = bestStart + windowLen;
  let diffDetail = "";
  for (let j = 0; j < windowLen; j++) {
    if (normFileLines[bestStart + j] !== normSearchLines[j]) {
      const exp = compactSnippetPreview(searchLines[j] || "(blank)", 45);
      const act = compactSnippetPreview(fileLines[bestStart + j] || "(blank)", 45);
      diffDetail = `; first diff at line ${bestStart + j + 1}: expected "${exp}" vs actual "${act}"`;
      break;
    }
  }
  return {
    actualLineStart,
    actualLineEnd,
    overlapPct,
    matchHint: `Closest match at lines ${actualLineStart}-${actualLineEnd} (${overlapPct}% overlap)${diffDetail}`
  };
}
function mergeLineWindows(windows, totalLines) {
  if (windows.length === 0) return [{ start: 1, end: Math.min(FALLBACK_HEAD_LINES, totalLines) }];
  const clamped = windows.map((w) => ({
    start: Math.max(1, w.start),
    end: Math.min(totalLines, w.end)
  })).filter((w) => w.start <= w.end).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const w of clamped) {
    const prev = merged[merged.length - 1];
    if (prev && w.start <= prev.end + 2) prev.end = Math.max(prev.end, w.end);
    else merged.push({ ...w });
  }
  return merged;
}
function renderBoundedWindows(lines, windows, maxChars) {
  const totalLines = lines.length;
  const chunks = [];
  let usedChars = 0;
  const lineStart = windows[0]?.start ?? 1;
  let lineEnd = lineStart;
  for (const win of windows) {
    const prefix = chunks.length > 0 ? "\n\n" : "";
    const block = `${prefix}--- [lines ${win.start}-${win.end} of ${totalLines}] ---
${lines.slice(win.start - 1, win.end).join("\n")}`;
    if (usedChars + block.length <= maxChars) {
      chunks.push(block);
      usedChars += block.length;
      lineEnd = win.end;
      continue;
    }
    const available = maxChars - usedChars - prefix.length;
    if (available <= 48) break;
    const fitted = [];
    let endLine = win.start - 1;
    let bodyChars = 0;
    for (let ln = win.start; ln <= win.end; ln++) {
      const lineText = lines[ln - 1];
      const sep = fitted.length > 0 ? 1 : 0;
      const hdrLen = `--- [lines ${win.start}-${ln} of ${totalLines}] ---
`.length;
      if (hdrLen + bodyChars + sep + lineText.length > available) break;
      fitted.push(lineText);
      bodyChars += sep + lineText.length;
      endLine = ln;
    }
    if (fitted.length > 0) {
      chunks.push(`${prefix}--- [lines ${win.start}-${endLine} of ${totalLines}] ---
${fitted.join("\n")}`);
      lineEnd = endLine;
    } else if (chunks.length === 0) {
      const hdr = `--- [lines ${win.start}-${win.start} of ${totalLines}] ---
`;
      if (available > hdr.length) {
        chunks.push(`${hdr}${lines[win.start - 1].slice(0, available - hdr.length)}`);
        lineEnd = win.start;
      }
    }
    break;
  }
  return { content: chunks.join("").slice(0, maxChars), lineStart, lineEnd };
}
function collectErrorLineWindows(fileErrors) {
  const windows = [];
  for (const err of fileErrors) {
    if (typeof err.actualLineStart === "number" && typeof err.actualLineEnd === "number") {
      windows.push({
        start: err.actualLineStart - CONTEXT_PADDING_LINES,
        end: err.actualLineEnd + CONTEXT_PADDING_LINES
      });
    } else if (typeof err.line === "number" && err.line > 0) {
      const openedMatch = (err.message || "").match(/\bopened\s+at\s+line\s+(\d+)/i);
      const openedLine = openedMatch ? parseInt(openedMatch[1], 10) : 0;
      if (openedLine > 0) {
        if (err.line >= openedLine && err.line - openedLine <= 65) {
          windows.push({
            start: openedLine - CONTEXT_PADDING_LINES,
            end: err.line + CONTEXT_PADDING_LINES
          });
        } else {
          windows.push({
            start: openedLine - CONTEXT_PADDING_LINES,
            end: openedLine + CONTEXT_PADDING_LINES
          });
          windows.push({
            start: err.line - CONTEXT_PADDING_LINES,
            end: err.line + CONTEXT_PADDING_LINES
          });
        }
      } else {
        windows.push({
          start: err.line - CONTEXT_PADDING_LINES,
          end: err.line + CONTEXT_PADDING_LINES
        });
      }
    }
  }
  return windows;
}
function computeDiffWindows(liveLines, postLines) {
  const minLen = Math.min(liveLines.length, postLines.length);
  let start = 0;
  while (start < minLen && liveLines[start] === postLines[start]) {
    start++;
  }
  if (start === liveLines.length && start === postLines.length) {
    return [];
  }
  let suffix = 0;
  while (start + suffix < liveLines.length && start + suffix < postLines.length && liveLines[liveLines.length - 1 - suffix] === postLines[postLines.length - 1 - suffix]) {
    suffix++;
  }
  const liveEnd = Math.max(start, liveLines.length - suffix - 1);
  return [
    {
      start: start + 1 - CONTEXT_PADDING_LINES,
      end: liveEnd + 1 + CONTEXT_PADDING_LINES
    }
  ];
}
function buildSingleContext(path, content, rawWindows, fileBudget, source) {
  const lines = content.split("\n");
  const totalLines = lines.length;
  if (totalLines <= FULL_FILE_MAX_LINES && content.length <= FULL_FILE_MAX_CHARS && content.length <= fileBudget) {
    return {
      ctx: {
        path,
        content,
        truncated: false,
        totalLines,
        lineStart: 1,
        lineEnd: totalLines,
        source
      },
      used: content.length
    };
  }
  const windows = mergeLineWindows(rawWindows, totalLines);
  const rendered = renderBoundedWindows(lines, windows, fileBudget);
  if (!rendered.content) return null;
  const coversAll = rendered.lineStart === 1 && rendered.lineEnd === totalLines && windows.length === 1;
  return {
    ctx: {
      path,
      content: rendered.content,
      truncated: !coversAll,
      totalLines,
      lineStart: rendered.lineStart,
      lineEnd: rendered.lineEnd,
      source
    },
    used: rendered.content.length
  };
}
function buildFailedFileContexts(errors, existingFiles, resultingFiles) {
  const errorsByFile = /* @__PURE__ */ new Map();
  for (const err of errors) {
    if (!err.file) continue;
    const list = errorsByFile.get(err.file);
    if (list) list.push(err);
    else errorsByFile.set(err.file, [err]);
  }
  const entries = Array.from(errorsByFile, ([path, fileErrors]) => {
    const rawLive = existingFiles[path];
    const liveRaw = typeof rawLive === "string" && rawLive.length > 0 ? rawLive.replace(/\r\n/g, "\n") : void 0;
    const rawPost = resultingFiles?.[path];
    const postRaw = typeof rawPost === "string" && rawPost.length > 0 ? rawPost.replace(/\r\n/g, "\n") : void 0;
    if (!liveRaw && !postRaw) return null;
    const hasNonSearchError = fileErrors.some((e) => e.stage !== "SEARCH_REPLACE");
    return { path, fileErrors, liveRaw, postRaw, hasNonSearchError };
  }).filter((e) => e !== null);
  const contexts = [];
  let totalUsed = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const remainingTotal = MAX_TOTAL_CONTEXT_CHARS - totalUsed;
    if (remainingTotal < 80) break;
    const fairBudget = Math.max(1200, Math.floor(remainingTotal / (entries.length - idx)));
    const fileBudget = Math.min(MAX_FILE_CONTEXT_CHARS, remainingTotal, fairBudget);
    const { path, fileErrors, liveRaw, postRaw, hasNonSearchError } = entries[idx];
    if (liveRaw) {
      const searchErrors = fileErrors.filter((e) => e.stage === "SEARCH_REPLACE");
      const errorWindows = collectErrorLineWindows(searchErrors);
      const allErrorWindows = hasNonSearchError ? collectErrorLineWindows(fileErrors) : errorWindows;
      const rawWindows = hasNonSearchError && postRaw && postRaw !== liveRaw ? [...errorWindows, ...computeDiffWindows(liveRaw.split("\n"), postRaw.split("\n"))] : allErrorWindows;
      const built = buildSingleContext(path, liveRaw, rawWindows, fileBudget, "live");
      if (built) {
        contexts.push(built.ctx);
        totalUsed += built.used;
      }
    } else if (postRaw) {
      const built = buildSingleContext(path, postRaw, collectErrorLineWindows(fileErrors), fileBudget, "post_patch");
      if (built) {
        contexts.push(built.ctx);
        totalUsed += built.used;
      }
    }
  }
  const secondaryEntries = entries.filter(
    (e) => e.hasNonSearchError && e.liveRaw && e.postRaw && e.postRaw !== e.liveRaw
  );
  for (let idx = 0; idx < secondaryEntries.length; idx++) {
    const remainingTotal = MAX_TOTAL_CONTEXT_CHARS - totalUsed;
    if (remainingTotal < 160) break;
    const fairBudget = Math.max(1200, Math.floor(remainingTotal / (secondaryEntries.length - idx)));
    const fileBudget = Math.min(MAX_FILE_CONTEXT_CHARS, remainingTotal, fairBudget);
    const { path, postRaw, fileErrors } = secondaryEntries[idx];
    const built = buildSingleContext(path, postRaw, collectErrorLineWindows(fileErrors), fileBudget, "post_patch");
    if (built) {
      contexts.push(built.ctx);
      totalUsed += built.used;
    }
  }
  return contexts;
}

// packages/edge-worker/src/modules/preflightRules.ts
var MAX_FORBID_PATTERNS = 25;
var MAX_FORBID_PATTERN_LENGTH = 200;
var MAX_REQUIRE_EXPORTS_SYMBOLS = 50;
var JS_IDENTIFIER_RE = /^[$A-Z_a-z][$\w]*$/;
function escapeRegexLiteral(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function hasNestedQuantifier(pattern) {
  const groupHasQuantifier = [];
  let inCharClass = false;
  let escaped = false;
  let prevWasQuantifier = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      prevWasQuantifier = false;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      groupHasQuantifier.push(false);
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ")") {
      const innerHasQuant = groupHasQuantifier.pop() ?? false;
      const next = pattern[i + 1];
      const groupQuantified = next === "+" || next === "*" || next === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i + 1));
      if (innerHasQuant && groupQuantified) return true;
      if ((innerHasQuant || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "?" && prevWasQuantifier) continue;
    const isBraceQuant = ch === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i));
    if (ch === "+" || ch === "*" || isBraceQuant) {
      if (prevWasQuantifier) return true;
      if (groupHasQuantifier.length > 0) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      if (isBraceQuant) {
        const closeIdx = pattern.indexOf("}", i);
        if (closeIdx !== -1) i = closeIdx;
      }
      prevWasQuantifier = true;
      continue;
    }
    prevWasQuantifier = false;
  }
  return false;
}
function runBuiltinPreflightRules(files, preflight) {
  const errors = [];
  if (!preflight) {
    return errors;
  }
  if (Array.isArray(preflight.forbidPatterns) && preflight.forbidPatterns.length > 0) {
    if (preflight.forbidPatterns.length > MAX_FORBID_PATTERNS) {
      errors.push({
        file: "preflight.forbidPatterns",
        stage: "CUSTOM_RULE",
        message: `Too many forbidPatterns (${preflight.forbidPatterns.length}); maximum is ${MAX_FORBID_PATTERNS}. Only the first ${MAX_FORBID_PATTERNS} patterns were evaluated.`
      });
    }
    const patterns = preflight.forbidPatterns.slice(0, MAX_FORBID_PATTERNS);
    const fileLines = files.map((file) => ({
      path: file.path,
      lines: file.content.split("\n")
    }));
    for (const pat of patterns) {
      if (typeof pat !== "string" || pat.length === 0) {
        continue;
      }
      if (pat.length > MAX_FORBID_PATTERN_LENGTH) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Forbidden pattern exceeds maximum length (${MAX_FORBID_PATTERN_LENGTH} chars).`
        });
        continue;
      }
      if (hasNestedQuantifier(pat)) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Unsafe forbidden pattern "${pat}" rejected (nested or repeated quantifier).`
        });
        continue;
      }
      let rx;
      try {
        rx = new RegExp(pat);
      } catch {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Invalid forbidden pattern regex "${pat}".`
        });
        continue;
      }
      for (const file of fileLines) {
        for (let i = 0; i < file.lines.length; i++) {
          const line = file.lines[i];
          if (rx.test(line)) {
            errors.push({
              file: file.path,
              stage: "CUSTOM_RULE",
              line: i + 1,
              message: `Forbidden pattern "${pat}" detected.`,
              codeSnippet: line.trim()
            });
          }
        }
      }
    }
  }
  if (preflight.requireExports && typeof preflight.requireExports === "object") {
    for (const [requiredPath, rawSymbols] of Object.entries(preflight.requireExports)) {
      if (!Array.isArray(rawSymbols)) {
        continue;
      }
      if (rawSymbols.length > MAX_REQUIRE_EXPORTS_SYMBOLS) {
        errors.push({
          file: requiredPath,
          stage: "CUSTOM_RULE",
          message: `Too many requireExports symbols for "${requiredPath}" (${rawSymbols.length}); maximum is ${MAX_REQUIRE_EXPORTS_SYMBOLS}. Only the first ${MAX_REQUIRE_EXPORTS_SYMBOLS} symbols were evaluated.`
        });
      }
      const symbols = rawSymbols.slice(0, MAX_REQUIRE_EXPORTS_SYMBOLS);
      const targetFile = files.find((f) => f.path === requiredPath);
      if (!targetFile) {
        for (const symbol of symbols) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing because file "${requiredPath}" was not found among modified files.`
          });
        }
        continue;
      }
      for (const symbol of symbols) {
        if (typeof symbol !== "string" || !JS_IDENTIFIER_RE.test(symbol)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Invalid export symbol "${String(symbol)}" in requireExports for "${requiredPath}".`
          });
          continue;
        }
        const safeSymbol = escapeRegexLiteral(symbol);
        let exportRegex;
        try {
          exportRegex = new RegExp(
            `(?:export\\s+(?:default\\s+)?(?:const|let|var|function|class|interface|type|enum|async\\s+function)\\s+${safeSymbol}(?![$\\w])|export\\s*\\{[^}]*(?<![$\\w])${safeSymbol}(?![$\\w])[^}]*\\}|export\\s*\\*\\s*as\\s+${safeSymbol}(?![$\\w]))`
          );
        } catch {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Failed to compile export check for symbol "${symbol}" in "${requiredPath}".`
          });
          continue;
        }
        if (!exportRegex.test(targetFile.content)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing in "${requiredPath}".`
          });
        }
      }
    }
  }
  return errors;
}

// packages/edge-worker/src/modules/patchInMemory.ts
function isInsertStyleBlockApplied(currentContent, block) {
  if (block.search.length === 0 || block.replace.length === 0) {
    return false;
  }
  const normContent = currentContent.replace(/\r\n/g, "\n");
  const normSearch = block.search.replace(/\r\n/g, "\n");
  const normReplace = block.replace.replace(/\r\n/g, "\n");
  return normReplace.includes(normSearch) && normContent.includes(normReplace);
}
var MIN_ALREADY_APPLIED_REPLACE_CHARS = 8;
function isAlreadyAppliedReplacement(currentContent, replace) {
  if (replace.replace(/\s+/g, "").length < MIN_ALREADY_APPLIED_REPLACE_CHARS) {
    return false;
  }
  return currentContent.replace(/\r\n/g, "\n").includes(replace.replace(/\r\n/g, "\n"));
}
async function applyPatchesInMemory(patches, existingFiles, preflight, preflightHook = runPreflightLinter) {
  const additions = [];
  const deletions = [];
  const errors = [];
  const workingFiles = { ...existingFiles };
  const resultingFiles = /* @__PURE__ */ new Map();
  for (const op of patches) {
    if (op.action === "delete") {
      const current = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (current !== null) {
        workingFiles[op.path] = null;
      }
      resultingFiles.delete(op.path);
      continue;
    }
    if (op.action === "create") {
      if (typeof op.fullContent !== "string") {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Operation "create" requires "fullContent" string.'
        });
        continue;
      }
      const phErrors = checkPlaceholderErrors(op.fullContent, op.path);
      if (phErrors.length > 0) {
        errors.push(...phErrors);
      }
      workingFiles[op.path] = op.fullContent;
      resultingFiles.set(op.path, op.fullContent);
      continue;
    }
    if (op.action === "modify") {
      if (typeof op.fullContent === "string" && (!op.blocks || op.blocks.length === 0)) {
        const phErrors = checkPlaceholderErrors(op.fullContent, op.path);
        if (phErrors.length > 0) {
          errors.push(...phErrors);
        }
        workingFiles[op.path] = op.fullContent;
        resultingFiles.set(op.path, op.fullContent);
        continue;
      }
      const existing = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (existing === null || existing === void 0) {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Target file does not exist at the patch base revision. Verify the path is repo-relative (no leading "/", "./" or backslashes) or use action "create" with "fullContent" for a new file.'
        });
        continue;
      }
      if (!op.blocks || op.blocks.length === 0) {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Operation "modify" requires non-empty "blocks" or "fullContent".'
        });
        continue;
      }
      const rawCommittedBaseline = Object.prototype.hasOwnProperty.call(existingFiles, op.path) ? existingFiles[op.path] : null;
      const baselineContent = typeof rawCommittedBaseline === "string" && rawCommittedBaseline.length > 0 ? rawCommittedBaseline : existing;
      let currentContent = existing;
      let hasError = false;
      for (let blockIdx = 0; blockIdx < op.blocks.length; blockIdx++) {
        const block = op.blocks[blockIdx];
        const blockIndex = blockIdx + 1;
        const blockCount = op.blocks.length;
        if (typeof block.search !== "string" || block.search.trim().length === 0) {
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            blockIndex,
            blockCount,
            message: 'Patch block "search" must be a non-empty string.'
          });
          hasError = true;
          continue;
        }
        if (typeof block.replace !== "string") {
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            blockIndex,
            blockCount,
            message: 'Patch block "replace" must be a string.'
          });
          hasError = true;
          continue;
        }
        const phErrors = checkPlaceholderErrors(block.replace, op.path);
        if (phErrors.length > 0) {
          errors.push(...phErrors);
          hasError = true;
        }
        if (isInsertStyleBlockApplied(currentContent, block)) {
          continue;
        }
        try {
          currentContent = applySearchReplace(currentContent, block.search, block.replace, op.path);
        } catch (err) {
          if (isAlreadyAppliedReplacement(currentContent, block.replace)) {
            continue;
          }
          const closest = findClosestSearchMatch(baselineContent, block.search);
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            ...closest.overlapPct >= 35 && closest.actualLineStart !== void 0 ? { line: closest.actualLineStart } : {},
            message: stripTargetSnippetTail(
              err?.message || `Search block could not be resolved for file "${op.path}".`
            ),
            codeSnippet: compactSnippetPreview(block.search),
            blockIndex,
            blockCount,
            ...closest.matchHint ? { matchHint: closest.matchHint } : {},
            ...closest.actualLineStart !== void 0 ? { actualLineStart: closest.actualLineStart } : {},
            ...closest.actualLineEnd !== void 0 ? { actualLineEnd: closest.actualLineEnd } : {}
          });
          hasError = true;
        }
      }
      const finalPhErrors = checkPlaceholderErrors(currentContent, op.path);
      if (finalPhErrors.length > 0) {
        errors.push(...finalPhErrors);
        hasError = true;
      }
      if (!hasError) {
        workingFiles[op.path] = currentContent;
        resultingFiles.set(op.path, currentContent);
      }
    }
  }
  for (const [path, content] of Object.entries(workingFiles)) {
    const baseContent = Object.prototype.hasOwnProperty.call(existingFiles, path) ? existingFiles[path] : null;
    if (content === null) {
      if (baseContent !== null) {
        deletions.push({ path });
      }
    } else if (content !== baseContent) {
      additions.push({ path, content });
    }
  }
  const hasEffectiveChanges = additions.length > 0 || deletions.length > 0;
  const resultingFileList = Array.from(resultingFiles, ([path, content]) => ({
    path,
    content
  }));
  const effectiveHook = preflightHook ?? runPreflightLinter;
  if (effectiveHook) {
    try {
      const hookErrors = await effectiveHook(resultingFileList, preflight);
      if (Array.isArray(hookErrors) && hookErrors.length > 0) {
        errors.push(...hookErrors);
      }
    } catch (err) {
      errors.push({
        file: "preflightHook",
        stage: "CUSTOM_RULE",
        message: `Preflight linter hook threw an error: ${err.message}`
      });
    }
  }
  const seenErrors = /* @__PURE__ */ new Set();
  const uniqueErrors = [];
  for (const err of errors) {
    const key = `${err.file}:${err.stage}:${err.blockIndex ?? 0}:${err.line ?? 0}:${err.column ?? 0}:${err.message}`;
    if (!seenErrors.has(key)) {
      seenErrors.add(key);
      uniqueErrors.push(err);
    }
  }
  return {
    additions,
    deletions,
    errors: uniqueErrors,
    hasEffectiveChanges,
    resultingFiles: Object.fromEntries(resultingFiles)
  };
}

// packages/edge-worker/src/modules/syntaxScannerHelpers.ts
var registeredOxcParser = null;
var SUPPORTED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
var REGEX_PRECEDING_KEYWORDS = /* @__PURE__ */ new Set([
  "return",
  "throw",
  "case",
  "in",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
  "new"
]);
function validateJson(filePath, content, getSnippet) {
  try {
    JSON.parse(content);
    return [];
  } catch (err) {
    const msg = err.message || "Invalid JSON";
    let line = 1;
    let col = 1;
    const posMatch = msg.match(/at position (\d+)/i);
    if (posMatch) {
      const pos = parseInt(posMatch[1], 10);
      const prefixLines = content.slice(0, pos).split("\n");
      line = prefixLines.length;
      col = prefixLines[prefixLines.length - 1].length + 1;
    } else {
      const lcMatch = msg.match(/line (\d+).*?column (\d+)/i);
      if (lcMatch) {
        line = parseInt(lcMatch[1], 10);
        col = parseInt(lcMatch[2], 10);
      }
    }
    return [
      {
        file: filePath,
        stage: "OXC_SYNTAX",
        line,
        column: col,
        message: `JSON SyntaxError: ${msg}`,
        codeSnippet: getSnippet(line)
      }
    ];
  }
}
async function runOxcWasm(filePath, content, getSnippet) {
  if (!registeredOxcParser) return null;
  try {
    const res = await registeredOxcParser(filePath, content);
    if (res && Array.isArray(res.errors) && res.errors.length > 0) {
      return res.errors.map((err) => ({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: err.line || 1,
        column: err.column || 1,
        message: `OXC SyntaxError: ${err.message || String(err)}`,
        codeSnippet: err.line ? getSnippet(err.line) : void 0
      }));
    }
    return [];
  } catch (oxcErr) {
    return [
      {
        file: filePath,
        stage: "OXC_SYNTAX",
        line: 1,
        column: 1,
        message: `OXC Parser failure: ${oxcErr.message || String(oxcErr)}`,
        codeSnippet: getSnippet(1)
      }
    ];
  }
}
function collectEofAndBracketDiagnostics(filePath, state, stringStartLine, stringStartCol, bracketStack, getSnippet, targetErrors) {
  const errors = targetErrors ?? [];
  if (state === "BLOCK_COMMENT") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated multi-line comment ("/* ... */").',
      codeSnippet: getSnippet(stringStartLine)
    });
  } else if (state === "TEMPLATE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated template literal ("`...`").',
      codeSnippet: getSnippet(stringStartLine)
    });
  } else if (state === "SINGLE_QUOTE" || state === "DOUBLE_QUOTE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: `Unterminated string literal (${state === "SINGLE_QUOTE" ? "'" : '"'}).`,
      codeSnippet: getSnippet(stringStartLine)
    });
  }
  while (bracketStack.length > 0) {
    const unclosed = bracketStack.pop();
    const name = unclosed.char === "(" ? "parenthesis '('" : unclosed.char === "[" ? "bracket '['" : unclosed.char === "${" ? "template expression '${'" : "brace '{'";
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: unclosed.line,
      column: unclosed.col,
      message: `Unclosed ${name} opened at line ${unclosed.line}, column ${unclosed.col}.`,
      codeSnippet: getSnippet(unclosed.line)
    });
  }
  return errors;
}
function handleClosingBracket(ch, filePath, currentLine, currentCol, bracketStack, forHeadDepth, state, getSnippet, errors) {
  const top = bracketStack.pop();
  if (ch === ")") {
    if (top && top.forHead && forHeadDepth > 0) forHeadDepth--;
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing parenthesis ')' with no matching '('.",
        codeSnippet: getSnippet(currentLine)
      });
    } else if (top.char !== "(") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "[" ? "]" : "}"}' but found ')'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine)
      });
    }
  } else if (ch === "]") {
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing bracket ']' with no matching '['.",
        codeSnippet: getSnippet(currentLine)
      });
    } else if (top.char !== "[") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "(" ? ")" : "}"}' but found ']'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine)
      });
    }
  } else {
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing brace '}' with no matching '{'.",
        codeSnippet: getSnippet(currentLine)
      });
    } else if (top.char === "${") {
      state = "TEMPLATE";
    } else if (top.char !== "{") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "(" ? ")" : "]"}' but found '}'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine)
      });
    }
  }
  return { forHeadDepth, state };
}

// packages/edge-worker/src/modules/syntaxScanner.ts
async function validateSyntaxInWorker(filePath, content) {
  const ext = filePath.includes(".") ? filePath.slice(filePath.lastIndexOf(".")).toLowerCase() : "";
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return [];
  }
  const errors = [];
  const lines = content.split("\n");
  const getSnippet = (lineNum) => {
    const idx = lineNum - 1;
    return idx >= 0 && idx < lines.length ? lines[idx].trim() : "";
  };
  if (ext === ".json") {
    return validateJson(filePath, content, getSnippet);
  }
  const oxcErrors = await runOxcWasm(filePath, content, getSnippet);
  if (oxcErrors) {
    return oxcErrors;
  }
  const allowsJsx = ext === ".tsx" || ext === ".jsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs";
  let currentLine = 1;
  let currentCol = 1;
  const bracketStack = [];
  let state = "CODE";
  let stringStartLine = 1;
  let stringStartCol = 1;
  let lastNonWhitespaceChar = "";
  let inRegexCharClass = false;
  let lastTokenWasString = false;
  let lastStringLine = 0;
  let lastWord = "";
  let previousWord = "";
  let lastWordPrecededByDot = false;
  let forHeadDepth = 0;
  let inIdentifier = false;
  let lastBangWasPostfix = false;
  let lastWasArrow = false;
  const clearWordAndFlags = (nextChar) => {
    lastNonWhitespaceChar = nextChar;
    lastWord = "";
    lastWordPrecededByDot = false;
    inIdentifier = false;
    lastBangWasPostfix = false;
    lastWasArrow = false;
  };
  const len = content.length;
  let i = 0;
  while (i < len) {
    const ch = content[i];
    const nextCh = i + 1 < len ? content[i + 1] : "";
    if (currentCol === 1 && (ch === "<" || ch === "=" || ch === ">")) {
      const restOfLine = content.slice(i, i + 10);
      if (restOfLine.startsWith("<<<<<<<") || restOfLine.startsWith("=======") || restOfLine.startsWith(">>>>>>>")) {
        const marker = restOfLine.slice(0, 7);
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: currentLine,
          column: currentCol,
          message: `Git merge conflict marker detected ("${marker}"). Resolve all conflict markers before committing.`,
          codeSnippet: getSnippet(currentLine)
        });
      }
    }
    if (state === "LINE_COMMENT") {
      if (ch === "\n") {
        state = "CODE";
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }
    if (state === "BLOCK_COMMENT") {
      if (ch === "*" && nextCh === "/") {
        state = "CODE";
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "\n") {
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }
    if (state === "SINGLE_QUOTE" || state === "DOUBLE_QUOTE") {
      const quoteChar = state === "SINGLE_QUOTE" ? "'" : '"';
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === quoteChar) {
        state = "CODE";
        clearWordAndFlags(quoteChar);
        lastTokenWasString = true;
        lastStringLine = currentLine;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "\n") {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: stringStartLine,
          column: stringStartCol,
          message: `Unterminated ${state === "SINGLE_QUOTE" ? "single" : "double"}-quoted string literal.`,
          codeSnippet: getSnippet(stringStartLine)
        });
        state = "CODE";
        inIdentifier = false;
        currentLine++;
        currentCol = 1;
        i++;
        continue;
      }
      currentCol++;
      i++;
      continue;
    }
    if (state === "TEMPLATE") {
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "$" && nextCh === "{") {
        bracketStack.push({ char: "${", line: currentLine, col: currentCol });
        clearWordAndFlags("{");
        state = "CODE";
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "`") {
        state = "CODE";
        clearWordAndFlags("`");
        i++;
        currentCol++;
        continue;
      }
      if (ch === "\n") {
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }
    if (state === "REGEX") {
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "[" && !inRegexCharClass) {
        inRegexCharClass = true;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "]" && inRegexCharClass) {
        inRegexCharClass = false;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "/" && !inRegexCharClass) {
        state = "CODE";
        clearWordAndFlags("/");
        i++;
        currentCol++;
        while (i < len && /[a-z]/i.test(content[i])) {
          i++;
          currentCol++;
        }
        continue;
      }
      if (ch === "\n") {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: stringStartLine,
          column: stringStartCol,
          message: "Unterminated regular expression literal.",
          codeSnippet: getSnippet(stringStartLine)
        });
        state = "CODE";
        inIdentifier = false;
        currentLine++;
        currentCol = 1;
        i++;
        continue;
      }
      currentCol++;
      i++;
      continue;
    }
    if (ch === "/" && nextCh === "/") {
      state = "LINE_COMMENT";
      inIdentifier = false;
      i += 2;
      currentCol += 2;
      continue;
    }
    if (ch === "/" && nextCh === "*") {
      state = "BLOCK_COMMENT";
      inIdentifier = false;
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i += 2;
      currentCol += 2;
      continue;
    }
    if (ch === "/") {
      if (allowsJsx && lastNonWhitespaceChar === "<") {
        clearWordAndFlags(ch);
        lastTokenWasString = false;
        i++;
        currentCol++;
        continue;
      }
      const regexPreceders = "=([{:;,?!&|+-*^~<%";
      const isBangRegex = lastNonWhitespaceChar === "!" && !lastBangWasPostfix;
      const isPrecederRegex = lastNonWhitespaceChar !== "" && (lastNonWhitespaceChar === "!" ? isBangRegex : regexPreceders.includes(lastNonWhitespaceChar));
      const isKeywordRegex = /[A-Za-z0-9_$]/.test(lastNonWhitespaceChar) && (REGEX_PRECEDING_KEYWORDS.has(lastWord) || lastWord === "of" && forHeadDepth > 0) && !lastWordPrecededByDot;
      const isRegex = lastNonWhitespaceChar === "" || isPrecederRegex || lastWasArrow || isKeywordRegex;
      if (isRegex) {
        state = "REGEX";
        inRegexCharClass = false;
        inIdentifier = false;
        stringStartLine = currentLine;
        stringStartCol = currentCol;
        i++;
        currentCol++;
        continue;
      }
    }
    if (allowsJsx && (ch === "'" || ch === '"')) {
      const prevChar = i > 0 ? content[i - 1] : "";
      if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextCh)) {
        clearWordAndFlags(ch);
        lastTokenWasString = false;
        i++;
        currentCol++;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      if (lastTokenWasString && lastStringLine === currentLine) {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: currentLine,
          column: currentCol,
          message: 'Unexpected adjacent string literal without operator or separator (missing "|" or ",").',
          codeSnippet: getSnippet(currentLine)
        });
      }
      lastTokenWasString = false;
      inIdentifier = false;
      state = ch === "'" ? "SINGLE_QUOTE" : "DOUBLE_QUOTE";
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i++;
      currentCol++;
      continue;
    }
    if (ch === "`") {
      lastTokenWasString = false;
      inIdentifier = false;
      state = "TEMPLATE";
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i++;
      currentCol++;
      continue;
    }
    if ((ch === ">" || ch === ")" || ch === "]" || ch === "," || ch === ";") && lastNonWhitespaceChar === "|") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Unexpected trailing "|" operator before "${ch}".`,
        codeSnippet: getSnippet(currentLine)
      });
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      const isForHead = ch === "(" && !lastWordPrecededByDot && (lastWord === "for" || lastWord === "await" && previousWord === "for");
      bracketStack.push({
        char: ch,
        line: currentLine,
        col: currentCol,
        forHead: isForHead
      });
      if (isForHead) forHeadDepth++;
      lastTokenWasString = false;
      clearWordAndFlags(ch);
      i++;
      currentCol++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const updated = handleClosingBracket(
        ch,
        filePath,
        currentLine,
        currentCol,
        bracketStack,
        forHeadDepth,
        state,
        getSnippet,
        errors
      );
      forHeadDepth = updated.forHeadDepth;
      state = updated.state;
      clearWordAndFlags(ch);
      lastTokenWasString = false;
      i++;
      currentCol++;
      continue;
    }
    if (ch === "\n") {
      inIdentifier = false;
      currentLine++;
      currentCol = 1;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      inIdentifier = false;
      currentCol++;
      i++;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!inIdentifier) {
        previousWord = lastWord;
        lastWordPrecededByDot = lastNonWhitespaceChar === ".";
        lastWord = ch;
        inIdentifier = true;
      } else {
        lastWord += ch;
      }
      lastNonWhitespaceChar = ch;
      lastTokenWasString = false;
      lastBangWasPostfix = false;
      lastWasArrow = false;
      currentCol++;
      i++;
      continue;
    }
    inIdentifier = false;
    if (ch === "!") {
      lastBangWasPostfix = /[A-Za-z0-9_$)\]]/.test(lastNonWhitespaceChar) && !(REGEX_PRECEDING_KEYWORDS.has(lastWord) && !lastWordPrecededByDot);
    } else {
      lastBangWasPostfix = false;
    }
    lastWasArrow = ch === ">" && i > 0 && content[i - 1] === "=";
    lastWord = "";
    lastWordPrecededByDot = false;
    lastNonWhitespaceChar = ch;
    lastTokenWasString = false;
    currentCol++;
    i++;
  }
  return collectEofAndBracketDiagnostics(
    filePath,
    state,
    stringStartLine,
    stringStartCol,
    bracketStack,
    getSnippet,
    errors
  );
}

// packages/edge-worker/src/modules/linter.ts
async function validateSyntaxInWorker2(filePath, content) {
  return validateSyntaxInWorker(filePath, content);
}
function runCustomPreflightRules(files, preflight) {
  const errors = [];
  for (const file of files) {
    const phErrors = checkPlaceholderErrors(file.content, file.path);
    if (phErrors.length > 0) {
      errors.push(...phErrors);
    }
  }
  const builtinErrors = runBuiltinPreflightRules(files, preflight);
  if (builtinErrors.length > 0) {
    errors.push(...builtinErrors);
  }
  return errors;
}
async function runPreflightLinter(files, preflight) {
  const errors = [];
  for (const file of files) {
    const syntaxErrors = await validateSyntaxInWorker2(file.path, file.content);
    if (syntaxErrors.length > 0) {
      errors.push(...syntaxErrors);
    }
  }
  const customErrors = runCustomPreflightRules(files, preflight);
  if (customErrors.length > 0) {
    errors.push(...customErrors);
  }
  const seen = /* @__PURE__ */ new Set();
  const deduplicated = [];
  for (const err of errors) {
    const key = `${err.file}:${err.stage}:${err.line ?? 0}:${err.column ?? 0}:${err.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(err);
    }
  }
  return deduplicated;
}

// packages/edge-worker/src/modules/v1PatchAdapter.ts
function fileChangeNeedsExistingContent(fileInput) {
  if (typeof fileInput.search === "string" && typeof fileInput.replace === "string") return true;
  if (Array.isArray(fileInput.patches) && fileInput.patches.length > 0) return true;
  const diffToCheck = fileInput.diff || fileInput.content || "";
  return diffToCheck.includes("<<<<<<<") || diffToCheck.includes("=====");
}
async function resolveFileContent(fileInput, existingContentFetcher) {
  const patchesToApply = [];
  if (typeof fileInput.search === "string" && typeof fileInput.replace === "string") {
    patchesToApply.push({
      search: fileInput.search,
      replace: fileInput.replace
    });
  }
  if (Array.isArray(fileInput.patches)) {
    for (const p of fileInput.patches) {
      if (typeof p.search === "string" && typeof p.replace === "string") {
        patchesToApply.push(p);
      }
    }
  }
  const diffToCheck = fileInput.diff || fileInput.content || "";
  if (diffToCheck.includes("<<<<<<<") || diffToCheck.includes("=====")) {
    const parsed = parseSearchReplaceBlocks(diffToCheck);
    patchesToApply.push(...parsed);
  }
  if (patchesToApply.length === 0) {
    if (typeof fileInput.content === "string") {
      validateNoPlaceholders(fileInput.content, fileInput.path);
      return fileInput.content;
    }
    throw new Error(`File change for "${fileInput.path}" must provide either "content" or search/replace patches.`);
  }
  for (const patch of patchesToApply) {
    validateNoPlaceholders(patch.replace, fileInput.path);
  }
  const existingContent = await existingContentFetcher(fileInput.path);
  let resolved = existingContent;
  for (const patch of patchesToApply) {
    resolved = applySearchReplace(resolved, patch.search, patch.replace, fileInput.path);
  }
  validateNoPlaceholders(resolved, fileInput.path);
  return resolved;
}
async function applyV1ChangesInMemory(params) {
  const workingFiles = {
    ...params.existingFiles
  };
  const additionsMap = /* @__PURE__ */ new Map();
  for (const fileInput of params.normalizedChanges) {
    const contentFetcher = async (requestedPath) => {
      const norm = normalizeRepoPath(requestedPath);
      const current = workingFiles[norm];
      if (typeof current === "string") return current;
      throw new ClientValidationError(
        `Target file "${norm}" does not exist on branch "${params.commitBranch}" at revision ${params.commitExpectedHeadOid.slice(0, 7)}.`
      );
    };
    let resolvedText;
    try {
      resolvedText = await resolveFileContent(fileInput, contentFetcher);
    } catch (err) {
      if (err instanceof ClientValidationError || err instanceof UpstreamRequestError) throw err;
      throw new ClientValidationError(err?.message || "Invalid file change payload");
    }
    workingFiles[fileInput.path] = resolvedText;
    additionsMap.set(fileInput.path, utf8ToBase64(resolvedText));
  }
  for (const del of params.formattedDeletions) {
    additionsMap.delete(del.path);
  }
  const additions = Array.from(additionsMap, ([path, contents]) => ({
    path,
    contents
  }));
  return { additions, deletions: params.formattedDeletions };
}

// packages/edge-worker/src/modules/commitLegacy.ts
async function handleCommitRequest(body, githubToken) {
  let owner = "";
  let repo = "";
  try {
    const parsed = parseRepoOwner(body.repo || "", body.owner);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch {
    throw new ClientValidationError(
      'Missing required fields: Repository must be specified as "owner/repo" or separate "owner" and "repo".'
    );
  }
  const commitMessage = (body.commitMessage || body.message || "").trim();
  if (!commitMessage) {
    throw new ClientValidationError('Missing required field: "commitMessage" (or "message") must be specified.');
  }
  const fileChanges = body.changes || body.files || [];
  const deletions = body.deletions || [];
  if (fileChanges.length === 0 && deletions.length === 0) {
    throw new ClientValidationError('Commit must include at least one entry in "changes" or "files" or "deletions".');
  }
  if (body.expectedTargetHeadOid !== void 0 && (typeof body.expectedTargetHeadOid !== "string" || !/^[0-9a-f]{40}$/i.test(body.expectedTargetHeadOid))) {
    throw new ClientValidationError("expectedTargetHeadOid must be a 40-character Git commit OID.");
  }
  const normalizedChanges = fileChanges.map((fileInput) => {
    const pathIssue = findRepoPathIssue(fileInput.path);
    if (pathIssue) throw new ClientValidationError(pathIssue);
    return { ...fileInput, path: normalizeRepoPath(fileInput.path) };
  });
  const formattedDeletions = deletions.map((del) => {
    const rawPath = typeof del === "string" ? del : del.path;
    const pathIssue = findRepoPathIssue(rawPath);
    if (pathIssue) throw new ClientValidationError(pathIssue);
    return { path: normalizeRepoPath(rawPath) };
  });
  const effectiveTargetBranch = (body.targetBranch || body.branch || "main").trim();
  const baseBranch = (body.baseBranch || body.branch || effectiveTargetBranch).trim();
  const pathsToFetch = Array.from(new Set(normalizedChanges.filter(fileChangeNeedsExistingContent).map((c) => c.path)));
  const outcome = await executeGitPatchPipeline({
    owner,
    repo,
    baseBranch,
    effectiveTargetBranch,
    expectedHeadOid: body.expectedHeadOid,
    expectedTargetHeadOid: body.expectedTargetHeadOid,
    createBranchIfNeeded: body.createBranchIfNeeded,
    dryRun: false,
    pathsToFetch,
    githubToken,
    onApply: async (ctx) => {
      const { additions, deletions: resolvedDeletions } = await applyV1ChangesInMemory({
        normalizedChanges,
        formattedDeletions,
        existingFiles: ctx.existingFiles,
        commitBranch: ctx.commitBranch,
        commitExpectedHeadOid: ctx.commitExpectedHeadOid
      });
      return {
        kind: "COMMIT",
        additions,
        deletions: resolvedDeletions,
        commitMessage
      };
    }
  });
  switch (outcome.kind) {
    case "COMMITTED":
      return {
        httpStatus: 200,
        body: {
          success: true,
          status: "COMMITTED",
          commit: outcome.commit,
          newHeadOid: outcome.newHeadOid,
          commitUrl: outcome.commitUrl,
          branch: outcome.targetBranch,
          targetBranch: outcome.targetBranch,
          createdBranch: outcome.createdBranch,
          ...outcome.pullRequestUrl ? { pullRequestUrl: outcome.pullRequestUrl } : {},
          repository: `${owner}/${repo}`,
          filesChanged: outcome.filesChanged
        }
      };
    case "GIT_CONFLICT":
      return {
        httpStatus: 409,
        body: {
          success: false,
          error: outcome.errorMessage,
          status: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          ...outcome.newHeadOid ? { newHeadOid: outcome.newHeadOid } : {},
          ...outcome.targetBranch ? { targetBranch: outcome.targetBranch } : {},
          errorMessage: outcome.errorMessage
        }
      };
    case "BRANCH_NOT_FOUND_DISALLOWED":
      throw new ClientValidationError(outcome.errorMessage);
    case "UPSTREAM_ERROR":
      throw new UpstreamRequestError(outcome.rawMessage, outcome.httpStatus, outcome.errorCode, outcome.retryable);
    case "EARLY_RETURN":
      throw new UpstreamRequestError("Unexpected early return in V1 commit pipeline");
  }
}

// packages/edge-worker/src/modules/patcher.ts
async function applyPatchesInMemory2(patches, existingFiles, preflight, preflightHook = runPreflightLinter) {
  return applyPatchesInMemory(patches, existingFiles, preflight, preflightHook);
}
function mapPipelineOutcome(outcome) {
  switch (outcome.kind) {
    case "EARLY_RETURN":
      return outcome.response;
    case "COMMITTED":
      return {
        status: "COMMITTED",
        previousHeadOid: outcome.previousHeadOid,
        newHeadOid: outcome.newHeadOid,
        commitUrl: outcome.commitUrl,
        targetBranch: outcome.targetBranch,
        createdBranch: outcome.createdBranch,
        pullRequestUrl: outcome.pullRequestUrl
      };
    case "GIT_CONFLICT":
      return {
        status: "GIT_CONFLICT",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        ...outcome.newHeadOid ? { newHeadOid: outcome.newHeadOid } : {},
        ...outcome.targetBranch ? { targetBranch: outcome.targetBranch } : {},
        errorMessage: outcome.errorMessage
      };
    case "BRANCH_NOT_FOUND_DISALLOWED":
      return {
        status: "ERROR",
        errorCode: "BRANCH_NOT_FOUND",
        retryable: false,
        errorMessage: outcome.errorMessage
      };
    case "UPSTREAM_ERROR":
      return {
        status: "ERROR",
        errorCode: outcome.errorCode,
        retryable: outcome.retryable,
        ...outcome.targetBranch ? { targetBranch: outcome.targetBranch } : {},
        errorMessage: outcome.errorMessage
      };
  }
}
async function handlePatchRequest(req, githubToken, preflightHook = runPreflightLinter) {
  if (!req.repo || !req.branch || !req.expectedHeadOid || !req.payload?.patches) {
    return {
      status: "ERROR",
      errorMessage: 'Missing required fields: "repo", "branch", "expectedHeadOid", and "payload.patches" must be specified.'
    };
  }
  let owner = "";
  let repo = "";
  try {
    ({ owner, repo } = parseRepoOwner(req.repo));
  } catch (err) {
    return {
      status: "ERROR",
      errorMessage: err.message || "Invalid repository format"
    };
  }
  const baseBranch = req.branch.trim();
  const effectiveTargetBranch = (req.targetBranch || req.branch).trim();
  if (req.expectedTargetHeadOid !== void 0 && (typeof req.expectedTargetHeadOid !== "string" || !/^[0-9a-f]{40}$/i.test(req.expectedTargetHeadOid))) {
    return {
      status: "ERROR",
      errorMessage: "expectedTargetHeadOid must be a 40-character Git commit OID."
    };
  }
  const patches = [];
  const pathErrors = [];
  for (const patch of req.payload.patches) {
    const issue = findRepoPathIssue(patch.path);
    if (issue) {
      pathErrors.push({
        file: patch.path || "(missing path)",
        stage: "SEARCH_REPLACE",
        message: issue
      });
      continue;
    }
    patches.push({ ...patch, path: normalizeRepoPath(patch.path) });
  }
  if (pathErrors.length > 0) {
    return { status: "PREFLIGHT_FAILED", errors: pathErrors };
  }
  if (req.localHeadOid && typeof req.localHeadOid === "string") {
    const local = req.localHeadOid.trim().toLowerCase();
    const expected = req.expectedHeadOid.trim().toLowerCase();
    if (/^[0-9a-f]{40}$/.test(local) && local !== expected) {
      const isDistinctTarget = normalizeBranch(effectiveTargetBranch) !== normalizeBranch(baseBranch);
      return {
        status: "LOCAL_HEAD_MISMATCH",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        localHeadOid: req.localHeadOid.trim(),
        expectedHeadOid: req.expectedHeadOid,
        targetBranch: isDistinctTarget ? effectiveTargetBranch : void 0,
        errorMessage: `Local HEAD "${req.localHeadOid.trim()}" does not match expected HEAD "${req.expectedHeadOid}" for branch "${req.branch}".`,
        suggestions: [
          `Fetch latest: git fetch origin ${req.branch}`,
          `Reset to remote: git checkout -B ${req.branch} origin/${req.branch}`,
          `Or stash local changes: git stash push -u -m "wip-before-bridge"`,
          `Then generate a new RepoMix from the updated branch.`
        ]
      };
    }
  }
  const outcome = await executeGitPatchPipeline({
    owner,
    repo,
    baseBranch,
    effectiveTargetBranch,
    expectedHeadOid: req.expectedHeadOid,
    expectedTargetHeadOid: req.expectedTargetHeadOid,
    createBranchIfNeeded: req.createBranchIfNeeded,
    dryRun: req.dryRun,
    pathsToFetch: Array.from(new Set(patches.map((p) => p.path))),
    githubToken,
    onApply: async (ctx) => {
      const dryRunMeta = req.dryRun ? {
        resolvedSourceHeadOid: ctx.sourceInfo.headOid,
        ...ctx.headMoved ? {
          headMoved: true,
          ...ctx.headMovedBranch ? { headMovedBranch: ctx.headMovedBranch } : {},
          previousHeadOid: ctx.previousHeadOid
        } : {},
        ...ctx.targetBranchPendingCreate ? { targetBranchPendingCreate: true } : {}
      } : {};
      const patchResult = await applyPatchesInMemory2(patches, ctx.existingFiles, req.payload.preflight, preflightHook);
      if (patchResult.errors.length > 0) {
        const effectiveSourceHead = ctx.sourceInfo.headOid;
        const targetDiverged = ctx.isDistinctTarget && !ctx.createdBranch && ctx.commitExpectedHeadOid !== effectiveSourceHead;
        const errors = targetDiverged ? patchResult.errors.map(
          (err) => err.stage === "SEARCH_REPLACE" ? {
            ...err,
            message: `${err.message} (Note: target branch "${ctx.commitBranch}" is at ${ctx.commitExpectedHeadOid.slice(0, 7)} while source "${baseBranch}" is at ${effectiveSourceHead.slice(0, 7)}; "${ctx.commitBranch}" may be stale relative to "${baseBranch}".)`
          } : err
        ) : patchResult.errors;
        const fileContexts = buildFailedFileContexts(errors, ctx.existingFiles, patchResult.resultingFiles);
        return {
          kind: "EARLY_RETURN",
          response: {
            status: "PREFLIGHT_FAILED",
            errors,
            evaluatedBranch: ctx.commitBranch,
            evaluatedHeadOid: ctx.commitExpectedHeadOid,
            ...ctx.isDistinctTarget ? { targetBranch: ctx.commitBranch } : {},
            ...dryRunMeta,
            fileContexts
          }
        };
      }
      if (!patchResult.hasEffectiveChanges) {
        return {
          kind: "EARLY_RETURN",
          response: {
            status: "NO_CHANGES_NEEDED",
            newHeadOid: ctx.commitExpectedHeadOid,
            targetBranch: ctx.commitBranch,
            createdBranch: req.dryRun ? false : ctx.createdBranch,
            ...req.dryRun ? {
              evaluatedBranch: ctx.commitBranch,
              evaluatedHeadOid: ctx.commitExpectedHeadOid
            } : {},
            ...dryRunMeta
          }
        };
      }
      if (req.dryRun) {
        return {
          kind: "EARLY_RETURN",
          response: {
            status: "VALIDATED",
            newHeadOid: ctx.commitExpectedHeadOid,
            targetBranch: ctx.commitBranch,
            createdBranch: false,
            evaluatedBranch: ctx.commitBranch,
            evaluatedHeadOid: ctx.commitExpectedHeadOid,
            ...dryRunMeta
          }
        };
      }
      return {
        kind: "COMMIT",
        additions: patchResult.additions.map((a) => ({
          path: a.path,
          contents: utf8ToBase64(a.content)
        })),
        deletions: patchResult.deletions,
        commitMessage: req.payload.commitMessage || "chore: apply patches via gemini-git-bridge"
      };
    }
  });
  return mapPipelineOutcome(outcome);
}

// shared/mixLimits.ts
var MIN_LAST_COMMITS_COUNT = 1;
var DEFAULT_LAST_COMMITS_COUNT = 30;
var MAX_LAST_COMMITS_COUNT = 50;
function clampLastCommitsCount(value) {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LAST_COMMITS_COUNT;
  return Math.min(MAX_LAST_COMMITS_COUNT, Math.max(MIN_LAST_COMMITS_COUNT, Math.trunc(parsed)));
}

// shared/platformLimits.ts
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
    maxDiffHeadroomChars: 48e3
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
    maxDiffFileHeadroomChars: 4e4
  }
};
function getPlatformMixLimits(platform) {
  return platform === "aistudio" ? PLATFORM_MIX_LIMITS.aistudio : PLATFORM_MIX_LIMITS.gemini;
}

// shared/promptContracts.ts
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
function formatCanonicalV2PatchExampleJson(options) {
  const payload = {
    commitMessage: options?.commitMessage ?? CANONICAL_V2_PATCH_EXAMPLE.commitMessage,
    patches: CANONICAL_V2_PATCH_EXAMPLE.patches
  };
  if (options?.compact) {
    const patchLines = payload.patches.map((patch) => `    ${JSON.stringify(patch)}`);
    return [
      "{",
      `  "commitMessage": ${JSON.stringify(payload.commitMessage)},`,
      '  "patches": [',
      patchLines.join(",\n"),
      "  ]",
      "}"
    ].join("\n");
  }
  return JSON.stringify(payload, null, options?.indent ?? 2);
}
var PLACEHOLDER_BAN_EXAMPLES = '"// ... existing code ...", "/* rest unchanged */"';
var PLACEHOLDER_BAN_RULE_SHORT = `Never use placeholders (e.g. ${PLACEHOLDER_BAN_EXAMPLES}).`;
var PLACEHOLDER_BAN_RULE_STRICT = `NEVER use placeholders (${PLACEHOLDER_BAN_EXAMPLES}) or unclosed brackets/JSX tags.`;
var VERBATIM_ANCHOR_RULE = 'Every "search" string MUST include 2-4 lines of unique verbatim surrounding context. You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.';
var TRUNCATION_GUARD_RULE = "TRUNCATION GUARD: If a file targeted for modification is listed in the truncation_notice at the bottom of the file tree, you MUST actively read the file from disk or request its full contents before attempting to patch it.";
var V2_PAYLOAD_ONLY_NOTE = "Prefer the V2 GeminiPatchPayload JSON format below. It is a payload only; worker request fields are supplied separately.";
var V2_ACTIONS_SUMMARY = "For V2 modify operations, use blocks with exact search and replace strings; create operations use fullContent; delete operations need no content fields.";
var V1_FALLBACK_LINES = [
  "Keep the classic V1 Search/Replace block format as a separate fallback, not as a V2 JSON variant.",
  'V1 BLOCK LAYOUT: the "// filepath: relative/path.ext" line must be the FIRST line INSIDE the code block, above the SEARCH marker.',
  'V1 PATH PLACEMENT: never put the filename outside the code block. No markdown heading, no numbered list item such as "3. src/file.ts", and no path backticks above the block.',
  "V1 GRANULARITY: exactly one code block per file. A multi-file change needs one block per file, each carrying its own filepath header.",
  "V1 MARKERS: use the established SEARCH, separator, and REPLACE markers, each one alone on its own line."
];
function buildDefaultMixInstructions() {
  const compactExampleLines = formatCanonicalV2PatchExampleJson({
    compact: true
  }).split("\n").map((line) => `     ${line}`);
  const v1Lines = V1_FALLBACK_LINES.map((line, index) => index === 0 ? `   - ${line}` : `     ${line}`);
  return [
    "<instructions>",
    "# REPOSITORY CONTEXT AND PROTOCOL",
    "1. CONTEXT: The files below represent the authoritative codebase snapshot at commit headOid.",
    "2. MULTI-PART: If split across parts, all parts form the complete repository (Part 1 contains the master file_tree).",
    "3. READ-ONLY TASKS: If the user asks questions, explains logic, or reviews code: Answer naturally in the requested language. Do NOT emit patches.",
    "4. MODIFICATION TASKS: If and only if the user explicitly requests code changes, bugfixes, or new files:",
    "   - Never rewrite whole existing files.",
    `   - ${PLACEHOLDER_BAN_RULE_SHORT}`,
    `   - ${VERBATIM_ANCHOR_RULE}`,
    `   - ${V2_PAYLOAD_ONLY_NOTE}`,
    "     ```json",
    ...compactExampleLines,
    "     ```",
    `   - ${V2_ACTIONS_SUMMARY}`,
    ...v1Lines,
    `   - ${TRUNCATION_GUARD_RULE}`,
    "</instructions>"
  ].join("\n");
}

// packages/edge-worker/src/modules/mixSelection.ts
var ROOT_CONFIG_FILES = /* @__PURE__ */ new Set([
  "package.json",
  "tsconfig.json",
  "wrangler.toml",
  "wrangler.jsonc",
  "pnpm-workspace.yaml",
  "turbo.json",
  "agents.md",
  "AGENTS.md",
  "GEMINI.md",
  ".repomixignore.cf",
  ".repomixignore"
]);
var ENTRYPOINT_PATTERN = /^(index|main|worker|app)\.(ts|tsx|js|jsx|mjs)$/;
function capFileTree(entries, maxChars) {
  let tree = [...entries].sort().join("\n");
  if (tree.length > maxChars) {
    const truncated = tree.slice(0, maxChars);
    const lastNewline = truncated.lastIndexOf("\n");
    tree = (lastNewline !== -1 ? truncated.slice(0, lastNewline) : truncated) + "\n... [file_tree truncated to preserve character budget]";
  }
  return tree;
}
function priorityTier(filePath, priorityPaths) {
  if (hasRepoPathIgnoreCase(priorityPaths, filePath)) return -1;
  const segments = filePath.split("/");
  const baseName = segments[segments.length - 1] ?? "";
  if (segments.length === 1 && ROOT_CONFIG_FILES.has(baseName)) return 0;
  if (ENTRYPOINT_PATTERN.test(baseName) && (segments.length === 1 || filePath.startsWith("src/") || filePath.startsWith("shared/") || filePath.startsWith("packages/"))) {
    return 1;
  }
  if (filePath.startsWith("src/") || filePath.startsWith("shared/") || filePath.startsWith("packages/")) {
    return 2;
  }
  if (filePath.startsWith(".agents/") || filePath.startsWith("scripts/")) {
    return 3;
  }
  return 4;
}
function rankFilesForOmission(files, priorityPaths) {
  return [...files].sort(
    (a, b) => priorityTier(a.path, priorityPaths) - priorityTier(b.path, priorityPaths) || a.fileXml.length - b.fileXml.length || a.path.localeCompare(b.path)
  );
}
function selectFilesWithinPartLimit(files, countParts, maxParts, priorityPaths) {
  const requiredParts = countParts(files);
  if (requiredParts <= maxParts) {
    return { kept: [...files], omitted: [], requiredParts };
  }
  const ranked = rankFilesForOmission(files, priorityPaths);
  let low = 0;
  let high = ranked.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (countParts(ranked.slice(0, mid)) <= maxParts) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const kept = ranked.slice(0, low);
  while (kept.length > 0 && countParts(kept) > maxParts) {
    kept.pop();
  }
  const omitted = [];
  let smallestFailedChars = Infinity;
  for (const cand of ranked.slice(kept.length)) {
    if (cand.fileXml.length < smallestFailedChars && countParts([...kept, cand]) <= maxParts) {
      kept.push(cand);
    } else {
      if (cand.fileXml.length < smallestFailedChars) {
        smallestFailedChars = cand.fileXml.length;
      }
      omitted.push({
        path: cand.path,
        reason: "part_limit_exceeded",
        chars: cand.content.length
      });
    }
  }
  return { kept, omitted, requiredParts };
}
function buildOmittedManifest(omitted, maxChars = 8e3) {
  if (omitted.length === 0) return "";
  const sorted = [...omitted].sort((a, b) => a.path.localeCompare(b.path));
  const header = `<omitted_files count="${sorted.length}">`;
  const footer = "</omitted_files>";
  const marker = "... [omitted file list truncated to preserve character budget]";
  let body = "";
  for (const entry of sorted) {
    const line = `${entry.path}
`;
    const projected = header.length + 1 + body.length + line.length + footer.length + 1;
    if (projected + marker.length + 2 > maxChars) {
      body += `${marker}
`;
      break;
    }
    body += line;
  }
  return `${header}
${body}${footer}`;
}
function buildTruncationNotice(summary) {
  const rawSample = summary.omittedFiles.slice(0, 5).map((entry) => entry.path).join(", ");
  const sample = rawSample.length > 480 ? `${rawSample.slice(0, 477)}...` : rawSample;
  const suffix = rawSample.length <= 480 && summary.omittedFiles.length > 5 ? " ..." : "";
  const reasons = [...new Set(summary.omittedFiles.map((entry) => entry.reason))].join(", ");
  const firstCont = summary.firstContinuationPart ?? 11;
  const lastCont = firstCont + (summary.continuationPartsCount ?? 0) - 1;
  const platformLabel = summary.platformLabel || "Gemini";
  const continuationNotice = summary.continuationFilesCount && summary.continuationFilesCount > 0 ? `${summary.continuationFilesCount} omitted file(s) are pre-packed into ${summary.continuationPartsCount ?? 0} continuation part(s) (Parts ${firstCont}-${lastCont}) for follow-up prompt attachment.` : "";
  return [
    "<truncation_notice>",
    `RepoMix is TRUNCATED to fit ${platformLabel}'s ${summary.availableParts}-file attachment limit.`,
    `Included: ${summary.includedFiles} of ${summary.totalFiles} files. Omitted: ${summary.omittedFiles.length} file(s) (${reasons}).`,
    `The complete file set would need at least ${summary.requiredParts} parts; available: ${summary.availableParts}.`,
    sample ? `Sample omitted paths: ${sample}${suffix}` : "",
    "Do not emit patches for omitted paths. Ask the user to narrow includePaths or update .repomixignore.cf.",
    continuationNotice,
    "</truncation_notice>"
  ].filter((line) => line.length > 0).join("\n");
}
function buildMixTruncation(params) {
  const {
    omitted,
    requiredParts,
    maxParts,
    includedFiles,
    totalFiles,
    enableContinuation,
    continuationPartsCount = 0,
    continuationFilesCount = 0
  } = params;
  if (omitted.length === 0) return void 0;
  const hasPartLimit = omitted.some((entry) => entry.reason === "part_limit_exceeded");
  const hasHardLimit = omitted.some((entry) => entry.reason === "file_over_hard_limit");
  const truncationReason = hasPartLimit && hasHardLimit ? "mixed" : hasPartLimit ? "part_limit_exceeded" : "file_over_hard_limit";
  return {
    reason: truncationReason,
    requiredParts,
    availableParts: maxParts,
    includedFiles,
    totalFiles,
    omittedFiles: [...omitted].sort((a, b) => a.path.localeCompare(b.path)),
    omittedChars: omitted.reduce((sum, entry) => sum + (entry.chars ?? 0), 0),
    ...enableContinuation === true ? {
      continuationPartsCount,
      continuationFilesCount,
      unrecoverableFilesCount: Math.max(0, omitted.length - continuationFilesCount)
    } : {}
  };
}

// packages/edge-worker/src/utils/tarUtils.ts
function parseAsciiString(buffer, start, length) {
  let end = start;
  const limit = start + length;
  while (end < limit && buffer[end] !== 0) {
    end++;
  }
  let str = "";
  for (let i = start; i < end; i++) {
    str += String.fromCharCode(buffer[i]);
  }
  return str.trim();
}
function parseOctal(buffer, start, length) {
  const raw = parseAsciiString(buffer, start, length);
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isNaN(parsed) ? 0 : parsed;
}
function parseIgnoreLines(content) {
  if (!content) return [];
  return content.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("#"));
}
function matchesIgnorePattern(relPath, patterns) {
  if (!relPath || !patterns || patterns.length === 0) return false;
  const normalized = relPath.replace(/^\/+/, "");
  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1];
  for (const rawPattern of patterns) {
    let pat = rawPattern.trim();
    if (!pat || pat.startsWith("#")) continue;
    const isDirOnly = pat.endsWith("/");
    if (isDirOnly) {
      pat = pat.slice(0, -1);
    }
    const isAnchored = pat.startsWith("/");
    if (isAnchored) {
      pat = pat.slice(1);
    }
    if (pat.includes("*") || pat.includes("?")) {
      const regexStr = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      const regex = new RegExp(isAnchored ? `^${regexStr}$` : `(^|/)${regexStr}$`);
      if (regex.test(normalized) || !pat.includes("/") && regex.test(fileName)) {
        return true;
      }
      continue;
    }
    if (isDirOnly) {
      if (isAnchored) {
        if (normalized === pat || normalized.startsWith(pat + "/")) return true;
      } else {
        if (segments.includes(pat) || normalized.startsWith(pat + "/") || normalized.includes("/" + pat + "/")) {
          return true;
        }
      }
      continue;
    }
    if (isAnchored) {
      if (normalized === pat || normalized.startsWith(pat + "/")) return true;
    } else {
      if (fileName === pat || normalized === pat || normalized.startsWith(pat + "/") || segments.includes(pat)) {
        return true;
      }
    }
  }
  return false;
}
function partitionIncludeExcludePaths(includePaths) {
  const positiveIncludes = [];
  const negativeExcludes = [];
  if (!includePaths || includePaths.length === 0) {
    return { positiveIncludes, negativeExcludes };
  }
  for (const raw of includePaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("!")) {
      const pattern = trimmed.slice(1).trim().replace(/^\.\//, "");
      if (pattern) {
        negativeExcludes.push(pattern);
      }
    } else {
      const normalized = trimmed.replace(/^\.?\/+/, "");
      if (normalized) {
        positiveIncludes.push(normalized);
      }
    }
  }
  return { positiveIncludes, negativeExcludes };
}
var DEFAULT_IGNORED_DIR_NAMES = /* @__PURE__ */ new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".wrangler",
  ".turbo",
  ".next",
  "coverage",
  "_v1_backup",
  "backup_unused",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".ipynb_checkpoints",
  ".tmp",
  "out",
  ".output",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".vercel",
  ".netlify",
  ".cache",
  ".parcel-cache",
  "storybook-static",
  "playwright-report",
  "test-results",
  "__snapshots__"
]);
var DEFAULT_IGNORED_FILES = /* @__PURE__ */ new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  ".DS_Store",
  "Thumbs.db",
  "CHANGELOG.md",
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt"
]);
var DEFAULT_IGNORED_EXTENSIONS = /* @__PURE__ */ new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".svg",
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".ogg",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".pyc",
  ".map",
  ".tsbuildinfo",
  ".snap",
  ".icns",
  ".sqlite",
  ".db",
  ".log"
]);

// packages/edge-worker/src/modules/mixRelated.ts
var JS_TS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
var TEST_OR_SPEC_RE = /\.(?:test|spec)\.[^/]+$/i;
var TESTS_DIR_RE = /(?:^|\/)__tests__\//i;
var DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
var TS_EXT_RE = /\.[cm]?tsx?$/i;
var MAX_RELATED_TEST_FILES = 8;
var MAX_RELATED_TEST_SCAN_CANDIDATES = 24;
var CONVENTIONAL_TEST_DIR_RE = /^(?:scripts\/patches_and_tests|tests?|__tests__)\//i;
var TEST_BASENAME_RE = /^test[-_.]/i;
var EXCLUDED_TEST_BASENAMES = /* @__PURE__ */ new Set([
  "run-regressions.mjs",
  "worker-smoke.mjs",
  "worker-baseline.json",
  "harvester-modules.mjs"
]);
var GENERIC_NOISE_TOKENS = /* @__PURE__ */ new Set([
  "index",
  "types",
  "type",
  "utils",
  "util",
  "src",
  "hud",
  "mix",
  "test",
  "spec",
  "handler",
  "helper",
  "helpers",
  "common",
  "shared",
  "config",
  "module",
  "modules",
  "service",
  "services"
]);
function stripTestOrFileExtension(filename) {
  if (TEST_OR_SPEC_RE.test(filename)) {
    return filename.replace(TEST_OR_SPEC_RE, "");
  }
  const dotIdx = filename.lastIndexOf(".");
  return dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
}
function tokenizeStem(stem) {
  const parts = stem.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  const tokens = /* @__PURE__ */ new Set();
  for (const part of parts) {
    if (part.length >= 2 && !GENERIC_NOISE_TOKENS.has(part)) {
      tokens.add(part);
    }
  }
  return tokens;
}
function createRelatedTestMatcher(changedPaths) {
  const changedSet = /* @__PURE__ */ new Set();
  for (const rawPath of changedPaths) {
    const normalized = normalizeRepoPath(rawPath);
    if (normalized) {
      changedSet.add(normalized);
    }
  }
  const sourceEntries = [];
  for (const p of changedSet) {
    const lastSlash = p.lastIndexOf("/");
    const filename = lastSlash === -1 ? p : p.slice(lastSlash + 1);
    const isTestFile = CONVENTIONAL_TEST_DIR_RE.test(p) || TESTS_DIR_RE.test(p) || TEST_OR_SPEC_RE.test(p) || TEST_BASENAME_RE.test(filename);
    if (isTestFile) {
      continue;
    }
    const dotIdx = filename.lastIndexOf(".");
    const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
    const normalizedStem = stem.toLowerCase().replace(/[^a-z0-9]/g, "");
    const exactStem = normalizedStem.length >= 5 && !GENERIC_NOISE_TOKENS.has(normalizedStem) ? normalizedStem : "";
    const tokens = tokenizeStem(stem);
    if (exactStem || tokens.size > 0) {
      sourceEntries.push({ exactStem, tokens });
    }
  }
  if (sourceEntries.length === 0) {
    return () => 0;
  }
  return (candidatePath) => {
    const normalized = normalizeRepoPath(candidatePath);
    if (!normalized || changedSet.has(normalized)) {
      return 0;
    }
    if (!CONVENTIONAL_TEST_DIR_RE.test(normalized)) {
      return 0;
    }
    const lastSlash = normalized.lastIndexOf("/");
    const filename = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (EXCLUDED_TEST_BASENAMES.has(filename.toLowerCase())) {
      return 0;
    }
    if (!TEST_BASENAME_RE.test(filename) && !TEST_OR_SPEC_RE.test(filename)) {
      return 0;
    }
    const candidateStem = stripTestOrFileExtension(filename);
    const candidateStemAlnum = candidateStem.toLowerCase().replace(/[^a-z0-9]/g, "");
    const candidateTokens = tokenizeStem(candidateStem);
    let bestScore = 0;
    for (const src of sourceEntries) {
      if (src.exactStem && candidateStemAlnum.includes(src.exactStem)) {
        if (bestScore < 100) {
          bestScore = 100;
        }
        continue;
      }
      let matchedCount = 0;
      let matchedChars = 0;
      let hasLongToken = false;
      for (const tok of src.tokens) {
        if (candidateTokens.has(tok)) {
          matchedCount++;
          matchedChars += tok.length;
          if (tok.length >= 5) {
            hasLongToken = true;
          }
        }
      }
      if (matchedCount >= 2 || hasLongToken) {
        const score = matchedCount * 10 + matchedChars;
        if (score > bestScore) {
          bestScore = score;
        }
      }
    }
    return bestScore;
  };
}
function expandRelatedPaths(changedPaths) {
  const changedSet = /* @__PURE__ */ new Set();
  for (const rawPath of changedPaths) {
    const normalized = normalizeRepoPath(rawPath);
    if (normalized) {
      changedSet.add(normalized);
    }
  }
  const related = /* @__PURE__ */ new Set();
  const addCandidate = (candidate) => {
    const normalized = normalizeRepoPath(candidate);
    if (normalized && !changedSet.has(normalized)) {
      related.add(normalized);
    }
  };
  for (const p of changedSet) {
    const lastSlash = p.lastIndexOf("/");
    const dir = lastSlash === -1 ? "" : p.slice(0, lastSlash);
    const filename = lastSlash === -1 ? p : p.slice(lastSlash + 1);
    if (JS_TS_FILE_RE.test(p) && !TEST_OR_SPEC_RE.test(p) && !TESTS_DIR_RE.test(p) && !DECLARATION_FILE_RE.test(p)) {
      const extMatch = filename.match(/(\.[cm]?[jt]sx?)$/i);
      if (extMatch) {
        const ext = extMatch[1];
        const name = filename.slice(0, filename.length - ext.length);
        const dirPrefix = dir ? `${dir}/` : "";
        const base = `${dirPrefix}${name}`;
        addCandidate(`${base}.test${ext}`);
        addCandidate(`${base}.spec${ext}`);
        addCandidate(`${dirPrefix}__tests__/${name}.test${ext}`);
        addCandidate(`${dirPrefix}__tests__/${name}.spec${ext}`);
        if (TS_EXT_RE.test(ext)) {
          addCandidate(`${base}.d.ts`);
        }
      }
    }
    let currentDir = dir;
    while (true) {
      const prefix = currentDir ? `${currentDir}/` : "";
      addCandidate(`${prefix}package.json`);
      addCandidate(`${prefix}tsconfig.json`);
      addCandidate(`${prefix}wrangler.jsonc`);
      if (!currentDir) {
        break;
      }
      const parentSlash = currentDir.lastIndexOf("/");
      currentDir = parentSlash === -1 ? "" : currentDir.slice(0, parentSlash);
    }
  }
  return Array.from(related).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

// packages/edge-worker/src/modules/mixerTarFilters.ts
function isFilesOnlyScopeActive(includePaths, includeFiles, options) {
  if (options?.onlyIncludeFiles !== true || !includeFiles || includeFiles.size === 0) {
    return false;
  }
  const onlyIncludePaths = options?.onlyIncludePaths !== false;
  if (!onlyIncludePaths) {
    return true;
  }
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  return positiveIncludes.length === 0;
}
var TarScanError = class extends Error {
  headOid;
  constructor(message, headOid) {
    super(message);
    this.name = "TarScanError";
    this.headOid = headOid;
  }
};
function escapeCdata(content) {
  return content.replace(/\]\]>/g, "]]]]><![CDATA[>");
}
var MINIFIED_ASSET_PATTERN = /\.min\.(?:js|mjs|cjs|css|json)$/i;
var MAX_TOTAL_TAR_BYTES = 24 * 1024 * 1024;
function isDefaultIgnoredPath(normalizedPath) {
  const normalized = normalizedPath.replace(/^\.?\/+/, "");
  if (!normalized) {
    return false;
  }
  if (normalized.startsWith("public/assets/aistudio/")) {
    return true;
  }
  const segments = normalized.split("/");
  const filename = segments[segments.length - 1];
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (DEFAULT_IGNORED_DIR_NAMES.has(seg) || seg.startsWith("repomix_")) {
      return true;
    }
  }
  if (DEFAULT_IGNORED_FILES.has(filename) || filename === "session-changes.diff" || filename.endsWith(".bundle") || filename.startsWith("repomix-output") || /^repo-mix(?:\.part\d+)?(?:_[0-9a-f]+)?\.(?:txt|xml)$/i.test(filename) || /.*-bundle.*\.txt$/i.test(filename) || MINIFIED_ASSET_PATTERN.test(filename)) {
    return true;
  }
  const extMatch = filename.match(/\.[a-zA-Z0-9]+$/);
  if (extMatch && DEFAULT_IGNORED_EXTENSIONS.has(extMatch[0].toLowerCase())) {
    return true;
  }
  return false;
}
function matchesSelectionFilters(normalizedPath, includePaths, onlyPaths, includeFiles, options) {
  const canonical = normalizeRepoPath(normalizedPath);
  if (!canonical) {
    return false;
  }
  if (hasRepoPathIgnoreCase(includeFiles, canonical)) {
    return true;
  }
  if (isFilesOnlyScopeActive(includePaths, includeFiles, options)) {
    return false;
  }
  const onlyIncludePaths = options?.onlyIncludePaths !== false;
  const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(includePaths);
  if (negativeExcludes.length > 0 && matchesIgnorePattern(canonical, negativeExcludes)) {
    return false;
  }
  const hasPositiveIncludes = positiveIncludes.length > 0;
  const matchesPositive = hasPositiveIncludes && positiveIncludes.some((prefix) => canonical.startsWith(prefix));
  const hasOnlyPaths = Boolean(onlyPaths && onlyPaths.size > 0);
  const matchesOnly = hasOnlyPaths && onlyPaths.has(canonical);
  if (onlyIncludePaths) {
    if (hasPositiveIncludes && !matchesPositive) {
      return false;
    }
    if (hasOnlyPaths && !matchesOnly) {
      return false;
    }
  } else if (hasOnlyPaths && !matchesOnly && !matchesPositive) {
    return false;
  }
  return true;
}
function shouldSkipTarEntry(relPath, size, typeflag, includePaths, onlyPaths, includeFiles, options) {
  if (typeflag === "5" || typeflag === "g" || typeflag === "x" || relPath.endsWith("/") || typeflag !== "0" && typeflag !== "" && typeflag !== "\0") {
    return { skip: true, reason: "DIR_OR_NON_FILE" };
  }
  const normalized = relPath.replace(/^\.?\/+/, "");
  if (!normalized) {
    return { skip: true, reason: "DIR_OR_NON_FILE" };
  }
  const canonicalPath = normalizeRepoPath(normalized);
  const explicitlyIncluded = hasRepoPathIgnoreCase(includeFiles, canonicalPath);
  const isActiveIgnoreConfig = canonicalPath === ".repomixignore" && options?.disableRepomixIgnore !== true || canonicalPath === ".repomixignore.cf" && options?.disableRepomixIgnoreCf !== true;
  const segments = normalized.split("/");
  const filename = segments[segments.length - 1];
  if (filename === "gemini-bridge.user.js") {
    return { skip: true, reason: "GENERATED_BUNDLE" };
  }
  if (!explicitlyIncluded) {
    if (isFilesOnlyScopeActive(includePaths, includeFiles, options)) {
      return { skip: true, reason: "NOT_INCLUDED" };
    }
    if (isDefaultIgnoredPath(normalized)) {
      return { skip: true, reason: "IGNORED_PATH" };
    }
    if (!isActiveIgnoreConfig) {
      const onlyIncludePaths = options?.onlyIncludePaths !== false;
      const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(includePaths);
      if (negativeExcludes.length > 0 && matchesIgnorePattern(normalized, negativeExcludes)) {
        return { skip: true, reason: "IGNORED_PATH" };
      }
      const hasPositiveIncludes = positiveIncludes.length > 0;
      const matchesPositive = hasPositiveIncludes && positiveIncludes.some((prefix) => normalized.startsWith(prefix));
      const hasOnlyPaths = Boolean(onlyPaths && onlyPaths.size > 0);
      const matchesOnly = hasOnlyPaths && (onlyPaths.has(normalized) || onlyPaths.has(canonicalPath) || Boolean(options?.matchRelatedTest && options.matchRelatedTest(normalized) > 0));
      if (onlyIncludePaths) {
        if (hasPositiveIncludes && !matchesPositive) {
          return { skip: true, reason: "NOT_INCLUDED" };
        }
        if (hasOnlyPaths && !matchesOnly) {
          return { skip: true, reason: "NOT_INCLUDED" };
        }
      } else if (hasOnlyPaths && !matchesOnly && !matchesPositive) {
        return { skip: true, reason: "NOT_INCLUDED" };
      }
    }
  }
  if (size > 524288) {
    return { skip: true, reason: "OVERSIZED" };
  }
  return { skip: false };
}
function extractHeadOidFromPaxHeader(paxText) {
  const match = paxText.match(/(?:^|\n)(?:\d+\s+)?comment=([0-9a-fA-F]{40})(?:\r?\n|$)/) || paxText.match(/\b([0-9a-fA-F]{40})\b/);
  return match ? match[1].toLowerCase() : null;
}

// packages/edge-worker/src/modules/mixerTarStreamReader.ts
function createTarStreamReader(reader) {
  const chunks = [];
  let headIdx = 0;
  let headOffset = 0;
  let queuedBytes = 0;
  let eof = false;
  function compactQueue() {
    if (headIdx > 0 && headIdx >= chunks.length) {
      chunks.length = 0;
      headIdx = 0;
    } else if (headIdx >= 32) {
      chunks.splice(0, headIdx);
      headIdx = 0;
    }
  }
  async function fillTo(count) {
    while (queuedBytes < count) {
      if (eof) return false;
      const { value, done } = await reader.read();
      if (done || !value) {
        eof = true;
        return false;
      }
      if (value.length > 0) {
        chunks.push(value);
        queuedBytes += value.length;
      }
    }
    return true;
  }
  function takeBytes(count) {
    const actual = Math.min(count, queuedBytes);
    if (actual <= 0) return new Uint8Array(0);
    const first = chunks[headIdx];
    if (first.length - headOffset >= actual) {
      const slice = first.subarray(headOffset, headOffset + actual);
      headOffset += actual;
      queuedBytes -= actual;
      if (headOffset >= first.length) {
        headIdx++;
        headOffset = 0;
        compactQueue();
      }
      return slice;
    }
    const out = new Uint8Array(actual);
    let written = 0;
    while (written < actual) {
      const chunk = chunks[headIdx];
      const toCopy = Math.min(chunk.length - headOffset, actual - written);
      out.set(chunk.subarray(headOffset, headOffset + toCopy), written);
      written += toCopy;
      headOffset += toCopy;
      queuedBytes -= toCopy;
      if (headOffset >= chunk.length) {
        headIdx++;
        headOffset = 0;
      }
    }
    compactQueue();
    return out;
  }
  async function discardBytes(count) {
    let remaining = count;
    while (remaining > 0 && queuedBytes > 0) {
      const avail = chunks[headIdx].length - headOffset;
      if (avail <= remaining) {
        remaining -= avail;
        queuedBytes -= avail;
        headIdx++;
        headOffset = 0;
      } else {
        headOffset += remaining;
        queuedBytes -= remaining;
        remaining = 0;
      }
    }
    compactQueue();
    while (remaining > 0 && !eof) {
      const { value, done } = await reader.read();
      if (done || !value) {
        eof = true;
        return;
      }
      if (value.length <= remaining) {
        remaining -= value.length;
      } else {
        chunks.push(value);
        headOffset = remaining;
        queuedBytes = value.length - remaining;
        remaining = 0;
      }
    }
  }
  async function readEntryBytes(size, paddedSize) {
    await fillTo(size);
    const data = takeBytes(size);
    if (paddedSize > size) await discardBytes(paddedSize - size);
    return data;
  }
  return {
    get eof() {
      return eof;
    },
    get queuedBytes() {
      return queuedBytes;
    },
    compactQueue,
    fillTo,
    takeBytes,
    discardBytes,
    readEntryBytes
  };
}
function isZeroTarBlock(header) {
  for (let i = 0; i < 512; i++) {
    if (header[i] !== 0) {
      return false;
    }
  }
  return true;
}
function parseTarHeader(header) {
  const name = parseAsciiString(header, 0, 100);
  const size = parseOctal(header, 124, 12);
  const typeflagRaw = header[156];
  const typeflag = typeflagRaw === 0 || typeflagRaw === 32 ? "0" : String.fromCharCode(typeflagRaw);
  const prefix = parseAsciiString(header, 345, 155);
  const paddedSize = Math.ceil(size / 512) * 512;
  return { name, size, typeflag, prefix, paddedSize };
}
function findLowestRelatedCandidateIndex(candidates) {
  let lowestIdx = 0;
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    const low = candidates[lowestIdx];
    if (cur.score < low.score || cur.score === low.score && cur.path > low.path) {
      lowestIdx = i;
    }
  }
  return lowestIdx;
}
function pruneRelatedTestCandidates(relatedTestCandidates, files, fileTreeEntries) {
  if (relatedTestCandidates.length === 0) return void 0;
  const survivingFilePaths = new Set(files.map((f) => normalizeRepoPath(f.path)));
  const survivingCandidates = [...relatedTestCandidates].filter((c) => survivingFilePaths.has(normalizeRepoPath(c.path))).sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const kept = survivingCandidates.slice(0, MAX_RELATED_TEST_FILES);
  const prunedSet = new Set(survivingCandidates.slice(MAX_RELATED_TEST_FILES).map((c) => normalizeRepoPath(c.path)));
  if (prunedSet.size > 0) {
    for (let i = files.length - 1; i >= 0; i--) {
      if (prunedSet.has(normalizeRepoPath(files[i].path))) {
        files.splice(i, 1);
      }
    }
    for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
      const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, "");
      if (prunedSet.has(normalizeRepoPath(entryPath))) {
        fileTreeEntries.splice(i, 1);
      }
    }
  }
  if (kept.length > 0) {
    return kept.map((c) => normalizeRepoPath(c.path));
  }
  return void 0;
}

// packages/edge-worker/src/modules/mixerTarScan.ts
async function scanTarGzipStream(stream, includePaths, options) {
  const isActiveIgnoreConfig = (path) => {
    const canonical = normalizeRepoPath(path);
    return canonical === ".repomixignore" && options?.disableRepomixIgnore !== true || canonical === ".repomixignore.cf" && options?.disableRepomixIgnoreCf !== true;
  };
  const isExplicitlyIncluded = (path) => hasRepoPathIgnoreCase(options?.includeFiles, path);
  const decompressedStream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = decompressedStream.getReader();
  const tarReader = createTarStreamReader(reader);
  let consecutiveZeroBlocks = 0;
  let headOid = null;
  let nextPaxPath = null;
  const fileTreeEntries = [];
  const files = [];
  const dynamicIgnorePatterns = [];
  const relatedTestCandidates = [];
  const textDecoder = new TextDecoder();
  const skippedFiles = [];
  let totalCollectedBytes = 0;
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  const filesOnlyActive = isFilesOnlyScopeActive(includePaths, options?.includeFiles, {
    onlyIncludePaths: options?.onlyIncludePaths,
    onlyIncludeFiles: options?.onlyIncludeFiles
  });
  const pendingIncludes = new Set(filesOnlyActive ? [] : positiveIncludes);
  try {
    while (!tarReader.eof) {
      const hasHeader = await tarReader.fillTo(512);
      if (!hasHeader && tarReader.queuedBytes < 512) {
        break;
      }
      const header = tarReader.takeBytes(512);
      if (isZeroTarBlock(header)) {
        consecutiveZeroBlocks++;
        if (consecutiveZeroBlocks >= 2) {
          break;
        }
        continue;
      }
      consecutiveZeroBlocks = 0;
      const { name, size, typeflag, prefix, paddedSize } = parseTarHeader(header);
      if (typeflag === "g") {
        const payloadBytes = await tarReader.readEntryBytes(size, paddedSize);
        const paxText = textDecoder.decode(payloadBytes);
        const extracted = extractHeadOidFromPaxHeader(paxText);
        if (extracted) {
          headOid = extracted;
        }
        continue;
      }
      if (typeflag === "x") {
        const payloadBytes = await tarReader.readEntryBytes(size, paddedSize);
        const paxText = textDecoder.decode(payloadBytes);
        const match = paxText.match(/(?:^|\n)\d+\s+path=(.+?)(?:\r?\n|$)/);
        if (match) {
          nextPaxPath = match[1].trim();
        }
        continue;
      }
      const rawEntryPath = nextPaxPath || (prefix ? `${prefix}/${name}` : name);
      nextPaxPath = null;
      const slashIndex = rawEntryPath.indexOf("/");
      if (slashIndex === -1) {
        await tarReader.discardBytes(paddedSize);
        continue;
      }
      const rootPrefix = rawEntryPath.slice(0, slashIndex);
      const relPath = rawEntryPath.slice(slashIndex + 1);
      if (!headOid) {
        const rootMatch = rootPrefix.match(/-([0-9a-fA-F]{40})$/);
        if (rootMatch) {
          headOid = rootMatch[1].toLowerCase();
        }
      }
      if (!relPath || relPath.endsWith("/")) {
        await tarReader.discardBytes(paddedSize);
        continue;
      }
      if (pendingIncludes.size > 0) {
        const normalizedEntryPath = relPath.replace(/^\.?\/+/, "");
        for (const includePrefix of pendingIncludes) {
          if (normalizedEntryPath.startsWith(includePrefix)) {
            pendingIncludes.delete(includePrefix);
          }
        }
      }
      if (dynamicIgnorePatterns.length > 0 && !isActiveIgnoreConfig(relPath) && !isExplicitlyIncluded(relPath) && matchesIgnorePattern(relPath, dynamicIgnorePatterns)) {
        await tarReader.discardBytes(paddedSize);
        continue;
      }
      const filterDecision = shouldSkipTarEntry(
        relPath,
        size,
        typeflag,
        includePaths,
        options?.onlyPaths,
        options?.includeFiles,
        {
          disableRepomixIgnore: options?.disableRepomixIgnore,
          disableRepomixIgnoreCf: options?.disableRepomixIgnoreCf,
          onlyIncludePaths: options?.onlyIncludePaths,
          onlyIncludeFiles: options?.onlyIncludeFiles,
          matchRelatedTest: options?.matchRelatedTest
        }
      );
      if (filterDecision.skip) {
        if (filterDecision.reason === "OVERSIZED") {
          fileTreeEntries.push(`${relPath} [SKIPPED: >512KB]`);
          skippedFiles.push({
            path: relPath,
            reason: "too_large",
            bytes: size
          });
        } else if (filterDecision.reason === "GENERATED_BUNDLE") {
          console.log(`[RepoMix] Skipped file: path=${relPath}, filename=gemini-bridge.user.js`);
        }
        await tarReader.discardBytes(paddedSize);
        continue;
      }
      const isIgnoreConfig = isActiveIgnoreConfig(relPath);
      const canonicalPath = normalizeRepoPath(relPath);
      const includedByAdditiveFolder = options?.onlyIncludePaths === false && positiveIncludes.length > 0 && positiveIncludes.some((prefix2) => canonicalPath.startsWith(prefix2));
      const relatedTestScore = !isIgnoreConfig && !isExplicitlyIncluded(relPath) && !includedByAdditiveFolder && options?.onlyPaths && options.onlyPaths.size > 0 && !options.onlyPaths.has(canonicalPath) && options.matchRelatedTest ? options.matchRelatedTest(canonicalPath) : 0;
      let evictRelatedIdx = -1;
      let evictRelatedBytes = 0;
      if (relatedTestScore > 0 && relatedTestCandidates.length >= MAX_RELATED_TEST_SCAN_CANDIDATES) {
        const lowestIdx = findLowestRelatedCandidateIndex(relatedTestCandidates);
        if (relatedTestScore <= relatedTestCandidates[lowestIdx].score) {
          await tarReader.discardBytes(paddedSize);
          continue;
        }
        evictRelatedIdx = lowestIdx;
        evictRelatedBytes = relatedTestCandidates[lowestIdx].bytes;
      }
      if (!isIgnoreConfig && totalCollectedBytes - evictRelatedBytes + size > MAX_TOTAL_TAR_BYTES) {
        fileTreeEntries.push(`${relPath} [SKIPPED: total mix >24MB]`);
        skippedFiles.push({ path: relPath, reason: "stream_cap", bytes: size });
        await tarReader.discardBytes(paddedSize);
        continue;
      }
      const fileBytes = await tarReader.readEntryBytes(size, paddedSize);
      const content = textDecoder.decode(fileBytes).replace(/\r\n/g, "\n");
      if (content.includes("\0")) {
        continue;
      }
      if (isIgnoreConfig) {
        const newPatterns = parseIgnoreLines(content);
        if (newPatterns.length > 0) {
          dynamicIgnorePatterns.push(...newPatterns);
          for (let i = files.length - 1; i >= 0; i--) {
            if (!isExplicitlyIncluded(files[i].path) && matchesIgnorePattern(files[i].path, dynamicIgnorePatterns)) {
              totalCollectedBytes = Math.max(
                0,
                totalCollectedBytes - (files[i].bytes ?? new TextEncoder().encode(files[i].content).length)
              );
              files.splice(i, 1);
            }
          }
          for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
            const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, "");
            if (!isExplicitlyIncluded(entryPath) && matchesIgnorePattern(entryPath, dynamicIgnorePatterns)) {
              fileTreeEntries.splice(i, 1);
            }
          }
          for (let i = relatedTestCandidates.length - 1; i >= 0; i--) {
            if (matchesIgnorePattern(relatedTestCandidates[i].path, dynamicIgnorePatterns)) {
              relatedTestCandidates.splice(i, 1);
            }
          }
        }
        if (!matchesSelectionFilters(relPath, includePaths, options?.onlyPaths, options?.includeFiles, {
          onlyIncludePaths: options?.onlyIncludePaths,
          onlyIncludeFiles: options?.onlyIncludeFiles
        })) {
          continue;
        }
      }
      if (dynamicIgnorePatterns.length > 0 && !isExplicitlyIncluded(relPath) && matchesIgnorePattern(relPath, dynamicIgnorePatterns)) {
        continue;
      }
      if (relatedTestScore > 0) {
        if (evictRelatedIdx !== -1 && evictRelatedIdx < relatedTestCandidates.length) {
          const evicted = relatedTestCandidates[evictRelatedIdx];
          relatedTestCandidates[evictRelatedIdx] = {
            path: relPath,
            score: relatedTestScore,
            bytes: size
          };
          const evictedCanon = normalizeRepoPath(evicted.path);
          for (let i = files.length - 1; i >= 0; i--) {
            if (normalizeRepoPath(files[i].path) === evictedCanon) {
              totalCollectedBytes = Math.max(0, totalCollectedBytes - (files[i].bytes ?? evicted.bytes));
              files.splice(i, 1);
              break;
            }
          }
          for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
            if (normalizeRepoPath(fileTreeEntries[i]) === evictedCanon) {
              fileTreeEntries.splice(i, 1);
              break;
            }
          }
        } else {
          relatedTestCandidates.push({
            path: relPath,
            score: relatedTestScore,
            bytes: size
          });
        }
      }
      totalCollectedBytes += size;
      fileTreeEntries.push(relPath);
      files.push({ path: relPath, content, bytes: size });
    }
  } catch (err) {
    throw new TarScanError(`Error processing tarball stream: ${err.message}`, headOid);
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }
  const matchedRelatedTestPaths = pruneRelatedTestCandidates(relatedTestCandidates, files, fileTreeEntries);
  return {
    headOid,
    fileTreeEntries,
    files,
    skippedFiles: skippedFiles.length > 0 ? skippedFiles : void 0,
    ...pendingIncludes.size > 0 ? { missingIncludePaths: [...pendingIncludes] } : {},
    ...dynamicIgnorePatterns.length > 0 ? { ignorePatterns: dynamicIgnorePatterns } : {},
    ...matchedRelatedTestPaths ? { matchedRelatedTestPaths } : {}
  };
}

// packages/edge-worker/src/modules/mixDiffFormat.ts
var MAX_DIFF_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffChars;
var MAX_DIFF_FILE_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffFileChars;
var DIFF_PATCH_TRUNCATION_MARKER = "\n... [diff truncated]";
var MIN_EFFECTIVE_DIFF_CHARS = 400;
var MIN_REMAINING_FOR_DIFF = 1e3;
var DIFF_DOC_EXT_RE = /\.(?:md|mdx|txt|info)$/i;
var DIFF_TEST_FILE_RE = /(?:^|\/)(?:test-[^/]+|worker-smoke\.mjs|run-regressions\.mjs|worker-baseline\.json)$|\.(?:test|spec)\.[^/]+$/i;
var DIFF_TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|patches_and_tests)\//i;
function escapeXmlValue(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function cleanDiffRepoPath(rawPath) {
  if (typeof rawPath !== "string") {
    return "";
  }
  const normalized = normalizeRepoPath(rawPath);
  if (!normalized) {
    return "";
  }
  return normalized.split("/").filter((segment) => segment !== "" && segment !== "." && segment !== "..").join("/");
}
function computeEffectiveDiffBudget(params) {
  const remaining = params.maxPackBudget - params.baseOverheadEstimate;
  if (remaining < MIN_REMAINING_FOR_DIFF) {
    return { maxChars: 0, maxFileChars: 0 };
  }
  const baseMaxChars = Math.min(params.platformMaxDiffChars, Math.floor(remaining * 0.4));
  let maxChars = baseMaxChars;
  if (typeof params.filesTotalChars === "number" && params.filesTotalChars >= 0) {
    const remainingAfterFiles = remaining - params.filesTotalChars;
    if (remainingAfterFiles > params.platformMaxDiffChars) {
      const headroomCap = Math.max(
        params.platformMaxDiffChars,
        params.platformMaxDiffHeadroomChars ?? params.platformMaxDiffChars * 2
      );
      const expandedMaxChars = Math.min(
        Math.floor(remainingAfterFiles * 0.6),
        headroomCap,
        Math.floor(remaining * 0.4)
      );
      maxChars = Math.max(baseMaxChars, expandedMaxChars);
    }
  }
  if (maxChars < MIN_EFFECTIVE_DIFF_CHARS) {
    return { maxChars: 0, maxFileChars: 0 };
  }
  const maxFileCap = maxChars > params.platformMaxDiffChars ? params.platformMaxDiffFileHeadroomChars ?? params.platformMaxFileChars : params.platformMaxFileChars;
  const maxFileChars = Math.min(maxFileCap, Math.max(500, Math.floor(maxChars * 0.5)));
  return { maxChars, maxFileChars };
}
function capDiffPatch(patch, maxChars = MAX_DIFF_FILE_CHARS) {
  if (patch.length <= maxChars) {
    return { text: patch, truncated: false };
  }
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) {
    return { text: "", truncated: patch.length > 0 };
  }
  const sliceBudget = limit - DIFF_PATCH_TRUNCATION_MARKER.length;
  if (sliceBudget <= 0) {
    return {
      text: DIFF_PATCH_TRUNCATION_MARKER.trimStart().slice(0, limit),
      truncated: true
    };
  }
  const head = patch.slice(0, sliceBudget);
  const lastNewline = head.lastIndexOf("\n");
  const kept = lastNewline > 0 ? head.slice(0, lastNewline) : head;
  return {
    text: `${kept}${DIFF_PATCH_TRUNCATION_MARKER}`,
    truncated: true
  };
}
function isGeneratedBundlePath(normalizedPath) {
  const slashIdx = normalizedPath.lastIndexOf("/");
  const filename = slashIdx === -1 ? normalizedPath : normalizedPath.slice(slashIdx + 1);
  return filename === "gemini-bridge.user.js";
}
function formatDiffFileLine(entry, maxFileChars) {
  const status = entry.status || "modified";
  const prevAttr = entry.previousPath ? ` previousPath="${escapeXmlValue(entry.previousPath)}"` : "";
  const baseAttrs = `path="${escapeXmlValue(entry.path)}" status="${escapeXmlValue(status)}"${prevAttr}`;
  if (!entry.patch) {
    return {
      line: `  <file ${baseAttrs} diff="unavailable" />`,
      patchTruncated: false
    };
  }
  const capped = capDiffPatch(entry.patch, maxFileChars);
  return {
    line: `  <file ${baseAttrs}><![CDATA[${escapeCdata(capped.text)}]]></file>`,
    patchTruncated: capped.truncated
  };
}
function buildDiffOmittedLine(omittedPaths, maxLineChars) {
  if (omittedPaths.length === 0 || maxLineChars <= 0) {
    return "";
  }
  const maxPreview = Math.min(10, omittedPaths.length);
  for (let previewCount = maxPreview; previewCount >= 1; previewCount--) {
    const shown = omittedPaths.slice(0, previewCount);
    const remaining = omittedPaths.length - previewCount;
    const pathsAttr = remaining > 0 ? `${shown.join(", ")}, +${remaining} more` : shown.join(", ");
    const line = `  <diff_omitted count="${omittedPaths.length}" paths="${escapeXmlValue(pathsAttr)}" reason="diff_char_budget" />`;
    if (line.length <= maxLineChars) {
      return line;
    }
  }
  const fallback = `  <diff_omitted count="${omittedPaths.length}" paths="+${omittedPaths.length} more" reason="diff_char_budget" />`;
  return fallback.length <= maxLineChars ? fallback : "";
}
function buildDiffOpenTag(options, truncated) {
  const rootAttr = options.includesRootCommit ? ' includesRootCommit="true"' : "";
  return `<changed_files_diff base="${escapeXmlValue(options.baseOid)}" head="${escapeXmlValue(options.headOid)}" commitCount="${Math.max(0, Math.floor(options.commitCount))}" truncated="${truncated ? "true" : "false"}" capped="${options.capped ? "true" : "false"}"${rootAttr}>`;
}
function diffPriorityTier(filePath) {
  const normalized = filePath.replace(/^\.?\/+/, "");
  if (normalized.startsWith(".agents/") || normalized.startsWith("plans/") || normalized.startsWith("docs/") || DIFF_DOC_EXT_RE.test(normalized)) {
    return 2;
  }
  if (DIFF_TEST_DIR_RE.test(normalized) || DIFF_TEST_FILE_RE.test(normalized)) {
    return 1;
  }
  return 0;
}
function filterAndSortDiffEntries(files, options) {
  const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(options.includePaths);
  const scoped = [];
  for (const rawEntry of files) {
    const path = cleanDiffRepoPath(rawEntry.path);
    if (!path || isGeneratedBundlePath(path)) {
      continue;
    }
    const explicitlyIncluded = hasRepoPathIgnoreCase(options.includeFiles, path);
    if (!explicitlyIncluded) {
      if (options.isDefaultIgnored?.(path)) {
        continue;
      }
      if (negativeExcludes.length > 0 && matchesIgnorePattern(path, negativeExcludes)) {
        continue;
      }
      if (options.onlyIncludePaths !== false && positiveIncludes.length > 0 && !positiveIncludes.some((prefix) => path.startsWith(prefix))) {
        continue;
      }
      if (options.ignorePatterns && options.ignorePatterns.length > 0 && matchesIgnorePattern(path, options.ignorePatterns)) {
        continue;
      }
    }
    const previousPath = rawEntry.previousPath ? cleanDiffRepoPath(rawEntry.previousPath) : "";
    scoped.push({
      path,
      status: rawEntry.status || "modified",
      ...previousPath ? { previousPath } : {},
      ...rawEntry.patch ? { patch: rawEntry.patch } : {}
    });
  }
  scoped.sort(
    (a, b) => diffPriorityTier(a.path) - diffPriorityTier(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
  return scoped;
}
function packDiffEntriesXml(scoped, options) {
  if (scoped.length === 0) {
    return { xml: "", fileCount: 0, truncated: false };
  }
  if (options.maxChars < MIN_EFFECTIVE_DIFF_CHARS) {
    return { xml: "", fileCount: 0, truncated: true };
  }
  const formatted = scoped.map((entry) => ({
    path: entry.path,
    ...formatDiffFileLine(entry, options.maxFileChars)
  }));
  const anyPatchTruncated = formatted.some((item) => item.patchTruncated);
  const closeTag = "</changed_files_diff>";
  const fullOpenTag = buildDiffOpenTag(options, anyPatchTruncated);
  const fullXml = [fullOpenTag, ...formatted.map((item) => item.line), closeTag].join("\n");
  if (fullXml.length <= options.maxChars) {
    return {
      xml: fullXml,
      fileCount: formatted.length,
      truncated: anyPatchTruncated
    };
  }
  const truncatedOpenTag = buildDiffOpenTag(options, true);
  const wrapperOverhead = truncatedOpenTag.length + closeTag.length + 2;
  const minOmittedReserve = `  <diff_omitted count="${formatted.length}" paths="+${formatted.length} more" reason="diff_char_budget" />`.length;
  const maxBodyWithOmitted = options.maxChars - wrapperOverhead - minOmittedReserve - 1;
  const includedIndices = [];
  let bodyLen = 0;
  for (let i = 0; i < formatted.length; i++) {
    const lineLen = formatted[i].line.length;
    const nextBodyLen = bodyLen + (includedIndices.length > 0 ? 1 : 0) + lineLen;
    if (nextBodyLen <= maxBodyWithOmitted) {
      includedIndices.push(i);
      bodyLen = nextBodyLen;
    }
  }
  while (true) {
    const includedSet = new Set(includedIndices);
    const includedLines = includedIndices.map((idx) => formatted[idx].line);
    const omittedPaths = formatted.filter((_, idx) => !includedSet.has(idx)).map((item) => item.path);
    const innerBodyLen = includedLines.length > 0 ? includedLines.join("\n").length : 0;
    const omittedBudget = options.maxChars - wrapperOverhead - innerBodyLen - (includedLines.length > 0 ? 1 : 0);
    const omittedLine = buildDiffOmittedLine(omittedPaths, omittedBudget);
    if (omittedLine) {
      const innerParts = includedLines.length > 0 ? [...includedLines, omittedLine] : [omittedLine];
      const xml = [truncatedOpenTag, ...innerParts, closeTag].join("\n");
      if (xml.length <= options.maxChars) {
        return { xml, fileCount: includedLines.length, truncated: true };
      }
    }
    if (includedIndices.length === 0) {
      return { xml: "", fileCount: 0, truncated: true };
    }
    includedIndices.pop();
  }
}

// packages/edge-worker/src/modules/mixDiff.ts
var DIFF_REVIEW_INSTRUCTION = "CHANGED-FILE DIFF: When a changed_files_diff section is present, it shows the exact commit changes; use it to focus the review. It never replaces the authoritative file contents below.";
function escapeXml(str) {
  return escapeXmlValue(str);
}
function appendMixInstructions(baseInstructionsXml, extraLines) {
  if (!extraLines || extraLines.length === 0) {
    return baseInstructionsXml;
  }
  const filtered = extraLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (filtered.length === 0) {
    return baseInstructionsXml;
  }
  const extraBlock = filtered.join("\n");
  const closingTag = "</instructions>";
  const closingIdx = baseInstructionsXml.lastIndexOf(closingTag);
  if (closingIdx === -1) {
    return baseInstructionsXml ? `${baseInstructionsXml}
${extraBlock}` : extraBlock;
  }
  const before = baseInstructionsXml.slice(0, closingIdx);
  const after = baseInstructionsXml.slice(closingIdx);
  const separator = before.length === 0 || before.endsWith("\n") ? "" : "\n";
  return `${before}${separator}${extraBlock}
${after}`;
}
function collectChangedFilesFromFiles(files) {
  const byPath = /* @__PURE__ */ new Map();
  if (!Array.isArray(files)) {
    return [];
  }
  for (const file of files) {
    if (!file) {
      continue;
    }
    const path = cleanDiffRepoPath(file.filename);
    if (!path) {
      continue;
    }
    const previousPath = cleanDiffRepoPath(file.previous_filename);
    const rawStatus = typeof file.status === "string" ? file.status.trim() : "";
    const status = rawStatus || "modified";
    const rawPatch = typeof file.patch === "string" && file.patch.length > 0 ? file.patch : void 0;
    const existing = byPath.get(path);
    if (!existing) {
      byPath.set(path, {
        path,
        status,
        ...previousPath ? { previousPath } : {},
        ...rawPatch ? { patch: rawPatch } : {}
      });
    } else {
      if (!existing.previousPath && previousPath) {
        existing.previousPath = previousPath;
      }
      if (!existing.patch && rawPatch) {
        existing.patch = rawPatch;
      }
    }
  }
  return Array.from(byPath.values());
}
function formatChangedFilesDiffXml(files, options) {
  const scoped = filterAndSortDiffEntries(files, options);
  return packDiffEntriesXml(scoped, options);
}
function buildScopedDiffXmlForMix(params) {
  const { request } = params;
  const limits = getPlatformMixLimits(request.clientPlatform);
  const requestedMaxChars = request.maxChunkChars ?? limits.defaultChars;
  const requestedMaxBytes = request.maxChunkBytes ?? limits.hardLimit;
  const requestedMaxTokens = request.maxChunkTokens ?? Math.ceil(limits.hardLimit / 4);
  const canEscalateBudget = (request.maxChunkChars === void 0 || request.maxChunkChars === limits.defaultChars) && request.maxChunkBytes === void 0 && request.maxChunkTokens === void 0;
  const effectiveMaxChars = Math.min(requestedMaxChars, requestedMaxBytes, requestedMaxTokens * 4, limits.hardLimit);
  const maxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;
  const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
  const cappedTreeLen = params.capFileTree(params.fileTreeEntries, maxTreeChars).length;
  const baseOverheadEstimate = params.defaultInstructionsLength + DIFF_REVIEW_INSTRUCTION.length + Math.min(params.maxRecentCommitsChars, params.recentCommitsLength) + cappedTreeLen + 600;
  const diffBudget = computeEffectiveDiffBudget({
    platformMaxDiffChars: limits.maxDiffChars,
    platformMaxFileChars: limits.maxDiffFileChars,
    platformMaxDiffHeadroomChars: limits.maxDiffHeadroomChars,
    platformMaxDiffFileHeadroomChars: limits.maxDiffFileHeadroomChars,
    maxPackBudget,
    baseOverheadEstimate,
    filesTotalChars: params.filesTotalChars
  });
  return formatChangedFilesDiffXml(params.changedFiles, {
    baseOid: params.baseOid,
    headOid: params.headOid,
    commitCount: params.commitCount,
    capped: params.capped,
    includesRootCommit: params.includesRootCommit,
    maxChars: diffBudget.maxChars,
    maxFileChars: diffBudget.maxFileChars,
    includePaths: request.includePaths,
    onlyIncludePaths: request.onlyIncludePaths,
    includeFiles: params.includeFiles,
    ignorePatterns: params.ignorePatterns,
    isDefaultIgnored: params.isDefaultIgnored
  });
}

// packages/edge-worker/src/modules/mixSerializer.ts
var CONTINUATION_MIX_INSTRUCTIONS = (partNum, totalParts) => `<instructions>
# Part ${partNum}/${totalParts} Continuation: Refer to Part 1 for master file_tree and modification protocol.
</instructions>`;
function formatFileXml(file) {
  return `  <file path="${escapeXml(file.path)}"><![CDATA[${escapeCdata(file.content)}]]></file>`;
}
function buildPartXml(params) {
  const safeOwner = escapeXml(params.owner);
  const safeRepo = escapeXml(params.repo);
  const safeBranch = escapeXml(params.branch);
  const safeHeadOid = escapeXml(params.headOid);
  const repoAttr = params.partNum !== void 0 && params.totalParts !== void 0 ? `<repository repo="${safeOwner}/${safeRepo}" branch="${safeBranch}" headOid="${safeHeadOid}" part="${params.partNum}" totalParts="${params.totalParts}">` : `<repository repo="${safeOwner}/${safeRepo}" branch="${safeBranch}" headOid="${safeHeadOid}">`;
  const sections = [repoAttr];
  if (params.instructionsText) {
    sections.push(params.instructionsText);
  }
  if (params.truncationNoticeText) {
    sections.push(params.truncationNoticeText);
  }
  if (params.recentCommitsText) {
    sections.push(params.recentCommitsText);
  }
  if (params.diffText) {
    sections.push(params.diffText);
  }
  if (params.treeText) {
    sections.push("<file_tree>", params.treeText, "</file_tree>");
  }
  if (params.omittedManifestText) {
    sections.push(params.omittedManifestText);
  }
  sections.push("<files>", ...params.fileXmlList, "</files>", "</repository>");
  return sections.join("\n");
}
function fitPartXml(params) {
  const build = (meta, diff) => buildPartXml({
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    headOid: params.headOid,
    partNum: params.partNum,
    totalParts: params.totalParts,
    instructionsText: params.instructionsText,
    truncationNoticeText: params.truncationNoticeText,
    recentCommitsText: meta || void 0,
    diffText: diff || void 0,
    treeText: params.treeText,
    omittedManifestText: params.omittedManifestText,
    fileXmlList: params.fileEntries.map(
      (e) => e.fileXml ?? formatFileXml({
        path: e.relativePath ?? e.path ?? "",
        content: e.content
      })
    )
  });
  let metadata = params.metadata ?? "";
  let diffText = params.diffText ?? "";
  let xml = build(metadata, diffText);
  if (xml.length > params.hardLimit && metadata && params.capMetadataFn) {
    metadata = params.capMetadataFn(metadata, Math.max(0, metadata.length - (xml.length - params.hardLimit) - 1));
    xml = build(metadata, diffText);
  }
  if (xml.length > params.hardLimit && metadata) {
    metadata = "";
    xml = build(metadata, diffText);
  }
  if (xml.length > params.hardLimit && diffText) {
    diffText = "";
    xml = build(metadata, diffText);
  }
  return {
    xml,
    entries: params.fileEntries,
    metadata,
    diffDropped: Boolean(params.diffText) && !diffText
  };
}
function canFileFitContinuationPart(params) {
  const xml = buildPartXml({
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    headOid: params.headOid,
    partNum: params.maxParts,
    totalParts: params.maxParts,
    instructionsText: CONTINUATION_MIX_INSTRUCTIONS(params.maxParts, params.maxParts),
    treeText: "",
    fileXmlList: [params.file.fileXml]
  });
  return xml.length <= params.maxPartChars;
}
function packFilesIntoBuckets(params) {
  if (params.partBudget <= 0) {
    return {
      buckets: params.files.map((f) => [f]),
      allWithinBudget: false
    };
  }
  const { owner, repo, branch, headOid, maxParts, partBudget } = params;
  const part1EmptyLen = buildPartXml({
    owner,
    repo,
    branch,
    headOid,
    partNum: 1,
    totalParts: maxParts,
    instructionsText: params.part1Instructions,
    truncationNoticeText: params.part1Notice || void 0,
    recentCommitsText: params.part1RecentCommits || void 0,
    diffText: params.part1Diff || void 0,
    treeText: params.part1TreeText,
    omittedManifestText: params.part1Manifest || void 0,
    fileXmlList: []
  }).length + (params.part1ReserveChars ?? 0);
  const contBaseCache = /* @__PURE__ */ new Map();
  function getContBaseLen(partNum) {
    const cached = contBaseCache.get(partNum);
    if (cached !== void 0) return cached;
    const xml = buildPartXml({
      owner,
      repo,
      branch,
      headOid,
      partNum,
      totalParts: maxParts,
      instructionsText: CONTINUATION_MIX_INSTRUCTIONS(partNum, maxParts),
      treeText: "",
      fileXmlList: []
    });
    const len = xml.length;
    contBaseCache.set(partNum, len);
    return len;
  }
  function candidateBucketSize(bucketIndex, current, addedFile) {
    const newCount = current.entries.length + (addedFile ? 1 : 0);
    const newFilesXmlChars = current.filesXmlChars + (addedFile ? addedFile.fileXml.length : 0);
    if (bucketIndex === 0) {
      return part1EmptyLen + newFilesXmlChars + newCount;
    }
    const partNum = bucketIndex + 1;
    return getContBaseLen(partNum) + newFilesXmlChars + newCount;
  }
  const packList = [...params.files].sort(
    (a, b) => b.fileXml.length - a.fileXml.length || a.path.localeCompare(b.path)
  );
  const buckets = [];
  let allWithinBudget = true;
  for (const file of packList) {
    let placed = false;
    for (let i = 0; i < buckets.length; i++) {
      const size = candidateBucketSize(i, buckets[i], file);
      if (size <= partBudget) {
        buckets[i].entries.push(file);
        buckets[i].filesXmlChars += file.fileXml.length;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const nextIdx = buckets.length;
      const emptyState = { entries: [], filesXmlChars: 0 };
      if (nextIdx === 0 && candidateBucketSize(0, emptyState, file) > partBudget) {
        const fitsContinuation = candidateBucketSize(1, emptyState, file) <= partBudget;
        if (fitsContinuation && part1EmptyLen <= partBudget) {
          buckets.push({ entries: [], filesXmlChars: 0 });
          buckets.push({
            entries: [file],
            filesXmlChars: file.fileXml.length
          });
          placed = true;
        }
      }
      if (!placed) {
        const size = candidateBucketSize(nextIdx, emptyState, file);
        if (size > partBudget) {
          allWithinBudget = false;
        }
        buckets.push({
          entries: [file],
          filesXmlChars: file.fileXml.length
        });
      }
    }
  }
  if (buckets.length > maxParts) {
    allWithinBudget = false;
  }
  return {
    buckets: buckets.map((b) => b.entries),
    allWithinBudget
  };
}

// packages/edge-worker/src/modules/mixContinuation.ts
var MAX_CONTINUATION_PARTS = PLATFORM_MIX_LIMITS.gemini.maxContinuationParts;
function packContinuationBuckets(params) {
  if (params.partBudget <= 0 || params.files.length === 0) {
    return {
      buckets: params.files.map((f) => [f]),
      allWithinBudget: params.files.length === 0
    };
  }
  const { owner, repo, branch, headOid, basePartCount, maxContinuationParts, partBudget } = params;
  const grandMaxParts = basePartCount + maxContinuationParts;
  const contBaseCache = /* @__PURE__ */ new Map();
  function getContBaseLen(partNum) {
    const cached = contBaseCache.get(partNum);
    if (cached !== void 0) return cached;
    const xml = buildPartXml({
      owner,
      repo,
      branch,
      headOid,
      partNum,
      totalParts: grandMaxParts,
      instructionsText: CONTINUATION_MIX_INSTRUCTIONS(partNum, grandMaxParts),
      treeText: "",
      fileXmlList: []
    });
    const len = xml.length;
    contBaseCache.set(partNum, len);
    return len;
  }
  function candidateBucketSize(bucketIndex, current, addedFile) {
    const newCount = current.entries.length + (addedFile ? 1 : 0);
    const newFilesXmlChars = current.filesXmlChars + (addedFile ? addedFile.fileXml.length : 0);
    const partNum = basePartCount + bucketIndex + 1;
    return getContBaseLen(partNum) + newFilesXmlChars + newCount;
  }
  const packList = [...params.files].sort(
    (a, b) => b.fileXml.length - a.fileXml.length || a.path.localeCompare(b.path)
  );
  const buckets = [];
  let allWithinBudget = true;
  for (const file of packList) {
    let placed = false;
    for (let i = 0; i < buckets.length; i++) {
      const size = candidateBucketSize(i, buckets[i], file);
      if (size <= partBudget) {
        buckets[i].entries.push(file);
        buckets[i].filesXmlChars += file.fileXml.length;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const nextIdx = buckets.length;
      const emptyState = {
        entries: [],
        filesXmlChars: 0
      };
      const size = candidateBucketSize(nextIdx, emptyState, file);
      if (size > partBudget) {
        allWithinBudget = false;
      }
      buckets.push({
        entries: [file],
        filesXmlChars: file.fileXml.length
      });
    }
  }
  if (buckets.length > maxContinuationParts) {
    allWithinBudget = false;
  }
  return {
    buckets: buckets.map((b) => b.entries),
    allWithinBudget
  };
}
function buildContinuationParts(params) {
  const {
    owner,
    repo,
    branch,
    headOid,
    basePartCount,
    omittedEntries,
    effectiveMaxChars,
    maxPackBudget,
    canEscalateBudget,
    hardLimit,
    escalateChars
  } = params;
  const maxContParts = Math.max(0, Math.floor(params.maxContinuationParts ?? MAX_CONTINUATION_PARTS));
  if (!omittedEntries || omittedEntries.length === 0 || maxContParts <= 0) {
    return { continuationParts: [], coveredFilesCount: 0, coveredPaths: [] };
  }
  const entries = omittedEntries.map((f) => ({
    ...f,
    fileXml: f.fileXml ?? formatFileXml({ path: f.path, content: f.content })
  }));
  function partitionContinuation(budgetChars, source) {
    const partBudget = Math.min(budgetChars, maxPackBudget, hardLimit);
    return packContinuationBuckets({
      owner,
      repo,
      branch,
      headOid,
      basePartCount,
      maxContinuationParts: maxContParts,
      partBudget,
      files: source
    });
  }
  const initialPack = partitionContinuation(maxPackBudget, entries);
  let keptFiles = entries;
  if (!initialPack.allWithinBudget || initialPack.buckets.length > maxContParts) {
    const selection = selectFilesWithinPartLimit(
      entries,
      (subset) => {
        const res = partitionContinuation(maxPackBudget, subset);
        return res.allWithinBudget ? res.buckets.length : maxContParts + 1;
      },
      maxContParts
    );
    keptFiles = selection.kept;
  }
  if (keptFiles.length === 0) {
    return { continuationParts: [], coveredFilesCount: 0, coveredPaths: [] };
  }
  const candidateEscalate = escalateChars ?? PLATFORM_MIX_LIMITS.gemini.escalateChars;
  const budgetLadder = canEscalateBudget ? [
    effectiveMaxChars,
    ...candidateEscalate > effectiveMaxChars && candidateEscalate < hardLimit ? [candidateEscalate] : [],
    hardLimit
  ] : [effectiveMaxChars];
  const triedBudgets = [];
  let chunkBuckets = [];
  for (const budget of budgetLadder) {
    if (triedBudgets.includes(budget)) continue;
    const packed = partitionContinuation(budget, keptFiles);
    chunkBuckets = packed.buckets;
    triedBudgets.push(budget);
    if (packed.allWithinBudget && chunkBuckets.length <= maxContParts) {
      break;
    }
  }
  if (chunkBuckets.length > maxContParts) {
    throw new Error(
      `RepoMix continuation invariant failed: ${chunkBuckets.length} parts after selecting within ${maxContParts}.`
    );
  }
  const totalParts = basePartCount + chunkBuckets.length;
  const continuationParts = [];
  const coveredPaths = [];
  let coveredFilesCount = 0;
  for (let i = 0; i < chunkBuckets.length; i++) {
    const bucket = chunkBuckets[i];
    const partIndex = basePartCount + i + 1;
    const partInstructions = CONTINUATION_MIX_INSTRUCTIONS(partIndex, totalParts);
    const fitted = fitPartXml({
      owner,
      repo,
      branch,
      headOid,
      partNum: partIndex,
      totalParts,
      instructionsText: partInstructions,
      treeText: "",
      fileEntries: bucket,
      hardLimit
    });
    const partXml = fitted.xml;
    if (partXml.length > hardLimit) {
      throw new Error(
        `RepoMix continuation part ${partIndex} serialized to ${partXml.length} characters, exceeding the ${hardLimit}-character limit.`
      );
    }
    if (partXml.length > maxPackBudget) {
      throw new Error(
        `RepoMix continuation part ${partIndex} serialized to ${partXml.length} characters, exceeding the ${maxPackBudget}-character budget.`
      );
    }
    coveredFilesCount += fitted.entries.length;
    for (const entry of fitted.entries) {
      coveredPaths.push(entry.path);
    }
    continuationParts.push({
      partIndex,
      totalParts,
      fileName: `repo-mix.part${partIndex}.txt`,
      xmlContent: partXml,
      stats: {
        fileCount: fitted.entries.length,
        estimatedTokens: Math.ceil(partXml.length / 4),
        charCount: partXml.length
      }
    });
  }
  return { continuationParts, coveredFilesCount, coveredPaths };
}

// packages/edge-worker/src/modules/mixChunkerHelpers.ts
var HARD_GEMINI_CHAR_LIMIT = PLATFORM_MIX_LIMITS.gemini.hardLimit;
function filterFilesWithinPartBudget(params) {
  const { owner, repo, branch, headOid, maxParts, maxPackBudget, files } = params;
  const validFiles = [];
  const omitted = [];
  for (const f of files) {
    const fileXml = formatFileXml(f);
    const fits = canFileFitContinuationPart({
      owner,
      repo,
      branch,
      headOid,
      maxParts,
      file: { path: f.path, content: f.content, fileXml },
      maxPartChars: maxPackBudget
    });
    if (!fits) {
      omitted.push({
        path: f.path,
        reason: "file_over_hard_limit",
        chars: f.content.length
      });
      continue;
    }
    validFiles.push({ path: f.path, content: f.content, fileXml });
  }
  if (validFiles.length === 0 && files.length > 0) {
    const sample = omitted.slice(0, 5).map((entry) => entry.path).join(", ");
    const suffix = omitted.length > 5 ? ` and ${omitted.length - 5} more` : "";
    throw new Error(
      `RepoMix cannot include any file: all ${files.length} file(s) exceed the ${maxPackBudget}-character limit (${sample}${suffix}).`
    );
  }
  return { validFiles, omitted };
}
function packBucketsWithBudgetLadder(params) {
  const { effectiveMaxChars, escalateChars, hardLimit, canEscalateBudget, partition } = params;
  const budgetLadder = canEscalateBudget ? [effectiveMaxChars, Math.min(escalateChars, hardLimit), hardLimit].filter(
    (step, idx, arr) => step >= effectiveMaxChars && arr.indexOf(step) === idx
  ) : [effectiveMaxChars];
  const triedBudgets = [];
  let chunkBuckets = [];
  for (const budget of budgetLadder) {
    if (triedBudgets.includes(budget)) continue;
    const packed = partition(budget);
    chunkBuckets = packed.buckets;
    triedBudgets.push(budget);
    if (packed.allWithinBudget && chunkBuckets.length <= params.maxParts) break;
  }
  if (chunkBuckets.length > params.maxParts) {
    throw new Error(
      `RepoMix truncation invariant failed: ${chunkBuckets.length} parts after selecting within ${params.maxParts}.`
    );
  }
  return {
    chunkBuckets,
    budgetUsed: triedBudgets[triedBudgets.length - 1] ?? effectiveMaxChars
  };
}
function buildContinuationOutcome(params) {
  const contRes = buildContinuationParts(params);
  return {
    continuationParts: contRes.continuationParts,
    continuationCoveredPaths: contRes.coveredPaths,
    continuationFilesCount: contRes.coveredFilesCount,
    continuationPartsCount: contRes.continuationParts.length
  };
}
function resolvePart1OmittedManifest(params) {
  const { unrecoverableOmitted, manifestMaxChars, part1ReserveChars, maxPackBudget, measureBasePart1Length } = params;
  if (unrecoverableOmitted.length === 0) return "";
  let manifestBudget = manifestMaxChars;
  if (part1ReserveChars < manifestMaxChars + 1200) {
    const baseLen = measureBasePart1Length();
    manifestBudget = Math.max(0, Math.min(manifestMaxChars, maxPackBudget - baseLen - 1));
  }
  return manifestBudget >= 120 || part1ReserveChars >= manifestMaxChars + 1200 ? buildOmittedManifest(unrecoverableOmitted, manifestBudget) : "";
}
function resolvePart1OverheadAndMetadata(params) {
  let part1DiffText = params.diffText || void 0;
  let prePackDiffDropped = false;
  let part1OverheadChars = params.measurePart1Overhead(part1DiffText);
  if (part1DiffText && (params.splitOutput === true || params.omittedCount > 0 || params.splitOutput !== false && params.validFilesCount > 1 && part1OverheadChars + params.rawFilesChars > params.effectiveMaxChars) && part1OverheadChars > Math.floor(params.maxPackBudget * 0.65)) {
    part1DiffText = void 0;
    prePackDiffDropped = true;
    part1OverheadChars = params.measurePart1Overhead(void 0);
  }
  const metadataBudget = Math.max(0, Math.min(params.recentCommitsMaxChars, params.maxPackBudget - part1OverheadChars));
  return { part1DiffText, prePackDiffDropped, part1OverheadChars, metadataBudget };
}
function tryBuildSinglePartResult(params) {
  const singleRawXml = buildPartXml({
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    headOid: params.headOid,
    instructionsText: params.part1Instructions,
    recentCommitsText: params.cappedRecentCommitsText || void 0,
    diffText: params.part1DiffText,
    treeText: params.fullTreeXml,
    fileXmlList: params.validFiles.map((f) => f.fileXml)
  });
  const single = params.fitPart({
    instructionsText: params.part1Instructions,
    metadata: params.cappedRecentCommitsText,
    diffText: params.part1DiffText,
    treeText: params.fullTreeXml,
    fileEntries: params.validFiles
  });
  const shouldSplit = (params.limits.platform === "gemini" ? single.xml.length > HARD_GEMINI_CHAR_LIMIT : single.xml.length > params.limits.hardLimit) || single.xml.length > params.maxPackBudget || params.splitOutput !== false && params.validFiles.length > 1 && singleRawXml.length > params.effectiveMaxChars;
  if (shouldSplit) return null;
  return {
    xmlContent: single.xml,
    isChunked: false,
    ...params.prePackDiffDropped || single.diffDropped ? { diffDropped: true } : {},
    stats: {
      fileCount: single.entries.length,
      totalFileCount: params.totalFileCount,
      estimatedTokens: Math.ceil(single.xml.length / 4),
      charCount: single.xml.length
    }
  };
}
function assembleChunkedMixResult(params) {
  const { chunkBuckets, limits, maxPackBudget } = params;
  const totalParts = chunkBuckets.length;
  const parts = [];
  let totalChars = 0;
  let emittedFileCount = 0;
  let part1DiffDropped = false;
  for (let i = 0; i < totalParts; i++) {
    const partNum = i + 1;
    const fitted = params.fitPart({
      partNum,
      totalParts,
      instructionsText: partNum === 1 ? params.part1Instructions : CONTINUATION_MIX_INSTRUCTIONS(partNum, totalParts),
      truncationNoticeText: partNum === 1 ? params.part1Extras.notice || void 0 : void 0,
      metadata: partNum === 1 ? params.cappedRecentCommitsText : "",
      diffText: partNum === 1 ? params.part1DiffText : void 0,
      treeText: i === 0 ? params.fullTreeXml : "",
      omittedManifestText: partNum === 1 ? params.part1Extras.manifest || void 0 : void 0,
      fileEntries: chunkBuckets[i]
    });
    if (partNum === 1) part1DiffDropped = params.prePackDiffDropped || fitted.diffDropped;
    const partXml = fitted.xml;
    if (limits.platform === "gemini" && partXml.length > HARD_GEMINI_CHAR_LIMIT) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${HARD_GEMINI_CHAR_LIMIT}-character limit.`
      );
    }
    if (partXml.length > limits.hardLimit) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${limits.hardLimit}-character limit.`
      );
    }
    if (partXml.length > maxPackBudget) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${maxPackBudget}-character budget.`
      );
    }
    totalChars += partXml.length;
    emittedFileCount += fitted.entries.length;
    parts.push({
      partIndex: partNum,
      totalParts,
      fileName: totalParts === 1 ? "repo-mix.txt" : `repo-mix.part${partNum}.txt`,
      xmlContent: partXml,
      stats: {
        fileCount: fitted.entries.length,
        estimatedTokens: Math.ceil(partXml.length / 4),
        charCount: partXml.length
      }
    });
  }
  if (parts.length > limits.maxParts || emittedFileCount + params.omitted.length !== params.totalFileCount) {
    throw new Error(
      `RepoMix output could not preserve the file accounting within ${limits.maxParts} conforming parts.`
    );
  }
  const truncation = buildMixTruncation({
    omitted: params.omitted,
    requiredParts: params.requiredParts,
    maxParts: limits.maxParts,
    includedFiles: emittedFileCount,
    totalFiles: params.totalFileCount,
    enableContinuation: params.enableContinuation,
    continuationPartsCount: params.continuationPartsCount,
    continuationFilesCount: params.continuationFilesCount
  });
  return {
    xmlContent: parts[0]?.xmlContent ?? "",
    parts,
    ...params.continuationParts.length > 0 ? { continuationParts: params.continuationParts } : {},
    isChunked: true,
    ...part1DiffDropped ? { diffDropped: true } : {},
    ...truncation ? { truncation } : {},
    stats: {
      fileCount: emittedFileCount,
      totalFileCount: params.totalFileCount,
      estimatedTokens: Math.ceil(totalChars / 4),
      charCount: totalChars
    }
  };
}

// packages/edge-worker/src/modules/mixChunker.ts
var DEFAULT_MAX_CHUNK_CHARS = PLATFORM_MIX_LIMITS.gemini.defaultChars;
var HARD_GEMINI_CHAR_LIMIT2 = PLATFORM_MIX_LIMITS.gemini.hardLimit;
var MAX_GEMINI_PARTS = PLATFORM_MIX_LIMITS.gemini.maxParts;
var DEFAULT_MAX_CHUNK_BYTES = 512 * 1024;
var MAX_RECENT_COMMITS_CHARS = 8e3;
var ONLY_LAST_COMMITS_METADATA_CHARS = 24e3;
var RECENT_COMMITS_TRUNCATION_MARKER = "... [recent_commits truncated to preserve character budget]";
function capRecentCommitsText(text, maxChars = MAX_RECENT_COMMITS_CHARS) {
  if (!text || text.trim().length === 0) return "";
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const sliceBudget = limit - RECENT_COMMITS_TRUNCATION_MARKER.length - 1;
  if (sliceBudget <= 0) return RECENT_COMMITS_TRUNCATION_MARKER.slice(0, limit);
  const head = text.slice(0, sliceBudget);
  const lastNewline = head.lastIndexOf("\n");
  const kept = lastNewline > 0 ? head.slice(0, lastNewline) : head;
  return `${kept}
${RECENT_COMMITS_TRUNCATION_MARKER}`;
}
var DEFAULT_MIX_INSTRUCTIONS = buildDefaultMixInstructions();
function buildChunkedMixXml(input) {
  const limits = getPlatformMixLimits(input.clientPlatform);
  const part1Instructions = appendMixInstructions(DEFAULT_MIX_INSTRUCTIONS, input.extraInstructions);
  const {
    owner,
    repo,
    branch,
    headOid,
    fileTreeEntries,
    files,
    maxChunkChars = limits.defaultChars,
    maxChunkBytes = limits.hardLimit,
    maxChunkTokens = Math.ceil(limits.hardLimit / 4),
    splitOutput
  } = input;
  const canEscalateBudget = (input.maxChunkChars === void 0 || input.maxChunkChars === limits.defaultChars) && input.maxChunkBytes === void 0 && input.maxChunkTokens === void 0;
  const effectiveMaxChars = Math.min(maxChunkChars, maxChunkBytes, maxChunkTokens * 4, limits.hardLimit);
  const maxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;
  const treeEntries = [...fileTreeEntries];
  const { validFiles, omitted } = filterFilesWithinPartBudget({
    owner,
    repo,
    branch,
    headOid,
    maxParts: limits.maxParts,
    maxPackBudget,
    files
  });
  const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
  let fullTreeXml = capFileTree(treeEntries, maxTreeChars);
  const measurePart1Overhead = (diff, tree = fullTreeXml) => buildPartXml({
    owner,
    repo,
    branch,
    headOid,
    partNum: 1,
    totalParts: limits.maxParts,
    instructionsText: part1Instructions,
    diffText: diff,
    treeText: tree,
    fileXmlList: []
  }).length;
  const rawFilesChars = validFiles.reduce((sum, f) => sum + f.fileXml.length + 1, 0);
  let { part1DiffText, prePackDiffDropped, part1OverheadChars, metadataBudget } = resolvePart1OverheadAndMetadata({
    measurePart1Overhead,
    diffText: input.diffText,
    splitOutput,
    omittedCount: omitted.length,
    validFilesCount: validFiles.length,
    rawFilesChars,
    effectiveMaxChars,
    maxPackBudget,
    recentCommitsMaxChars: input.recentCommitsMaxChars ?? MAX_RECENT_COMMITS_CHARS
  });
  const cappedRecentCommitsText = capRecentCommitsText(input.recentCommitsText, metadataBudget);
  function fitPart(params) {
    return fitPartXml({
      owner,
      repo,
      branch,
      headOid,
      ...params,
      hardLimit: Math.min(maxPackBudget, limits.hardLimit),
      capMetadataFn: capRecentCommitsText
    });
  }
  if (splitOutput !== true && omitted.length === 0 && part1OverheadChars + rawFilesChars <= limits.hardLimit) {
    const singleResult = tryBuildSinglePartResult({
      owner,
      repo,
      branch,
      headOid,
      limits,
      effectiveMaxChars,
      maxPackBudget,
      splitOutput,
      part1Instructions,
      cappedRecentCommitsText,
      part1DiffText,
      prePackDiffDropped,
      fullTreeXml,
      validFiles,
      totalFileCount: files.length,
      fitPart
    });
    if (singleResult) return singleResult;
  }
  let part1Extras = { notice: "", manifest: "" };
  function partitionFiles(budgetChars, source = validFiles, part1ReserveChars2 = 0) {
    const partBudget = Math.min(budgetChars, maxPackBudget, limits.hardLimit);
    return packFilesIntoBuckets({
      owner,
      repo,
      branch,
      headOid,
      maxParts: limits.maxParts,
      partBudget,
      part1Instructions,
      part1Notice: part1Extras.notice || void 0,
      part1RecentCommits: cappedRecentCommitsText || void 0,
      part1Diff: part1DiffText,
      part1TreeText: fullTreeXml,
      part1Manifest: part1Extras.manifest || void 0,
      part1ReserveChars: part1ReserveChars2,
      files: source
    });
  }
  const dropPart1DiffForPacking = () => {
    part1DiffText = void 0;
    prePackDiffDropped = true;
    part1OverheadChars = measurePart1Overhead(void 0);
  };
  let initialPack = partitionFiles(maxPackBudget, validFiles);
  if (part1DiffText && (!initialPack.allWithinBudget || part1OverheadChars > Math.floor(maxPackBudget * 0.65))) {
    dropPart1DiffForPacking();
    initialPack = partitionFiles(maxPackBudget, validFiles);
  }
  const requiredParts = initialPack.buckets.length;
  let keptFiles = validFiles;
  let continuationParts = [];
  let continuationCoveredPaths = [];
  let continuationFilesCount = 0;
  let continuationPartsCount = 0;
  let manifestMaxChars = 0;
  let part1ReserveChars = 0;
  if (!initialPack.allWithinBudget || requiredParts > limits.maxParts || omitted.length > 0) {
    const runPartLimitSelection = () => {
      const part1WithMetaChars = part1OverheadChars + (cappedRecentCommitsText ? cappedRecentCommitsText.length + 1 : 0);
      manifestMaxChars = Math.max(0, Math.min(8e3, Math.floor((maxPackBudget - part1WithMetaChars - 1500) * 0.5)));
      const expectsUnrecoverable = input.enableContinuation !== true || omitted.length > 0 || requiredParts > limits.maxParts + limits.maxContinuationParts;
      part1ReserveChars = expectsUnrecoverable ? manifestMaxChars + 1200 : 1200;
      return selectFilesWithinPartLimit(
        validFiles,
        (subset) => {
          const res = partitionFiles(maxPackBudget, subset, part1ReserveChars);
          return res.allWithinBudget ? res.buckets.length : limits.maxParts + 1;
        },
        limits.maxParts,
        input.priorityPaths
      );
    };
    let selection = runPartLimitSelection();
    if (part1DiffText && selection.kept.length < validFiles.length) {
      dropPart1DiffForPacking();
      selection = runPartLimitSelection();
    }
    keptFiles = selection.kept;
    omitted.push(...selection.omitted);
    if (keptFiles.length === 0) {
      throw new Error(
        `RepoMix cannot include any file within ${limits.maxParts} parts and the ${maxPackBudget}-character limit.`
      );
    }
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    fullTreeXml = capFileTree(
      treeEntries.filter((entry) => keptPaths.has(entry)),
      maxTreeChars
    );
  }
  const { chunkBuckets } = packBucketsWithBudgetLadder({
    effectiveMaxChars,
    escalateChars: limits.escalateChars,
    hardLimit: limits.hardLimit,
    maxParts: limits.maxParts,
    canEscalateBudget,
    partition: (budget) => partitionFiles(budget, keptFiles, part1ReserveChars)
  });
  if (omitted.length > 0) {
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    if (input.enableContinuation === true) {
      const partLimitOmittedEntries = rankFilesForOmission(
        validFiles.filter((file) => !keptPaths.has(file.path)),
        input.priorityPaths
      );
      if (partLimitOmittedEntries.length > 0) {
        const contRes = buildContinuationOutcome({
          owner,
          repo,
          branch,
          headOid,
          basePartCount: chunkBuckets.length,
          omittedEntries: partLimitOmittedEntries,
          effectiveMaxChars,
          maxPackBudget,
          canEscalateBudget,
          hardLimit: limits.hardLimit,
          maxContinuationParts: limits.maxContinuationParts,
          escalateChars: limits.escalateChars
        });
        continuationParts = contRes.continuationParts;
        continuationCoveredPaths = contRes.continuationCoveredPaths;
        continuationFilesCount = contRes.continuationFilesCount;
        continuationPartsCount = contRes.continuationPartsCount;
      }
    }
    const coveredPaths = input.enableContinuation === true && continuationCoveredPaths.length > 0 ? new Set(continuationCoveredPaths) : void 0;
    const unrecoverableOmitted = coveredPaths ? omitted.filter((entry) => !coveredPaths.has(entry.path)) : omitted;
    const notice = buildTruncationNotice({
      includedFiles: keptFiles.length,
      totalFiles: files.length,
      omittedFiles: omitted,
      requiredParts,
      availableParts: limits.maxParts,
      firstContinuationPart: chunkBuckets.length + 1,
      platformLabel: limits.label,
      ...input.enableContinuation === true ? { continuationPartsCount, continuationFilesCount } : {}
    });
    const manifest = resolvePart1OmittedManifest({
      unrecoverableOmitted,
      manifestMaxChars,
      part1ReserveChars,
      maxPackBudget,
      measureBasePart1Length: () => fitPart({
        partNum: 1,
        totalParts: chunkBuckets.length,
        instructionsText: part1Instructions,
        truncationNoticeText: notice,
        metadata: cappedRecentCommitsText,
        diffText: part1DiffText,
        treeText: fullTreeXml,
        fileEntries: chunkBuckets[0] ?? []
      }).xml.length
    });
    part1Extras = { notice, manifest };
  }
  return assembleChunkedMixResult({
    chunkBuckets,
    totalFileCount: files.length,
    omitted,
    requiredParts,
    limits,
    maxPackBudget,
    part1Instructions,
    part1Extras,
    cappedRecentCommitsText,
    part1DiffText,
    prePackDiffDropped,
    fullTreeXml,
    fitPart,
    enableContinuation: input.enableContinuation,
    continuationParts,
    continuationPartsCount,
    continuationFilesCount
  });
}

// packages/edge-worker/src/modules/mixRequestHelpers.ts
var FULL_SHA_RE = /^[0-9a-fA-F]{40}$/;
function isFullHexOid(value) {
  return typeof value === "string" && FULL_SHA_RE.test(value);
}
function normalizeMixBranch(branch) {
  return (branch || "").trim().replace(/^refs\/heads\//, "") || "main";
}
function buildIncludeFileScope(includeFiles) {
  const requestedIncludeFiles = normalizeIncludeFileList(includeFiles);
  const includeFileSet = requestedIncludeFiles.length > 0 ? new Set(requestedIncludeFiles.map((p) => p.toLowerCase())) : void 0;
  return { requestedIncludeFiles, includeFileSet };
}
function resolveTarballRef(onlyLastCommits, diffNewestOid, resolvedBranch) {
  return onlyLastCommits && isFullHexOid(diffNewestOid) ? diffNewestOid : resolvedBranch;
}
function isIncludableMixFile(filePath, includeFileSet) {
  const canonical = normalizeRepoPath(filePath);
  return canonical !== ".repomixignore" && canonical !== ".repomixignore.cf" || hasRepoPathIgnoreCase(includeFileSet, canonical);
}
function computeMissingIncludeFiles(requestedIncludeFiles, files, skippedFiles) {
  if (requestedIncludeFiles.length === 0) {
    return [];
  }
  const includedPaths = new Set(files.map((f) => normalizeRepoPath(f.path).toLowerCase()));
  const skippedPaths = new Set((skippedFiles || []).map((s) => normalizeRepoPath(s.path).toLowerCase()));
  return requestedIncludeFiles.filter((p) => {
    const lower = p.toLowerCase();
    return !includedPaths.has(lower) && !skippedPaths.has(lower);
  });
}
function countSurvivingChangedFiles(files, changedSet, includeFileSet, additiveIncludePrefixes) {
  return files.filter((file) => {
    if (!isIncludableMixFile(file.path, includeFileSet)) return false;
    const canonical = normalizeRepoPath(file.path);
    return changedSet.has(canonical) || hasRepoPathIgnoreCase(includeFileSet, canonical) || Boolean(
      additiveIncludePrefixes && additiveIncludePrefixes.length > 0 && additiveIncludePrefixes.some((prefix) => canonical.startsWith(prefix))
    );
  }).length;
}
function countSurvivingRelatedFiles(includableFiles, relatedSet, changedSet) {
  if (!relatedSet || !changedSet) {
    return 0;
  }
  return includableFiles.filter((file) => {
    const canonical = normalizeRepoPath(file.path);
    return relatedSet.has(canonical) && !changedSet.has(canonical);
  }).length;
}
function estimateFilesTotalChars(files) {
  return files.reduce((sum, f) => sum + f.content.length + f.path.length + 32, 0);
}
function buildMixErrorResponse(errorMessage, extras) {
  return {
    status: "ERROR",
    headOid: extras?.headOid ?? "",
    xmlContent: "",
    stats: { fileCount: 0, estimatedTokens: 0 },
    errorMessage,
    ...extras?.missingIncludePaths && extras.missingIncludePaths.length > 0 ? { missingIncludePaths: extras.missingIncludePaths } : {},
    ...extras?.missingIncludeFiles && extras.missingIncludeFiles.length > 0 ? { missingIncludeFiles: extras.missingIncludeFiles } : {},
    ...extras?.skippedFiles && extras.skippedFiles.length > 0 ? { skippedFiles: extras.skippedFiles } : {}
  };
}
function buildZeroFilesErrorResponse(params) {
  const { owner, repo, resolvedBranch, headOid, missingIncludePaths, missingIncludeFiles, skippedFiles } = params;
  const missingIncludesClause = missingIncludePaths && missingIncludePaths.length > 0 ? ` Include path(s) not found in ${owner}/${repo}@${resolvedBranch}: ${missingIncludePaths.join(", ")}.` : "";
  const missingFilesClause = missingIncludeFiles.length > 0 ? ` Additional file(s) not included: ${missingIncludeFiles.join(", ")}.` : "";
  return buildMixErrorResponse(
    `RepoMix produced 0 includable files for ${owner}/${repo}@${resolvedBranch}.${missingIncludesClause}${missingFilesClause} The repository may be empty, or all matching files are filtered out by built-in noise rules, .repomixignore, the 512 KB/file limit, or binary detection. Adjust Include Paths, .repomixignore, or choose another branch.`,
    {
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles
    }
  );
}
function buildMixBaseResponse(params) {
  const {
    mixResult,
    recentCommitsCount,
    volatileFilesCount,
    onlyLastCommits,
    changedSet,
    changedFilesCapped,
    includeRelatedFiles,
    relatedFileCount,
    includeDiffs,
    diffResult,
    missingIncludePaths,
    missingIncludeFiles,
    skippedFiles
  } = params;
  const onlyModeStats = onlyLastCommits && changedSet ? {
    changedFileCount: changedSet.size,
    ...changedFilesCapped ? { changedFilesCapped: true } : {},
    ...includeRelatedFiles ? { relatedFileCount } : {},
    ...includeDiffs ? {
      diffFileCount: mixResult.diffDropped ? 0 : diffResult.fileCount,
      diffChars: mixResult.diffDropped ? 0 : diffResult.xml.length,
      diffTruncated: mixResult.diffDropped ? true : diffResult.truncated
    } : {}
  } : {};
  const nonEmptySkippedFiles = skippedFiles && skippedFiles.length > 0 ? skippedFiles : void 0;
  return {
    xmlContent: mixResult.xmlContent,
    parts: mixResult.parts,
    ...mixResult.continuationParts?.length ? { continuationParts: mixResult.continuationParts } : {},
    isChunked: mixResult.isChunked,
    ...mixResult.truncation ? { truncation: mixResult.truncation } : {},
    stats: {
      ...mixResult.stats,
      ...recentCommitsCount > 0 ? { recentCommitsCount, volatileFilesCount } : {},
      ...onlyModeStats
    },
    ...missingIncludePaths && missingIncludePaths.length > 0 ? { missingIncludePaths } : {},
    ...missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {},
    ...nonEmptySkippedFiles ? { skippedFiles: nonEmptySkippedFiles } : {}
  };
}

// packages/edge-worker/src/modules/recentCommitsUtils.ts
var MAX_COMPARE_FILE_ENTRIES = 300;
function formatRecentCommitsXmlImpl(commits, volatileFiles) {
  if (!commits || commits.length === 0) {
    return "";
  }
  const sections = ["<recent_commits>"];
  for (const c of commits) {
    const authorAttr = escapeXml(c.author);
    const dateAttr = escapeXml(c.date);
    const hashAttr = escapeXml(c.hash);
    const titleText = escapeXml(c.title);
    sections.push(`  <commit hash="${hashAttr}" date="${dateAttr}" author="${authorAttr}">`);
    sections.push(`    <title>${titleText}</title>`);
    if (c.files.length > 0) {
      sections.push("    <files>");
      for (const f of c.files) {
        sections.push(`      <file path="${escapeXml(f.path)}" status="${escapeXml(f.status)}" />`);
      }
      sections.push("    </files>");
    }
    sections.push("  </commit>");
  }
  sections.push("</recent_commits>");
  if (volatileFiles && volatileFiles.length > 0) {
    sections.push("<volatile_files>");
    for (const v of volatileFiles) {
      sections.push(
        `  <file path="${escapeXml(v.path)}" touchCount="${v.touchCount}" latestStatus="${escapeXml(v.latestStatus)}" />`
      );
    }
    sections.push("</volatile_files>");
  }
  return sections.join("\n");
}
function extractPathsFromChangedFiles(entries) {
  const seen = /* @__PURE__ */ new Set();
  const paths = [];
  for (const entry of entries) {
    if (entry.path && !seen.has(entry.path)) {
      seen.add(entry.path);
      paths.push(entry.path);
    }
    if (entry.previousPath && !seen.has(entry.previousPath)) {
      seen.add(entry.previousPath);
      paths.push(entry.previousPath);
    }
  }
  return paths;
}
function mapCommitListItem(item) {
  const rawMsg = typeof item?.commit?.message === "string" ? item.commit.message : "";
  const title = rawMsg.split(/\r?\n/)[0] || "";
  const rawDate = item?.commit?.author?.date ?? item?.commit?.committer?.date;
  const rawAuthor = item?.commit?.author?.name;
  return {
    hash: typeof item?.sha === "string" ? item.sha : "",
    date: typeof rawDate === "string" ? rawDate : "",
    author: typeof rawAuthor === "string" ? rawAuthor : "",
    title,
    files: []
  };
}
function aggregateVolatileFiles(commits) {
  const fileMap = /* @__PURE__ */ new Map();
  for (let cIdx = 0; cIdx < commits.length; cIdx++) {
    const commit = commits[cIdx];
    for (const f of commit.files) {
      if (!f.path) continue;
      const existing = fileMap.get(f.path);
      if (!existing) {
        fileMap.set(f.path, {
          path: f.path,
          touchCount: 1,
          latestStatus: f.status,
          latestCommitIndex: cIdx
        });
      } else {
        existing.touchCount++;
      }
    }
  }
  return Array.from(fileMap.values()).sort((a, b) => {
    if (b.touchCount !== a.touchCount) {
      return b.touchCount - a.touchCount;
    }
    return a.latestCommitIndex - b.latestCommitIndex;
  }).map(({ path, touchCount, latestStatus }) => ({
    path,
    touchCount,
    latestStatus
  }));
}

// packages/edge-worker/src/modules/recentCommits.ts
function formatRecentCommitsXml(commits, volatileFiles) {
  return formatRecentCommitsXmlImpl(commits, volatileFiles);
}
async function fetchCommitChangedFiles(owner, repo, sha, headers) {
  try {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      return null;
    }
    const data = await res.json();
    if (!data || typeof data !== "object") {
      return null;
    }
    const files = data.files;
    return Array.isArray(files) ? files : [];
  } catch {
    return null;
  }
}
async function fetchOnlyLastCommits(owner, repo, branch, token, count = DEFAULT_LAST_COMMITS_COUNT) {
  const clampedCount = clampLastCommitsCount(count);
  const failure = {
    commits: [],
    changedPaths: [],
    changedFiles: [],
    xmlContent: "",
    failed: true,
    changedFilesCapped: false,
    baseOid: "",
    newestOid: "",
    includesRootCommit: false
  };
  const empty = {
    commits: [],
    changedPaths: [],
    changedFiles: [],
    xmlContent: "",
    failed: false,
    changedFilesCapped: false,
    baseOid: "",
    newestOid: "",
    includesRootCommit: false
  };
  const headers = {
    "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json"
  };
  try {
    const listUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=${clampedCount}`;
    const listRes = await fetch(listUrl, { headers });
    if (!listRes.ok) {
      return failure;
    }
    const listData = await listRes.json();
    if (!Array.isArray(listData)) {
      return failure;
    }
    if (listData.length === 0) {
      return empty;
    }
    const listed = listData.slice(0, clampedCount);
    const commits = listed.map(mapCommitListItem);
    const newestItem = listed[0];
    const oldestItem = listed[listed.length - 1];
    const newest = typeof newestItem?.sha === "string" ? newestItem.sha : "";
    const oldest = typeof oldestItem?.sha === "string" ? oldestItem.sha : "";
    if (!newest || !oldest) {
      return failure;
    }
    const firstParent = typeof oldestItem?.parents?.[0]?.sha === "string" ? oldestItem.parents[0].sha : "";
    const rootIsOldest = !firstParent;
    const base = firstParent || oldest;
    const compareBaseIsHead = base === newest;
    const compareFiles = [];
    if (!compareBaseIsHead) {
      const compareUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(newest)}?per_page=${MAX_COMPARE_FILE_ENTRIES}`;
      const compareRes = await fetch(compareUrl, { headers });
      if (!compareRes.ok) {
        return failure;
      }
      const compareData = await compareRes.json();
      if (!compareData || typeof compareData !== "object") {
        return failure;
      }
      const files = compareData.files;
      if (Array.isArray(files)) {
        compareFiles.push(...files);
      }
    }
    let rootFiles = [];
    if (rootIsOldest) {
      const fetchedRootFiles = await fetchCommitChangedFiles(owner, repo, oldest, headers);
      if (fetchedRootFiles === null) {
        return failure;
      }
      rootFiles = fetchedRootFiles;
    }
    const changedFilesCapped = compareFiles.length >= MAX_COMPARE_FILE_ENTRIES || rootFiles.length >= MAX_COMPARE_FILE_ENTRIES;
    const changedFiles = collectChangedFilesFromFiles([...compareFiles, ...rootFiles]);
    const changedPaths = extractPathsFromChangedFiles(changedFiles);
    const xmlContent = formatRecentCommitsXml(commits, []);
    return {
      commits,
      changedPaths,
      changedFiles,
      xmlContent,
      failed: false,
      changedFilesCapped,
      baseOid: base,
      newestOid: newest,
      includesRootCommit: rootIsOldest
    };
  } catch {
    return failure;
  }
}
async function fetchRecentCommitsAndVolatileFiles(owner, repo, branch, token, count = 3, options) {
  const maxAllowed = Math.max(1, options?.maxCount ?? 5);
  const safeCount = Math.min(maxAllowed, Math.max(1, count));
  const failure = {
    commits: [],
    volatileFiles: [],
    xmlContent: "",
    failed: true
  };
  const empty = {
    commits: [],
    volatileFiles: [],
    xmlContent: "",
    failed: false
  };
  try {
    const listUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=${safeCount}`;
    const listRes = await fetch(listUrl, {
      headers: {
        "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
    });
    if (!listRes.ok) {
      return failure;
    }
    const listData = await listRes.json();
    if (!Array.isArray(listData) || listData.length === 0) {
      return empty;
    }
    const detailPromises = listData.slice(0, safeCount).map(async (c) => {
      const sha = c.sha || "";
      const rawMsg = c.commit?.message || "";
      const title = rawMsg.split("\n")[0] || "";
      const author = c.commit?.author?.name || c.author?.login || "unknown";
      const date = c.commit?.author?.date || c.commit?.committer?.date || "";
      try {
        const detailUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
        const detailRes = await fetch(detailUrl, {
          headers: {
            "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github.v3+json"
          }
        });
        if (detailRes.ok) {
          const detailData = await detailRes.json();
          const detailMsg = detailData.commit?.message || rawMsg;
          const detailTitle = detailMsg.split("\n")[0] || title;
          const detailAuthor = detailData.commit?.author?.name || detailData.author?.login || author;
          const detailDate = detailData.commit?.author?.date || detailData.commit?.committer?.date || date;
          const files = Array.isArray(detailData.files) ? detailData.files.map((f) => ({
            path: String(f.filename || ""),
            status: String(f.status || "modified")
          })).filter((f) => f.path.length > 0) : [];
          return {
            hash: sha,
            date: detailDate,
            author: detailAuthor,
            title: detailTitle,
            files
          };
        }
      } catch {
      }
      return {
        hash: sha,
        date,
        author,
        title,
        files: []
      };
    });
    const commits = await Promise.all(detailPromises);
    const volatileFiles = aggregateVolatileFiles(commits);
    const xmlContent = formatRecentCommitsXml(commits, volatileFiles);
    return {
      commits,
      volatileFiles,
      xmlContent,
      failed: false
    };
  } catch {
    return failure;
  }
}

// packages/edge-worker/src/modules/mixerTarErrors.ts
async function describeTarballNotFound(owner, repo, branch, token) {
  try {
    const branchInfo = await getBranchHeadOid(owner, repo, branch, token);
    return ` The branch exists (HEAD ${branchInfo.headOid.slice(0, 7)}), so GitHub's tarball endpoint failed unexpectedly; verify the deployed worker and retry.`;
  } catch (err) {
    const message = err?.message || String(err);
    if (/Could not resolve to a Repository|not accessible|Repository .* not found/i.test(message)) {
      return ` Repository "${owner}/${repo}" was not found or is not accessible with this worker's GITHUB_PAT. Check the Repo field and verify repository access for the Worker's GITHUB_PAT.`;
    }
    if (err instanceof BranchNotFoundError || /Branch .* was not found/i.test(message)) {
      let defaultBranch = err instanceof BranchNotFoundError && err.defaultBranch ? err.defaultBranch : "";
      if (!defaultBranch && !(err instanceof BranchNotFoundError)) {
        try {
          const fallback = await getBranchHeadOid(owner, repo, "", token);
          defaultBranch = fallback.resolvedBranch || "";
        } catch {
        }
      }
      const suggestion = defaultBranch ? ` The repository's default branch is "${defaultBranch}".` : "";
      return ` Branch "${branch}" does not exist in "${owner}/${repo}".${suggestion} Update the Branch field in the HUD and retry.`;
    }
    return ` Could not verify "${owner}/${repo}@${branch}": ${message}`;
  }
}
function describeTarballAuthFailure(status, errorBody, owner, repo) {
  if (status !== 401 && status !== 403) return "";
  const repoLabel = `${owner}/${repo}`;
  if (status === 401 || isAuthFailureBody(errorBody)) {
    return buildAuthFixHint(repoLabel);
  }
  if (isRateLimitBody(errorBody)) {
    return buildRateLimitHint(repoLabel);
  }
  return buildForbiddenFixHint(repoLabel);
}

// packages/edge-worker/src/modules/mixer.ts
async function handleMixRequest(req, githubToken) {
  let owner = "";
  let repo = "";
  try {
    const parsed = parseRepoOwner(req.repo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err) {
    return buildMixErrorResponse(err.message || "Invalid repository format");
  }
  const resolvedBranch = normalizeMixBranch(req.branch);
  const { requestedIncludeFiles, includeFileSet } = buildIncludeFileScope(req.includeFiles);
  const onlyIncludePaths = req.onlyIncludePaths !== false;
  const onlyIncludeFiles = req.onlyIncludeFiles === true;
  const filesOnlyActive = isFilesOnlyScopeActive(req.includePaths, includeFileSet, {
    onlyIncludePaths,
    onlyIncludeFiles
  });
  const onlyLastCommits = req.onlyLastCommits === true && !filesOnlyActive;
  const includeDiffs = req.includeDiffs === true && onlyLastCommits;
  const includeRelatedFiles = req.includeRelatedFiles === true && onlyLastCommits;
  const requestedOnlyCount = clampLastCommitsCount(req.recentCommitsCount);
  let onlyPaths;
  let changedSet;
  let relatedSet;
  let relatedTestMatcher;
  let onlyCommitsText = "";
  let onlyCommitsCount = 0;
  let changedFilesCapped = false;
  let changedFilesForDiff = [];
  let diffBaseOid = "";
  let diffNewestOid = "";
  let diffIncludesRootCommit = false;
  if (onlyLastCommits) {
    const commitsResult = await fetchOnlyLastCommits(owner, repo, resolvedBranch, githubToken, requestedOnlyCount);
    if (commitsResult.failed) {
      return buildMixErrorResponse(
        `Only Last Commits mode could not load the commit history for ${owner}/${repo}@${resolvedBranch}. Verify the branch and the worker's GitHub token permissions, then retry.`
      );
    }
    if (commitsResult.commits.length === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode found no commits on ${owner}/${repo}@${resolvedBranch}. Choose a branch with commit history or disable "Only Last Commits".`
      );
    }
    changedFilesCapped = commitsResult.changedFilesCapped === true;
    const changedPaths = commitsResult.changedPaths;
    if (changedPaths.length === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode found no changed file paths in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}. The selected window may contain only an empty root commit; choose another branch, increase the commit count, or disable "Only Last Commits".`
      );
    }
    changedSet = new Set(changedPaths);
    relatedSet = includeRelatedFiles ? new Set(expandRelatedPaths(changedPaths)) : /* @__PURE__ */ new Set();
    relatedTestMatcher = includeRelatedFiles ? createRelatedTestMatcher(changedPaths) : void 0;
    onlyPaths = relatedSet.size > 0 ? /* @__PURE__ */ new Set([...changedPaths, ...relatedSet]) : changedSet;
    onlyCommitsText = commitsResult.xmlContent;
    onlyCommitsCount = commitsResult.commits.length;
    changedFilesForDiff = commitsResult.changedFiles;
    diffBaseOid = commitsResult.baseOid;
    diffNewestOid = commitsResult.newestOid;
    diffIncludesRootCommit = commitsResult.includesRootCommit;
  }
  const tarRef = resolveTarballRef(onlyLastCommits, diffNewestOid, resolvedBranch);
  const tarUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(tarRef)}`;
  const res = await fetch(tarUrl, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Cloudflare-Worker-gemini-git-bridge"
    }
  });
  if (!res.ok) {
    const errorBody = await res.text().catch(() => "");
    const isAuthStatus = res.status === 401 || res.status === 403;
    const authDiagnosis = describeTarballAuthFailure(res.status, errorBody, owner, repo);
    const diagnosis = authDiagnosis || (res.status === 404 ? await describeTarballNotFound(owner, repo, resolvedBranch, githubToken) : "");
    const safeErrorBody = isAuthStatus ? "" : errorBody;
    return buildMixErrorResponse(
      `GitHub tarball fetch failed with HTTP ${res.status} (${res.statusText}) for ${owner}/${repo}@${resolvedBranch}: ${safeErrorBody}${diagnosis}`
    );
  }
  if (!res.body) {
    return buildMixErrorResponse("GitHub tarball response body is empty");
  }
  let scan;
  try {
    scan = await scanTarGzipStream(res.body, req.includePaths, {
      disableRepomixIgnore: req.disableRepomixIgnore === true,
      disableRepomixIgnoreCf: req.disableRepomixIgnoreCf === true,
      onlyPaths,
      includeFiles: includeFileSet,
      onlyIncludePaths,
      onlyIncludeFiles,
      matchRelatedTest: relatedTestMatcher
    });
  } catch (err) {
    if (err instanceof TarScanError) {
      return buildMixErrorResponse(err.message, { headOid: err.headOid || "" });
    }
    throw err;
  }
  if (scan.matchedRelatedTestPaths?.length && relatedSet) {
    for (const matchedPath of scan.matchedRelatedTestPaths) {
      relatedSet.add(normalizeRepoPath(matchedPath));
    }
  }
  let headOid = scan.headOid;
  const fileTreeEntries = scan.fileTreeEntries;
  const files = scan.files;
  const missingIncludePaths = scan.missingIncludePaths;
  const missingIncludeFiles = computeMissingIncludeFiles(requestedIncludeFiles, files, scan.skippedFiles);
  if (!isFullHexOid(headOid) && onlyLastCommits && isFullHexOid(diffNewestOid)) {
    headOid = diffNewestOid.toLowerCase();
  }
  if (!isFullHexOid(headOid)) {
    try {
      const branchInfo = await getBranchHeadOid(owner, repo, resolvedBranch, githubToken);
      headOid = branchInfo.headOid;
    } catch (err) {
      return buildMixErrorResponse(`Failed to resolve 40-character HEAD commit OID: ${err.message}`);
    }
  }
  if (onlyLastCommits && onlyPaths && changedSet) {
    const additiveIncludePrefixes = !onlyIncludePaths ? partitionIncludeExcludePaths(req.includePaths).positiveIncludes : void 0;
    const survivingChangedCount = countSurvivingChangedFiles(
      files,
      changedSet,
      includeFileSet,
      additiveIncludePrefixes
    );
    if (survivingChangedCount === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode matched ${changedSet.size} changed path(s) in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}, but none are included in the mix. The changed files may have been deleted, exceed the 512 KB skip limit, or be filtered out by includePaths/.repomixignore. Adjust the filters, increase the commit count, or disable "Only Last Commits".`,
        { headOid, missingIncludeFiles, skippedFiles: scan.skippedFiles }
      );
    }
  }
  const includableFiles = files.filter((file) => isIncludableMixFile(file.path, includeFileSet));
  if (includableFiles.length === 0) {
    return buildZeroFilesErrorResponse({
      owner,
      repo,
      resolvedBranch,
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles: scan.skippedFiles
    });
  }
  let recentCommitsText = onlyCommitsText;
  let recentCommitsCount = onlyCommitsCount;
  let volatileFilesCount = 0;
  if (req.includeRecentCommits === true) {
    if (!onlyLastCommits) {
      try {
        const commitsResult = await fetchRecentCommitsAndVolatileFiles(
          owner,
          repo,
          resolvedBranch,
          githubToken,
          req.recentCommitsCount || 3
        );
        recentCommitsText = commitsResult.xmlContent;
        recentCommitsCount = commitsResult.commits.length;
        volatileFilesCount = commitsResult.volatileFiles.length;
      } catch {
      }
    }
  }
  const filesTotalChars = estimateFilesTotalChars(files);
  const diffResult = includeDiffs ? buildScopedDiffXmlForMix({
    changedFiles: changedFilesForDiff,
    request: req,
    fileTreeEntries,
    recentCommitsLength: recentCommitsText.length,
    defaultInstructionsLength: DEFAULT_MIX_INSTRUCTIONS.length,
    maxRecentCommitsChars: MAX_RECENT_COMMITS_CHARS,
    capFileTree,
    baseOid: diffBaseOid,
    headOid: diffNewestOid || headOid,
    commitCount: onlyCommitsCount,
    capped: changedFilesCapped,
    includesRootCommit: diffIncludesRootCommit,
    includeFiles: includeFileSet,
    ignorePatterns: scan.ignorePatterns,
    isDefaultIgnored: isDefaultIgnoredPath,
    filesTotalChars
  }) : { xml: "", fileCount: 0, truncated: false };
  let mixResult;
  try {
    mixResult = buildChunkedMixXml({
      owner,
      repo,
      branch: resolvedBranch,
      headOid,
      fileTreeEntries,
      files,
      priorityPaths: includeFileSet,
      recentCommitsText,
      recentCommitsMaxChars: includeDiffs && diffResult.xml ? MAX_RECENT_COMMITS_CHARS : onlyLastCommits ? ONLY_LAST_COMMITS_METADATA_CHARS : void 0,
      diffText: diffResult.xml || void 0,
      extraInstructions: diffResult.xml ? [DIFF_REVIEW_INSTRUCTION] : void 0,
      clientPlatform: req.clientPlatform,
      maxChunkChars: req.maxChunkChars,
      maxChunkBytes: req.maxChunkBytes,
      maxChunkTokens: req.maxChunkTokens,
      splitOutput: req.splitOutput,
      enableContinuation: req.enableContinuation === true
    });
  } catch (err) {
    return buildMixErrorResponse(err.message || "Failed to build chunked mix XML", {
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles: scan.skippedFiles
    });
  }
  const relatedFileCount = includeRelatedFiles ? countSurvivingRelatedFiles(includableFiles, relatedSet, changedSet) : 0;
  const baseResponse = buildMixBaseResponse({
    mixResult,
    recentCommitsCount,
    volatileFilesCount,
    onlyLastCommits,
    changedSet,
    changedFilesCapped,
    includeRelatedFiles,
    relatedFileCount,
    includeDiffs,
    diffResult,
    missingIncludePaths,
    missingIncludeFiles,
    skippedFiles: scan.skippedFiles
  });
  let persistedCommitOid;
  if (req.persistToGitHub === true) {
    try {
      const commitRes = await commitSingleFileViaGraphQL({
        repo: `${owner}/${repo}`,
        branch: resolvedBranch,
        expectedHeadOid: headOid,
        path: "_context/repo-mix.xml",
        content: mixResult.xmlContent,
        commitMessage: "chore(context): update repo-mix.xml snapshot",
        token: githubToken
      });
      persistedCommitOid = commitRes.oid;
      headOid = commitRes.oid;
    } catch (err) {
      return {
        status: "ERROR",
        headOid,
        ...baseResponse,
        errorMessage: `Failed to persist repo-mix.xml snapshot to GitHub: ${err.message}`
      };
    }
  }
  return {
    status: "OK",
    headOid,
    ...baseResponse,
    ...persistedCommitOid ? { persistedCommitOid } : {}
  };
}

// packages/edge-worker/src/utils/githubRest.ts
var SAFE_REPO_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;
var INVALID_BRANCH_PATTERN = /(?:^\/|\/$|\/\/|\.\.|[\s~^:?*[\]\\]|\u0000)/;
function normalizeBranchName(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^refs\/heads\//, "").trim();
}
function isValidBranchName(branch) {
  if (!branch || branch.length > 255) return false;
  if (INVALID_BRANCH_PATTERN.test(branch)) return false;
  for (let i = 0; i < branch.length; i++) {
    if (branch.charCodeAt(i) < 32 || branch.charCodeAt(i) === 127) return false;
  }
  return true;
}
function encodeBranchPath(branch) {
  return branch.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}
function buildGithubRestHeaders(githubToken, includeJsonBody = false) {
  const headers = {
    "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (githubToken) {
    headers["Authorization"] = `Bearer ${githubToken}`;
  }
  if (includeJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}
function extractGithubApiMessage(bodyText) {
  if (!bodyText) return "";
  try {
    const parsed = JSON.parse(bodyText);
    const main = typeof parsed?.message === "string" ? parsed.message.trim() : "";
    const extra = Array.isArray(parsed?.errors) ? parsed.errors.map((e) => {
      if (typeof e === "string") return e.trim();
      if (e && typeof e === "object" && typeof e.message === "string") {
        return e.message.trim();
      }
      return "";
    }).filter(Boolean).join("; ") : "";
    if (main && extra) return `${main} (${extra})`;
    if (main) return main;
    if (extra) return extra;
  } catch {
  }
  return bodyText.slice(0, 240).trim();
}

// packages/edge-worker/src/modules/mergerDirectSquash.ts
var OID_REGEX = /^[0-9a-f]{40}$/i;
function isPullRequestPermissionError(status, detail) {
  if (status !== 403) return false;
  const lower = (detail || "").toLowerCase();
  if (lower.includes("rate limit") || lower.includes("abuse detection")) return false;
  if (lower.includes("protected branch") || lower.includes("repository rule")) return false;
  return lower.includes("resource not accessible by personal access token") || lower.includes("resource not accessible by integration") || lower.includes("insufficient_scopes") || lower.includes("must have") || lower.includes("forbidden") || lower.length === 0;
}
async function fetchBranchRefOid(repoApiBase, branch, headers) {
  const res = await fetch(`${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`, {
    method: "GET",
    headers
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(body) || res.statusText
    };
  }
  const data = await res.json().catch(() => null);
  const oid = typeof data?.object?.sha === "string" ? data.object.sha.trim().toLowerCase() : "";
  if (!OID_REGEX.test(oid)) {
    return {
      ok: false,
      status: 502,
      detail: "GitHub ref response did not contain a valid 40-char commit SHA."
    };
  }
  return { ok: true, oid };
}
async function fetchCommitTreeSha(repoApiBase, commitOid, headers) {
  const res = await fetch(`${repoApiBase}/git/commits/${encodeURIComponent(commitOid)}`, {
    method: "GET",
    headers
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(body) || res.statusText
    };
  }
  const data = await res.json().catch(() => null);
  const treeSha = typeof data?.tree?.sha === "string" ? data.tree.sha.trim().toLowerCase() : "";
  if (!OID_REGEX.test(treeSha)) {
    return {
      ok: false,
      status: 502,
      detail: "GitHub commit response did not contain a valid tree SHA."
    };
  }
  return { ok: true, treeSha };
}
async function executeDirectSquashFallback(params) {
  const {
    repoApiBase,
    repoSlug,
    baseBranch,
    targetBranch,
    effectiveTitle,
    changedFileCount,
    deleteBranch,
    readHeaders,
    writeHeaders,
    compareMeta,
    prErrorMessage,
    deleteBranchRef: deleteBranchRef2
  } = params;
  const isStrictlyAhead = compareMeta.status === "ahead" && typeof compareMeta.behindBy === "number" && compareMeta.behindBy === 0;
  if (!isStrictlyAhead) {
    const behindCount = typeof compareMeta.behindBy === "number" && compareMeta.behindBy > 0 ? ` (${baseBranch} is ahead by ${compareMeta.behindBy} commit(s))` : "";
    return {
      status: "GIT_CONFLICT",
      changedFileCount,
      errorMessage: `PR creation was denied by token permissions and Contents-only direct squash cannot fast-forward safely because "${targetBranch}" is not strictly ahead of "${baseBranch}"${behindCount}. Grant "Pull requests: Read and write" on GITHUB_PAT or merge on GitHub.`
    };
  }
  const liveBase = await fetchBranchRefOid(repoApiBase, baseBranch, readHeaders);
  if (!liveBase.ok) {
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: `${prErrorMessage} (Direct squash fallback failed reading "${baseBranch}" ref: ${liveBase.detail})`
    };
  }
  const baseHeadOid = liveBase.oid;
  if (compareMeta.baseHeadOid && compareMeta.baseHeadOid.toLowerCase() !== baseHeadOid) {
    return {
      status: "GIT_CONFLICT",
      changedFileCount,
      errorMessage: `Branch "${baseBranch}" moved concurrently during direct squash fallback (expected ${compareMeta.baseHeadOid.slice(0, 7)}, live HEAD is ${baseHeadOid.slice(0, 7)}). Retry Merge.`
    };
  }
  let targetTreeSha = compareMeta.targetTreeSha && OID_REGEX.test(compareMeta.targetTreeSha) ? compareMeta.targetTreeSha.toLowerCase() : "";
  if (!targetTreeSha) {
    let targetHeadOid = compareMeta.targetHeadOid && OID_REGEX.test(compareMeta.targetHeadOid) ? compareMeta.targetHeadOid.toLowerCase() : "";
    if (!targetHeadOid) {
      const liveTarget = await fetchBranchRefOid(repoApiBase, targetBranch, readHeaders);
      if (!liveTarget.ok) {
        return {
          status: "ERROR",
          changedFileCount,
          errorMessage: `${prErrorMessage} (Direct squash fallback failed reading "${targetBranch}" ref: ${liveTarget.detail})`
        };
      }
      targetHeadOid = liveTarget.oid;
    }
    const commitInfo = await fetchCommitTreeSha(repoApiBase, targetHeadOid, readHeaders);
    if (!commitInfo.ok) {
      return {
        status: "ERROR",
        changedFileCount,
        errorMessage: `${prErrorMessage} (Direct squash fallback failed reading commit tree: ${commitInfo.detail})`
      };
    }
    targetTreeSha = commitInfo.treeSha;
  }
  const commitMessage = `${effectiveTitle}

Squashed "${targetBranch}" into "${baseBranch}" via Cloudflare Edge Bridge (Contents-only direct squash).`;
  const createCommitRes = await fetch(`${repoApiBase}/git/commits`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({
      message: commitMessage,
      tree: targetTreeSha,
      parents: [baseHeadOid]
    })
  });
  if (!createCommitRes.ok) {
    const errBody = await createCommitRes.text().catch(() => "");
    const detail = extractGithubApiMessage(errBody) || createCommitRes.statusText;
    const classified = classifyGitHubError(
      new Error(`GitHub REST create commit HTTP error ${createCommitRes.status}: ${detail}`),
      { repo: repoSlug, branch: baseBranch }
    );
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: `${prErrorMessage} (Direct squash fallback failed: ${classified.message})`
    };
  }
  const createdCommit = await createCommitRes.json().catch(() => null);
  const newCommitOid = typeof createdCommit?.sha === "string" ? createdCommit.sha.trim().toLowerCase() : "";
  if (!OID_REGEX.test(newCommitOid)) {
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: "Direct squash commit did not return a valid 40-char commit SHA."
    };
  }
  const refUpdateRes = await fetch(`${repoApiBase}/git/refs/heads/${encodeBranchPath(baseBranch)}`, {
    method: "PATCH",
    headers: writeHeaders,
    body: JSON.stringify({
      sha: newCommitOid,
      force: false
    })
  });
  if (!refUpdateRes.ok) {
    const errBody = await refUpdateRes.text().catch(() => "");
    const detail = extractGithubApiMessage(errBody) || refUpdateRes.statusText;
    if (refUpdateRes.status === 422 && /not a fast forward/i.test(detail)) {
      return {
        status: "GIT_CONFLICT",
        changedFileCount,
        errorMessage: `Branch "${baseBranch}" moved concurrently while fast-forwarding the direct squash commit. Retry Merge.`
      };
    }
    if (refUpdateRes.status === 403 && !isRateLimitBody(detail) && !isAuthFailureBody(detail) && !isWorkflowAuthFailure(detail) || refUpdateRes.status === 422 && /protect|rule|pull request|required status/i.test(detail)) {
      return {
        status: "ERROR",
        changedFileCount,
        errorMessage: `Direct squash onto "${baseBranch}" was blocked by branch protection (${detail}), and PR creation failed because the Worker's GITHUB_PAT lacks "Pull requests: Read and write" permission for "${repoSlug}".`
      };
    }
    const classified = classifyGitHubError(
      new Error(`GitHub REST fast-forward ref HTTP error ${refUpdateRes.status}: ${detail}`),
      { repo: repoSlug, branch: baseBranch }
    );
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: classified.message
    };
  }
  const branchDeleted = deleteBranch ? await deleteBranchRef2(repoApiBase, targetBranch, readHeaders) : false;
  return {
    status: "MERGED",
    mergeMethod: "direct_squash",
    mergeCommitOid: newCommitOid,
    changedFileCount,
    branchDeleted
  };
}

// packages/edge-worker/src/modules/mergerTitle.ts
var VALID_MERGE_BUMPS = ["auto", "patch", "minor", "major", "none"];
var BUMP_TAG_MAP = {
  patch: "[patch]",
  minor: "[minor]",
  major: "[major]",
  none: "[no-bump]"
};
var ANY_BUMP_TAG_PATTERN = /\s*\[(?:no-bump|bump:none|major|bump:major|minor|bump:minor|patch|bump:patch)\]/gi;
function validateMergeBump(raw) {
  if (raw === void 0 || raw === null || raw === "") {
    return { ok: true, bump: "auto" };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      errorMessage: `Invalid "bump" value: expected one of ${VALID_MERGE_BUMPS.join(", ")}.`
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { ok: true, bump: "auto" };
  }
  if (VALID_MERGE_BUMPS.includes(normalized)) {
    return { ok: true, bump: normalized };
  }
  return {
    ok: false,
    errorMessage: `Invalid "bump" value "${raw}": expected one of ${VALID_MERGE_BUMPS.join(", ")}.`
  };
}
function resolveMergeCommitTitle(baseBranch, targetBranch, customTitle, bump = "auto") {
  const trimmedCustom = typeof customTitle === "string" ? customTitle.trim() : "";
  const fallbackTitle = `Merge ${targetBranch} into ${baseBranch}`;
  const baseTitle = trimmedCustom || fallbackTitle;
  if (bump === "auto") {
    return {
      effectiveTitle: baseTitle,
      ...trimmedCustom ? { commitTitle: trimmedCustom } : {},
      bumpTag: ""
    };
  }
  const tag = BUMP_TAG_MAP[bump];
  const strippedTitle = baseTitle.replace(ANY_BUMP_TAG_PATTERN, "").replace(/\s{2,}/g, " ").trim();
  const effectiveTitle = `${strippedTitle || fallbackTitle} ${tag}`;
  return {
    effectiveTitle,
    commitTitle: effectiveTitle,
    bumpTag: tag
  };
}

// packages/edge-worker/src/modules/mergerPrReady.ts
var DEFAULT_MERGE_RETRY_DELAYS_MS = [1200, 1500, 2e3, 2500];
var DEFAULT_MERGE_RETRY_AFTER_MS = 4e3;
var BLOCKED_MERGE_RETRY_AFTER_MS = 5e3;
var TRANSIENT_BRANCH_MODIFIED_RX = /head branch was modified|base branch was modified|mergeability|not mergeable yet|try the merge again/i;
var REQUIRED_CHECK_OR_PROTECTION_RX = /required status check|status check|branch protection|review is required|reviews? required/i;
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function isTransientMergeRetryDetail(detail) {
  return TRANSIENT_BRANCH_MODIFIED_RX.test(detail || "");
}
async function attemptPrSquashMerge(repoApiBase, prNumber, writeHeaders, mergePayload) {
  return fetch(`${repoApiBase}/pulls/${prNumber}/merge`, {
    method: "PUT",
    headers: writeHeaders,
    body: JSON.stringify(mergePayload)
  });
}
async function fetchPrReadiness(repoApiBase, prNumber, readHeaders) {
  try {
    const res = await fetch(`${repoApiBase}/pulls/${prNumber}`, {
      method: "GET",
      headers: readHeaders
    });
    if (!res.ok) return { ok: false };
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== "object") return { ok: false };
    const mergeable = typeof data.mergeable === "boolean" ? data.mergeable : null;
    const mergeableState = typeof data.mergeable_state === "string" ? data.mergeable_state.trim().toLowerCase() : "";
    const isDraft = data.draft === true || mergeableState === "draft";
    return { ok: true, mergeable, mergeableState, isDraft };
  } catch {
    return { ok: false };
  }
}
function buildErrorResponse(res, errBody, params) {
  const detail = extractGithubApiMessage(errBody) || res.statusText;
  const classified = classifyGitHubError(new Error(`GitHub REST merge PR HTTP error ${res.status}: ${detail}`), {
    repo: params.repoSlug,
    branch: params.baseBranch,
    operation: "pull_request"
  });
  return {
    status: "ERROR",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    errorMessage: classified.message
  };
}
function buildConflictResponse(params, detail, waitAttempts, mergeableState) {
  return {
    status: "GIT_CONFLICT",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    retryable: false,
    ...mergeableState ? { mergeableState } : {},
    ...waitAttempts > 0 ? { waitAttempts } : {},
    errorMessage: `Merge conflict on PR #${params.prNumber}: ${detail}`
  };
}
function buildPendingStateResponse(params, mergeableState, detail, waitAttempts) {
  let errorMessage;
  let retryable = true;
  let retryAfterMs = DEFAULT_MERGE_RETRY_AFTER_MS;
  if (mergeableState === "draft") {
    errorMessage = `PR #${params.prNumber} is still a draft on GitHub \u2014 mark it ready for review before merging.`;
    retryable = false;
    retryAfterMs = void 0;
  } else if (mergeableState === "blocked") {
    errorMessage = `PR #${params.prNumber} is waiting on required GitHub checks or branch protection (${detail}). Wait for checks to finish and click Merge again.`;
    retryAfterMs = BLOCKED_MERGE_RETRY_AFTER_MS;
  } else if (mergeableState === "behind") {
    errorMessage = `PR #${params.prNumber} is behind "${params.baseBranch}" and requires an update before merging (${detail}).`;
    retryAfterMs = void 0;
  } else {
    errorMessage = `GitHub is still processing PR #${params.prNumber} (computing mergeability). Wait a few seconds and click Merge again.`;
  }
  return {
    status: "MERGE_PENDING",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    mergeableState,
    retryable,
    ...retryAfterMs !== void 0 ? { retryAfterMs } : {},
    ...waitAttempts > 0 ? { waitAttempts } : {},
    errorMessage
  };
}
async function executePrSquashMergeWithRetry(params) {
  const retryDelaysMs = params.options?.retryDelaysMs ?? DEFAULT_MERGE_RETRY_DELAYS_MS;
  const sleep = params.options?.sleep ?? defaultSleep;
  const mergePayload = { merge_method: "squash" };
  if (params.commitTitle) {
    mergePayload.commit_title = params.commitTitle;
  }
  const parseSuccessOid = async (res) => {
    const mergeData = await res.json().catch(() => null);
    return typeof mergeData?.sha === "string" && mergeData.sha.trim() ? mergeData.sha.trim() : void 0;
  };
  const initialRes = await attemptPrSquashMerge(params.repoApiBase, params.prNumber, params.writeHeaders, mergePayload);
  if (initialRes.ok) {
    return {
      ok: true,
      mergeCommitOid: await parseSuccessOid(initialRes),
      waitAttempts: 0
    };
  }
  if (initialRes.status !== 405 && initialRes.status !== 409) {
    const errBody = await initialRes.text().catch(() => "");
    return {
      ok: false,
      response: buildErrorResponse(initialRes, errBody, params)
    };
  }
  const initialErrBody = await initialRes.text().catch(() => "");
  let lastDetail = extractGithubApiMessage(initialErrBody) || "Pull Request is not mergeable or has conflicts.";
  let waitAttempts = 0;
  for (let pollIndex = 0; pollIndex <= retryDelaysMs.length; pollIndex++) {
    const readiness = await fetchPrReadiness(params.repoApiBase, params.prNumber, params.readHeaders);
    if (!readiness.ok) {
      if (isTransientMergeRetryDetail(lastDetail) && pollIndex < retryDelaysMs.length) {
        await sleep(retryDelaysMs[pollIndex]);
        waitAttempts += 1;
        const retryRes = await attemptPrSquashMerge(
          params.repoApiBase,
          params.prNumber,
          params.writeHeaders,
          mergePayload
        );
        if (retryRes.ok) {
          return {
            ok: true,
            mergeCommitOid: await parseSuccessOid(retryRes),
            waitAttempts
          };
        }
        if (retryRes.status !== 405 && retryRes.status !== 409) {
          const errBody = await retryRes.text().catch(() => "");
          return {
            ok: false,
            response: buildErrorResponse(retryRes, errBody, params)
          };
        }
        const retryErrBody = await retryRes.text().catch(() => "");
        lastDetail = extractGithubApiMessage(retryErrBody) || lastDetail;
        continue;
      }
      if (isTransientMergeRetryDetail(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(params, "unknown", lastDetail, waitAttempts)
        };
      }
      return {
        ok: false,
        response: buildConflictResponse(params, lastDetail, waitAttempts)
      };
    }
    if (readiness.mergeable === false || readiness.mergeableState === "dirty") {
      return {
        ok: false,
        response: buildConflictResponse(params, lastDetail, waitAttempts, readiness.mergeableState || "dirty")
      };
    }
    if (readiness.isDraft || readiness.mergeableState === "blocked" || readiness.mergeableState === "behind") {
      const stateKey = readiness.isDraft ? "draft" : readiness.mergeableState;
      return {
        ok: false,
        response: buildPendingStateResponse(params, stateKey, lastDetail, waitAttempts)
      };
    }
    if (readiness.mergeable === true) {
      const retryRes = await attemptPrSquashMerge(
        params.repoApiBase,
        params.prNumber,
        params.writeHeaders,
        mergePayload
      );
      if (retryRes.ok) {
        return {
          ok: true,
          mergeCommitOid: await parseSuccessOid(retryRes),
          waitAttempts
        };
      }
      if (retryRes.status !== 405 && retryRes.status !== 409) {
        const errBody = await retryRes.text().catch(() => "");
        return {
          ok: false,
          response: buildErrorResponse(retryRes, errBody, params)
        };
      }
      const retryErrBody = await retryRes.text().catch(() => "");
      lastDetail = extractGithubApiMessage(retryErrBody) || lastDetail;
      if (isTransientMergeRetryDetail(lastDetail) && pollIndex < retryDelaysMs.length) {
        await sleep(retryDelaysMs[pollIndex]);
        waitAttempts += 1;
        continue;
      }
      if (isTransientMergeRetryDetail(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(params, readiness.mergeableState || "unknown", lastDetail, waitAttempts)
        };
      }
      if (REQUIRED_CHECK_OR_PROTECTION_RX.test(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(params, "blocked", lastDetail, waitAttempts)
        };
      }
      return {
        ok: false,
        response: buildConflictResponse(params, lastDetail, waitAttempts, readiness.mergeableState || void 0)
      };
    }
    if (pollIndex < retryDelaysMs.length) {
      await sleep(retryDelaysMs[pollIndex]);
      waitAttempts += 1;
      continue;
    }
    return {
      ok: false,
      response: buildPendingStateResponse(params, readiness.mergeableState || "unknown", lastDetail, waitAttempts)
    };
  }
  return {
    ok: false,
    response: buildPendingStateResponse(params, "unknown", lastDetail, waitAttempts)
  };
}

// packages/edge-worker/src/modules/merger.ts
var FORBIDDEN_MERGE_PATTERNS = [
  /(^|\/)server\.mjs$/,
  /^package\.json$/,
  /(^|\/)dist\//,
  /^gemini-bridge\.user\.js$/,
  /^public\/assets\/aistudio\//,
  /^scripts\/dev-server/,
  /^scripts\/hud-preview-entry\.mjs$/
];
var normalizeMergeBranch = normalizeBranchName;
function normalizeAuditPath(rawPath) {
  return rawPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}
function findForbiddenMergeFiles(files) {
  const seen = /* @__PURE__ */ new Set();
  const forbidden = [];
  for (const entry of files) {
    if (!entry) continue;
    const candidates = [entry.filename, entry.previous_filename];
    for (const candidate of candidates) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const normalized = normalizeAuditPath(candidate.trim());
      if (!normalized || seen.has(normalized)) continue;
      if (FORBIDDEN_MERGE_PATTERNS.some((rx) => rx.test(normalized))) {
        seen.add(normalized);
        forbidden.push(normalized);
      }
    }
  }
  return forbidden;
}
async function deleteBranchRef(repoApiBase, targetBranch, readHeaders) {
  try {
    const delUrl = `${repoApiBase}/git/refs/heads/${encodeBranchPath(targetBranch)}`;
    const delRes = await fetch(delUrl, {
      method: "DELETE",
      headers: readHeaders
    });
    if (delRes.ok || delRes.status === 404 || delRes.status === 422) {
      return true;
    }
  } catch {
  }
  return false;
}
var PullRequestApiError = class extends Error {
  status;
  detail;
  constructor(status, detail, operationLabel) {
    super(`GitHub REST ${operationLabel} HTTP error ${status}: ${detail}`);
    this.name = "PullRequestApiError";
    this.status = status;
    this.detail = detail;
  }
};
async function findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, headers) {
  const listUrl = `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${targetBranch}`)}&base=${encodeURIComponent(baseBranch)}&per_page=10`;
  const res = await fetch(listUrl, { method: "GET", headers });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new PullRequestApiError(res.status, extractGithubApiMessage(text) || res.statusText, "list pulls");
  }
  const data = await res.json().catch(() => null);
  if (!Array.isArray(data)) return null;
  for (const item of data) {
    if (typeof item?.number === "number" && Number.isInteger(item.number) && item.number > 0) {
      const url = typeof item.html_url === "string" ? item.html_url : "";
      return { number: item.number, url };
    }
  }
  return null;
}
async function handleMergeRequest(req, githubToken, options) {
  if (!req || typeof req !== "object") {
    return { status: "ERROR", errorMessage: "Missing merge request body." };
  }
  const rawRepo = typeof req.repo === "string" ? req.repo.trim() : "";
  if (!rawRepo) {
    return { status: "ERROR", errorMessage: 'Missing required field: "repo".' };
  }
  let owner = "";
  let repo = "";
  try {
    const parsed = parseRepoOwner(rawRepo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err) {
    return {
      status: "ERROR",
      errorMessage: err?.message || "Invalid repository format."
    };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: "ERROR",
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`
    };
  }
  const baseBranch = normalizeMergeBranch(req.baseBranch);
  const targetBranch = normalizeMergeBranch(req.targetBranch);
  if (!baseBranch) {
    return {
      status: "ERROR",
      errorMessage: 'Missing required field: "baseBranch".'
    };
  }
  if (!targetBranch) {
    return {
      status: "ERROR",
      errorMessage: 'Missing required field: "targetBranch".'
    };
  }
  if (!isValidBranchName(baseBranch) || !isValidBranchName(targetBranch)) {
    return {
      status: "ERROR",
      errorMessage: "Invalid branch name provided for baseBranch or targetBranch."
    };
  }
  if (baseBranch === targetBranch) {
    return {
      status: "ERROR",
      errorMessage: `baseBranch and targetBranch must be different (both are "${baseBranch}").`
    };
  }
  const bumpCheck = validateMergeBump(req.bump);
  if (!bumpCheck.ok) {
    return { status: "ERROR", errorMessage: bumpCheck.errorMessage };
  }
  const repoSlug = `${owner}/${repo}`;
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const readHeaders = buildGithubRestHeaders(githubToken, false);
  const writeHeaders = buildGithubRestHeaders(githubToken, true);
  try {
    const compareUrl = `${repoApiBase}/compare/${encodeBranchPath(baseBranch)}...${encodeBranchPath(targetBranch)}?per_page=300`;
    const compareRes = await fetch(compareUrl, {
      method: "GET",
      headers: readHeaders
    });
    if (!compareRes.ok) {
      const errBody = await compareRes.text().catch(() => "");
      if (compareRes.status === 404) {
        return {
          status: "ERROR",
          errorMessage: `Could not compare "${baseBranch}...${targetBranch}" in ${repoSlug} (branch or repository not found).`
        };
      }
      const detail = extractGithubApiMessage(errBody) || compareRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST compare HTTP error ${compareRes.status}: ${detail}`),
        { repo: repoSlug, branch: targetBranch }
      );
      return { status: "ERROR", errorMessage: classified.message };
    }
    const compareData = await compareRes.json().catch(() => null);
    const files = Array.isArray(compareData?.files) ? compareData.files : [];
    const changedFileCount = files.length;
    const compareCommits = Array.isArray(compareData?.commits) ? compareData.commits : [];
    const aheadBy = typeof compareData?.ahead_by === "number" ? compareData.ahead_by : void 0;
    const hasExactTipCommit = compareCommits.length > 0 && aheadBy !== void 0 && compareCommits.length === aheadBy;
    const tipCommit = hasExactTipCommit ? compareCommits[compareCommits.length - 1] : void 0;
    const compareMeta = {
      status: typeof compareData?.status === "string" ? compareData.status : void 0,
      behindBy: typeof compareData?.behind_by === "number" ? compareData.behind_by : void 0,
      aheadBy,
      baseHeadOid: typeof compareData?.base_commit?.sha === "string" ? compareData.base_commit.sha.trim() : void 0,
      targetHeadOid: typeof tipCommit?.sha === "string" ? tipCommit.sha.trim() : void 0,
      targetTreeSha: typeof tipCommit?.commit?.tree?.sha === "string" ? tipCommit.commit.tree.sha.trim() : void 0
    };
    if (changedFileCount === 0) {
      return {
        status: "NO_CHANGES_NEEDED",
        changedFileCount: 0
      };
    }
    const forbiddenFiles = findForbiddenMergeFiles(files);
    if (forbiddenFiles.length > 0) {
      return {
        status: "PREFLIGHT_FAILED",
        forbiddenFiles,
        changedFileCount,
        errorMessage: `Blocked forbidden file(s) from merging into "${baseBranch}": ${forbiddenFiles.join(", ")}`
      };
    }
    if (req.dryRun === true) {
      return {
        status: "VALIDATED",
        changedFileCount
      };
    }
    const { effectiveTitle, commitTitle } = resolveMergeCommitTitle(
      baseBranch,
      targetBranch,
      req.title,
      bumpCheck.bump
    );
    const shouldDeleteBranch = req.deleteBranch !== false;
    let pr = null;
    try {
      pr = await findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, readHeaders);
    } catch (listErr) {
      if (listErr instanceof PullRequestApiError && isPullRequestPermissionError(listErr.status, listErr.detail)) {
        const classified = classifyGitHubError(listErr, {
          repo: repoSlug,
          branch: baseBranch,
          operation: "pull_request"
        });
        return executeDirectSquashFallback({
          repoApiBase,
          repoSlug,
          baseBranch,
          targetBranch,
          effectiveTitle,
          changedFileCount,
          deleteBranch: shouldDeleteBranch,
          readHeaders,
          writeHeaders,
          compareMeta,
          prErrorMessage: classified.message,
          deleteBranchRef
        });
      }
      throw listErr;
    }
    if (!pr) {
      const createRes = await fetch(`${repoApiBase}/pulls`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          title: effectiveTitle,
          head: targetBranch,
          base: baseBranch,
          body: "Automated Squash & Merge via Cloudflare Edge Bridge."
        })
      });
      if (createRes.ok) {
        const created = await createRes.json().catch(() => null);
        if (typeof created?.number === "number" && created.number > 0) {
          pr = {
            number: created.number,
            url: typeof created.html_url === "string" ? created.html_url : `https://github.com/${owner}/${repo}/pull/${created.number}`
          };
        }
      } else if (createRes.status === 422) {
        pr = await findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, readHeaders);
        if (!pr) {
          const errBody = await createRes.text().catch(() => "");
          return {
            status: "ERROR",
            changedFileCount,
            errorMessage: `Failed to create Pull Request for "${targetBranch}" -> "${baseBranch}": ${extractGithubApiMessage(errBody) || createRes.statusText}`
          };
        }
      } else {
        const errBody = await createRes.text().catch(() => "");
        const detail = extractGithubApiMessage(errBody) || createRes.statusText;
        const classified = classifyGitHubError(
          new Error(`GitHub REST create PR HTTP error ${createRes.status}: ${detail}`),
          { repo: repoSlug, branch: baseBranch, operation: "pull_request" }
        );
        if (isPullRequestPermissionError(createRes.status, detail)) {
          return executeDirectSquashFallback({
            repoApiBase,
            repoSlug,
            baseBranch,
            targetBranch,
            effectiveTitle,
            changedFileCount,
            deleteBranch: shouldDeleteBranch,
            readHeaders,
            writeHeaders,
            compareMeta,
            prErrorMessage: classified.message,
            deleteBranchRef
          });
        }
        return {
          status: "ERROR",
          changedFileCount,
          errorMessage: classified.message
        };
      }
    }
    if (!pr) {
      return {
        status: "ERROR",
        changedFileCount,
        errorMessage: `Unable to resolve Pull Request number for "${targetBranch}" -> "${baseBranch}".`
      };
    }
    const pullRequestUrl = pr.url || `https://github.com/${owner}/${repo}/pull/${pr.number}`;
    const mergeExec = await executePrSquashMergeWithRetry({
      repoApiBase,
      repoSlug,
      baseBranch,
      prNumber: pr.number,
      pullRequestUrl,
      changedFileCount,
      commitTitle,
      readHeaders,
      writeHeaders,
      options
    });
    if (!mergeExec.ok) {
      return mergeExec.response;
    }
    const mergeCommitOid = mergeExec.mergeCommitOid;
    const branchDeleted = shouldDeleteBranch ? await deleteBranchRef(repoApiBase, targetBranch, readHeaders) : false;
    return {
      status: "MERGED",
      mergeMethod: "pr_squash",
      mergeCommitOid,
      pullRequestNumber: pr.number,
      pullRequestUrl,
      changedFileCount,
      branchDeleted,
      ...mergeExec.waitAttempts > 0 ? { waitAttempts: mergeExec.waitAttempts } : {}
    };
  } catch (err) {
    const classified = classifyGitHubError(err, {
      repo: repoSlug,
      branch: targetBranch
    });
    return {
      status: "ERROR",
      errorMessage: classified.message || "Unexpected error during branch merge."
    };
  }
}

// packages/edge-worker/src/modules/history.ts
var OID_REGEX2 = /^[0-9a-f]{40}$/i;
var normalizeHistoryBranch = normalizeBranchName;
function isAuthOrRateLimitDetail(status, detail) {
  if (status === 401) return true;
  return isRateLimitBody(detail) || isAuthFailureBody(detail) || isWorkflowAuthFailure(detail);
}
function shouldFallbackToForwardCommit(status, detail) {
  if (status === 422) return true;
  if (status === 403 && !isAuthOrRateLimitDetail(status, detail)) return true;
  return false;
}
function buildFallbackCommitMessage(direction, expectedHeadOid, targetOid, rawMessage) {
  const singleLine = (rawMessage || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  const clipped = singleLine.length > 72 ? `${singleLine.slice(0, 69)}...` : singleLine;
  const headline = direction === "undo" ? clipped ? `Revert "${clipped}"` : `Revert ${expectedHeadOid.slice(0, 7)} to ${targetOid.slice(0, 7)}` : clipped ? `Redo "${clipped}"` : `Redo ${targetOid.slice(0, 7)}`;
  const body = `Restored tree from ${targetOid} via gemini-git-bridge (${direction} fallback).`;
  return `${headline}

${body}`;
}
async function fetchLiveBranchRefOid(repoApiBase, branch, headers) {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  const res = await fetch(refUrl, { method: "GET", headers });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(bodyText) || res.statusText
    };
  }
  const data = await res.json().catch(() => null);
  const oid = typeof data?.object?.sha === "string" ? data.object.sha.trim() : "";
  if (!OID_REGEX2.test(oid)) {
    return {
      ok: false,
      status: 502,
      detail: "GitHub ref response did not contain a valid 40-char commit SHA."
    };
  }
  return { ok: true, oid };
}
async function handleHistoryRequest(req, githubToken) {
  if (!req || typeof req !== "object") {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: "Missing history request body."
    };
  }
  const rawRepo = typeof req.repo === "string" ? req.repo.trim() : "";
  if (!rawRepo) {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: 'Missing required field: "repo".'
    };
  }
  let owner = "";
  let repo = "";
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err) {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: err?.message || "Invalid repository format."
    };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`
    };
  }
  const branch = normalizeHistoryBranch(req.branch);
  if (!branch || !isValidBranchName(branch)) {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: 'Missing or invalid required field: "branch".'
    };
  }
  const direction = req.direction;
  if (direction !== "undo" && direction !== "redo") {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: 'Invalid "direction": expected "undo" or "redo".'
    };
  }
  const expectedHeadOid = typeof req.expectedHeadOid === "string" ? req.expectedHeadOid.trim().toLowerCase() : "";
  const targetOid = typeof req.targetOid === "string" ? req.targetOid.trim().toLowerCase() : "";
  if (!OID_REGEX2.test(expectedHeadOid) || !OID_REGEX2.test(targetOid)) {
    return {
      status: "ERROR",
      errorCode: "VALIDATION_FAILED",
      errorMessage: 'Both "expectedHeadOid" and "targetOid" must be 40-character hexadecimal Git commit SHAs.'
    };
  }
  if (expectedHeadOid === targetOid) {
    return {
      status: "NO_CHANGES_NEEDED",
      branch,
      previousHeadOid: expectedHeadOid,
      newHeadOid: targetOid
    };
  }
  const repoSlug = `${owner}/${repo}`;
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const readHeaders = buildGithubRestHeaders(githubToken, false);
  const writeHeaders = buildGithubRestHeaders(githubToken, true);
  const refUpdateUrl = `${repoApiBase}/git/refs/heads/${encodeBranchPath(branch)}`;
  try {
    const liveRef = await fetchLiveBranchRefOid(repoApiBase, branch, readHeaders);
    if (!liveRef.ok) {
      if (liveRef.status === 404) {
        return {
          status: "ERROR",
          branch,
          errorCode: "BRANCH_NOT_FOUND",
          retryable: false,
          errorMessage: `Branch "${branch}" was not found in ${repoSlug}.`
        };
      }
      const classified2 = classifyGitHubError(
        new Error(`GitHub REST ref lookup HTTP error ${liveRef.status}: ${liveRef.detail}`),
        { repo: repoSlug, branch }
      );
      return {
        status: "ERROR",
        branch,
        errorCode: classified2.code,
        retryable: classified2.retryable,
        errorMessage: classified2.message
      };
    }
    const liveHeadOid = liveRef.oid.toLowerCase();
    if (liveHeadOid !== expectedHeadOid) {
      return {
        status: "GIT_CONFLICT",
        branch,
        errorCode: "GIT_CONFLICT",
        retryable: false,
        previousHeadOid: expectedHeadOid,
        newHeadOid: liveHeadOid,
        errorMessage: `Branch "${branch}" moved externally (expected ${expectedHeadOid.slice(0, 7)}, live HEAD is ${liveHeadOid.slice(0, 7)}). Refusing to overwrite external commits.`
      };
    }
    const primaryRes = await fetch(refUpdateUrl, {
      method: "PATCH",
      headers: writeHeaders,
      body: JSON.stringify({
        sha: targetOid,
        force: direction === "undo"
      })
    });
    if (primaryRes.ok) {
      return {
        status: "UPDATED",
        mode: "ref_move",
        branch,
        previousHeadOid: expectedHeadOid,
        newHeadOid: targetOid,
        commitUrl: `https://github.com/${repoSlug}/commit/${targetOid}`
      };
    }
    const primaryErrBody = await primaryRes.text().catch(() => "");
    const primaryDetail = extractGithubApiMessage(primaryErrBody) || primaryRes.statusText;
    if (!shouldFallbackToForwardCommit(primaryRes.status, primaryDetail)) {
      const classified2 = classifyGitHubError(
        new Error(`GitHub REST ref update HTTP error ${primaryRes.status}: ${primaryDetail}`),
        { repo: repoSlug, branch }
      );
      return {
        status: "ERROR",
        branch,
        errorCode: classified2.code,
        retryable: classified2.retryable,
        errorMessage: classified2.message
      };
    }
    const targetCommitRes = await fetch(`${repoApiBase}/git/commits/${encodeURIComponent(targetOid)}`, {
      method: "GET",
      headers: readHeaders
    });
    if (!targetCommitRes.ok) {
      const errBody = await targetCommitRes.text().catch(() => "");
      const detail = extractGithubApiMessage(errBody) || targetCommitRes.statusText;
      return {
        status: "ERROR",
        branch,
        errorCode: targetCommitRes.status === 404 ? "VALIDATION_FAILED" : "UPSTREAM_ERROR",
        retryable: targetCommitRes.status >= 500,
        errorMessage: `Unable to read target commit ${targetOid.slice(0, 7)} for fallback commit: ${detail}`
      };
    }
    const targetCommitData = await targetCommitRes.json().catch(() => null);
    const targetTreeSha = typeof targetCommitData?.tree?.sha === "string" ? targetCommitData.tree.sha.trim() : "";
    if (!OID_REGEX2.test(targetTreeSha)) {
      return {
        status: "ERROR",
        branch,
        errorCode: "UPSTREAM_ERROR",
        retryable: false,
        errorMessage: `Target commit ${targetOid.slice(0, 7)} did not return a valid Git tree SHA.`
      };
    }
    const commitMessage = buildFallbackCommitMessage(direction, expectedHeadOid, targetOid, req.commitMessage);
    const createCommitRes = await fetch(`${repoApiBase}/git/commits`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        message: commitMessage,
        tree: targetTreeSha,
        parents: [expectedHeadOid]
      })
    });
    if (!createCommitRes.ok) {
      const errBody = await createCommitRes.text().catch(() => "");
      const detail = extractGithubApiMessage(errBody) || createCommitRes.statusText;
      const classified2 = classifyGitHubError(
        new Error(`GitHub REST create commit HTTP error ${createCommitRes.status}: ${detail}`),
        { repo: repoSlug, branch }
      );
      return {
        status: "ERROR",
        branch,
        errorCode: classified2.code,
        retryable: classified2.retryable,
        errorMessage: classified2.message
      };
    }
    const createdCommit = await createCommitRes.json().catch(() => null);
    const newCommitOid = typeof createdCommit?.sha === "string" ? createdCommit.sha.trim().toLowerCase() : "";
    if (!OID_REGEX2.test(newCommitOid)) {
      return {
        status: "ERROR",
        branch,
        errorCode: "UPSTREAM_ERROR",
        retryable: false,
        errorMessage: "GitHub commit creation did not return a valid 40-char commit SHA."
      };
    }
    const ffRes = await fetch(refUpdateUrl, {
      method: "PATCH",
      headers: writeHeaders,
      body: JSON.stringify({
        sha: newCommitOid,
        force: false
      })
    });
    if (ffRes.ok) {
      const commitUrl = typeof createdCommit?.html_url === "string" && createdCommit.html_url.trim() ? createdCommit.html_url.trim() : `https://github.com/${repoSlug}/commit/${newCommitOid}`;
      return {
        status: "UPDATED",
        mode: "revert_commit",
        branch,
        previousHeadOid: expectedHeadOid,
        newHeadOid: newCommitOid,
        commitUrl
      };
    }
    const ffErrBody = await ffRes.text().catch(() => "");
    const ffDetail = extractGithubApiMessage(ffErrBody) || ffRes.statusText;
    if (ffRes.status === 422 && /not a fast forward/i.test(ffDetail)) {
      const latestCheck = await fetchLiveBranchRefOid(repoApiBase, branch, readHeaders);
      const conflictHead = latestCheck.ok ? latestCheck.oid.toLowerCase() : void 0;
      return {
        status: "GIT_CONFLICT",
        branch,
        errorCode: "GIT_CONFLICT",
        retryable: false,
        previousHeadOid: expectedHeadOid,
        ...conflictHead ? { newHeadOid: conflictHead } : {},
        errorMessage: `Branch "${branch}" moved concurrently while creating the ${direction} commit.`
      };
    }
    if (ffRes.status === 403 && !isAuthOrRateLimitDetail(ffRes.status, ffDetail) || ffRes.status === 422 && /protect|rule|pull request|required status/i.test(ffDetail)) {
      return {
        status: "ERROR",
        branch,
        errorCode: "BRANCH_PROTECTED",
        retryable: false,
        errorMessage: `Direct commits and force-pushes are blocked by branch protection on "${branch}" (${ffDetail}).`
      };
    }
    const classified = classifyGitHubError(
      new Error(`GitHub REST fast-forward ref HTTP error ${ffRes.status}: ${ffDetail}`),
      { repo: repoSlug, branch }
    );
    return {
      status: "ERROR",
      branch,
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message
    };
  } catch (err) {
    const classified = classifyGitHubError(err, { repo: repoSlug, branch });
    return {
      status: "ERROR",
      branch,
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message || `Unexpected error during ${direction}.`
    };
  }
}

// packages/edge-worker/src/modules/releaseStatus.ts
var SAFE_WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;
var SAFE_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
var FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
var DEFAULT_BRANCH = "main";
var DEFAULT_WORKFLOW_FILE = "release-and-deploy.yml";
var PUBLISHED_USERSCRIPT_PATH = "gemini-bridge.user.js";
function sanitizeGithubHtmlUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
      return parsed.toString();
    }
  } catch {
  }
  return "";
}
function isFailureConclusion(conclusion) {
  return conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled";
}
function selectRelevantRun(runs, headSha) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  if (headSha) {
    const normalized = headSha.toLowerCase();
    const exactMatch = runs.find(
      (r) => typeof r?.head_sha === "string" && r.head_sha.toLowerCase().startsWith(normalized)
    );
    return exactMatch || null;
  }
  return runs[0] || null;
}
async function fetchFailedStepName(repoApiBase, runId, headers) {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, {
      method: "GET",
      headers
    });
    if (!res.ok) return void 0;
    const data = await res.json().catch(() => null);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) => typeof s?.conclusion === "string" && isFailureConclusion(s.conclusion) && typeof s?.name === "string" && s.name.trim()
      );
      if (failedStep && typeof failedStep.name === "string") {
        return failedStep.name.trim().slice(0, 120);
      }
      if (typeof job?.conclusion === "string" && isFailureConclusion(job.conclusion) && typeof job?.name === "string" && job.name.trim()) {
        return job.name.trim().slice(0, 120);
      }
    }
  } catch {
  }
  return void 0;
}
function toWorkflowRunSummary(raw, failedStepName) {
  if (typeof raw?.id !== "number" || !Number.isInteger(raw.id) || raw.id <= 0) {
    return null;
  }
  const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : "unknown";
  const conclusion = typeof raw.conclusion === "string" && raw.conclusion.trim() ? raw.conclusion.trim() : null;
  const headSha = typeof raw.head_sha === "string" ? raw.head_sha.trim() : "";
  const htmlUrl = sanitizeGithubHtmlUrl(raw.html_url);
  return {
    id: raw.id,
    status,
    conclusion,
    headSha,
    htmlUrl,
    ...typeof raw.created_at === "string" ? { createdAt: raw.created_at } : {},
    ...typeof raw.updated_at === "string" ? { updatedAt: raw.updated_at } : {},
    ...failedStepName ? { failedStepName } : {}
  };
}
function parseUserscriptHeaderVersion(source) {
  const head = (source || "").slice(0, 8192);
  const block = head.match(/\/\/\s*==UserScript==\r?\n([\s\S]*?)\/\/\s*==\/UserScript==/);
  if (!block) return "";
  const version = block[1].match(/^\/\/\s*@version\s+(\S+)\s*$/m);
  return version ? version[1].trim() : "";
}
async function fetchPublishedScriptInfo(owner, repo, branch, githubToken) {
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  try {
    let refRes = await fetch(refUrl, {
      method: "GET",
      headers: buildGithubRestHeaders(githubToken)
    });
    if (refRes.status === 403 && githubToken) {
      const rateRemaining = refRes.headers?.get?.("x-ratelimit-remaining");
      const body = await refRes.text().catch(() => "");
      const detail = extractGithubApiMessage(body);
      if (rateRemaining !== "0" && !isRateLimitBody(detail) && !isRateLimitBody(body)) {
        const publicRefRes = await fetch(refUrl, {
          method: "GET",
          headers: buildGithubRestHeaders()
        });
        if (publicRefRes.ok) {
          refRes = publicRefRes;
        }
      }
    }
    if (!refRes.ok) return {};
    const refData = await refRes.json().catch(() => null);
    const sha = typeof refData?.object?.sha === "string" ? refData.object.sha.trim() : "";
    if (!FULL_SHA_PATTERN.test(sha)) return {};
    const rawShaUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${sha}/${PUBLISHED_USERSCRIPT_PATH}`;
    let scriptRes = await fetch(rawShaUrl, { method: "GET" });
    if (!scriptRes.ok && githubToken) {
      const contentsUrl = `${repoApiBase}/contents/${PUBLISHED_USERSCRIPT_PATH}?ref=${encodeURIComponent(sha)}`;
      scriptRes = await fetch(contentsUrl, {
        method: "GET",
        headers: {
          ...buildGithubRestHeaders(githubToken),
          Accept: "application/vnd.github.v3.raw"
        }
      });
    }
    if (!scriptRes.ok) {
      return { publishedScriptCommitSha: sha };
    }
    const source = await scriptRes.text().catch(() => "");
    const version = parseUserscriptHeaderVersion(source);
    return {
      publishedScriptCommitSha: sha,
      ...version ? { publishedScriptVersion: version } : {}
    };
  } catch {
    return {};
  }
}
async function handleReleaseStatusRequest(req, githubToken, workerVersion) {
  if (!req || typeof req !== "object") {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Missing release-status request body."
    };
  }
  const rawRepo = typeof req.repo === "string" ? req.repo.trim() : "";
  if (!rawRepo) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: 'Missing required field: "repo".'
    };
  }
  let owner = "";
  let repo = "";
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: err?.message || "Invalid repository format."
    };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`
    };
  }
  const branch = typeof req.branch === "string" && req.branch.trim() ? normalizeBranchName(req.branch) : DEFAULT_BRANCH;
  if (!isValidBranchName(branch)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid branch name."
    };
  }
  const workflowFile = typeof req.workflowFile === "string" && req.workflowFile.trim() ? req.workflowFile.trim() : DEFAULT_WORKFLOW_FILE;
  if (!SAFE_WORKFLOW_FILE_PATTERN.test(workflowFile)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid workflowFile name."
    };
  }
  const headSha = typeof req.headSha === "string" && req.headSha.trim() ? req.headSha.trim() : void 0;
  if (headSha && !SAFE_SHA_PATTERN.test(headSha)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid headSha format."
    };
  }
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const runsUrl = `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=${encodeURIComponent(branch)}&per_page=8`;
  const includePublishedScript = req.includePublishedScript === true;
  const publishedScriptPromise = includePublishedScript ? fetchPublishedScriptInfo(owner, repo, branch, githubToken) : Promise.resolve({});
  try {
    let activeHeaders = buildGithubRestHeaders(githubToken);
    let actionsAccess = "ok";
    let res = await fetch(runsUrl, { method: "GET", headers: activeHeaders });
    if (res.status === 403) {
      const rateLimitRemaining = res.headers?.get?.("x-ratelimit-remaining");
      const errBody = await res.text().catch(() => "");
      const detail = extractGithubApiMessage(errBody);
      if (rateLimitRemaining === "0" || isRateLimitBody(detail) || isRateLimitBody(errBody)) {
        const scriptInfo2 = await publishedScriptPromise;
        return {
          status: "OK",
          workerVersion,
          actionsAccess: "unavailable",
          run: null,
          ...scriptInfo2,
          errorMessage: "GitHub Actions API rate limit reached \u2014 wait 30-60 seconds and retry."
        };
      }
      if (githubToken) {
        const publicHeaders = buildGithubRestHeaders();
        const publicRes = await fetch(runsUrl, {
          method: "GET",
          headers: publicHeaders
        });
        if (publicRes.ok) {
          res = publicRes;
          activeHeaders = publicHeaders;
          actionsAccess = "public_fallback";
        } else if (publicRes.status === 403) {
          const publicRemaining = publicRes.headers?.get?.("x-ratelimit-remaining");
          const publicErrBody = await publicRes.text().catch(() => "");
          const publicDetail = extractGithubApiMessage(publicErrBody);
          if (publicRemaining === "0" || isRateLimitBody(publicDetail) || isRateLimitBody(publicErrBody)) {
            const scriptInfo2 = await publishedScriptPromise;
            return {
              status: "OK",
              workerVersion,
              actionsAccess: "unavailable",
              run: null,
              ...scriptInfo2,
              errorMessage: "GitHub Actions API rate limit reached \u2014 wait 30-60 seconds and retry."
            };
          }
        }
      }
    }
    if (res.status === 401 || res.status === 403) {
      const scriptInfo2 = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo2,
        errorMessage: 'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow steps).'
      };
    }
    if (res.status === 404) {
      const scriptInfo2 = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo2,
        errorMessage: `Workflow "${workflowFile}" not found in ${owner}/${repo}.`
      };
    }
    if (!res.ok) {
      const scriptInfo2 = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo2,
        errorMessage: `GitHub Actions API returned HTTP ${res.status}.`
      };
    }
    const payload = await res.json().catch(() => null);
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const selected = selectRelevantRun(runs, headSha);
    if (!selected) {
      const scriptInfo2 = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess,
        run: null,
        ...scriptInfo2
      };
    }
    const conclusion = typeof selected.conclusion === "string" && selected.conclusion.trim() ? selected.conclusion.trim() : null;
    const [failedStepName, scriptInfo] = await Promise.all([
      selected.status === "completed" && isFailureConclusion(conclusion) && typeof selected.id === "number" && selected.id > 0 ? fetchFailedStepName(repoApiBase, selected.id, activeHeaders) : Promise.resolve(void 0),
      publishedScriptPromise
    ]);
    return {
      status: "OK",
      workerVersion,
      actionsAccess,
      run: toWorkflowRunSummary(selected, failedStepName),
      ...scriptInfo
    };
  } catch (err) {
    const scriptInfo = await publishedScriptPromise.catch(() => ({}));
    return {
      status: "OK",
      workerVersion,
      actionsAccess: "unavailable",
      run: null,
      ...scriptInfo,
      errorMessage: `Failed to query GitHub Actions: ${err?.message || "Network error"}`
    };
  }
}

// packages/edge-worker/src/modules/ciChecksLogs.ts
var MAX_FAILURE_LOG_CHARS = 4e3;
var NO_CHECKS_WARNING_STEP_NAME = "No Checks Executed Warning";
var NO_CHECKS_COVERAGE_WARNING = "Workflow completed with 0 checks executed in this repository. Verify detected language/scripts or selected CI checks.";
function isFailureConclusion2(conclusion) {
  return conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled";
}
function sanitizeCiLogExcerpt(rawLog, maxChars = MAX_FAILURE_LOG_CHARS) {
  if (typeof rawLog !== "string" || !rawLog.trim()) return "";
  const cleaned = rawLog.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1B\][^\x07]*\x07/g, "").replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/gm, "").replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GITHUB_TOKEN]").replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_PAT]").replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, "[REDACTED_API_KEY]").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED_TOKEN]").trim();
  if (!cleaned) return "";
  const cap = Number.isFinite(maxChars) && maxChars > 200 ? Math.floor(maxChars) : MAX_FAILURE_LOG_CHARS;
  if (cleaned.length <= cap) return cleaned;
  const tail = cleaned.slice(cleaned.length - cap);
  const firstNewline = tail.indexOf("\n");
  const aligned = firstNewline >= 0 && firstNewline < 240 ? tail.slice(firstNewline + 1) : tail;
  return `...[truncated earlier CI log lines]
${aligned}`;
}
async function readResponseTailText(res, maxTailBytes = 65536, maxReadBytes = 10 * 1024 * 1024) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text().catch(() => "");
    return text.length > maxTailBytes ? text.slice(text.length - maxTailBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let buffered = 0;
  let totalRead = 0;
  try {
    while (totalRead < maxReadBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const slice = value.byteLength > maxReadBytes - totalRead ? value.subarray(0, maxReadBytes - totalRead) : value;
      totalRead += slice.byteLength;
      if (slice.byteLength >= maxTailBytes) {
        chunks.splice(0, chunks.length, slice.subarray(slice.byteLength - maxTailBytes));
        buffered = maxTailBytes;
      } else {
        chunks.push(slice);
        buffered += slice.byteLength;
        while (buffered > maxTailBytes && chunks.length > 0) {
          const excess = buffered - maxTailBytes;
          if (chunks[0].byteLength <= excess) {
            buffered -= chunks[0].byteLength;
            chunks.shift();
          } else {
            chunks[0] = chunks[0].subarray(excess);
            buffered = maxTailBytes;
          }
        }
      }
      if (totalRead >= maxReadBytes) {
        await reader.cancel().catch(() => {
        });
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }
  if (buffered === 0) return "";
  const merged = new Uint8Array(buffered);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged);
}
async function fetchFailedJobDetails(repoApiBase, runId, headers, includeLogs) {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, { method: "GET", headers });
    if (!res.ok) return {};
    const data = await res.json().catch(() => null);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    let failedStepName;
    let failedJobId;
    for (const job of jobs) {
      const jobId = typeof job?.id === "number" && Number.isInteger(job.id) && job.id > 0 ? job.id : void 0;
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) => typeof s?.conclusion === "string" && isFailureConclusion2(s.conclusion) && typeof s?.name === "string" && s.name.trim()
      );
      if (failedStep && typeof failedStep.name === "string") {
        failedStepName = failedStep.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
      if (typeof job?.conclusion === "string" && isFailureConclusion2(job.conclusion) && typeof job?.name === "string" && job.name.trim()) {
        failedStepName = job.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
    }
    let failureLogExcerpt;
    if (includeLogs && failedJobId) {
      try {
        const logRes = await fetch(`${repoApiBase}/actions/jobs/${failedJobId}/logs`, {
          method: "GET",
          headers,
          redirect: "follow"
        });
        if (logRes.ok) {
          const rawLog = await readResponseTailText(logRes).catch(() => "");
          const sanitized = sanitizeCiLogExcerpt(rawLog, MAX_FAILURE_LOG_CHARS);
          if (sanitized) failureLogExcerpt = sanitized;
        }
      } catch {
      }
    }
    return {
      ...failedStepName ? { failedStepName } : {},
      ...failureLogExcerpt ? { failureLogExcerpt } : {}
    };
  } catch {
    return {};
  }
}
async function fetchJobSummary(repoApiBase, runId, headers) {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, { method: "GET", headers });
    if (!res.ok) return { noChecksExecuted: false };
    const data = await res.json().catch(() => null);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const targetStepName = NO_CHECKS_WARNING_STEP_NAME.toLowerCase();
    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const warningStep = steps.find(
        (s) => typeof s?.name === "string" && s.name.trim().toLowerCase() === targetStepName && typeof s?.conclusion === "string" && s.conclusion.trim().toLowerCase() === "success"
      );
      if (warningStep) {
        return {
          noChecksExecuted: true,
          coverageWarning: NO_CHECKS_COVERAGE_WARNING
        };
      }
    }
    return { noChecksExecuted: false };
  } catch {
    return { noChecksExecuted: false };
  }
}

// packages/edge-worker/src/modules/ciChecksDispatch.ts
var FULL_SHA_PATTERN2 = /^[0-9a-f]{40}$/i;
var RATE_LIMIT_MSG = "GitHub Actions API rate limit reached \u2014 wait 30-60 seconds and retry.";
function isRateLimitedResponse(res, bodyText) {
  const rateRemaining = res.headers?.get?.("x-ratelimit-remaining");
  const detail = extractGithubApiMessage(bodyText);
  return rateRemaining === "0" || isRateLimitBody(detail) || isRateLimitBody(bodyText);
}
function normalizePrettierMode(mode) {
  return mode === "check" || mode === "write" ? mode : "off";
}
function normalizeDispatchSelection(checks) {
  const runCheck = checks?.runCheck !== false;
  const runTest = checks?.runTest !== false;
  const prettierMode = normalizePrettierMode(checks?.prettierMode);
  const runBuild = checks?.runBuild === true;
  const runAudit = checks?.runAudit === true;
  const prettierPlugins = checks?.prettierPlugins === true;
  const hasLegacyCheck = runCheck || runTest || prettierMode !== "off";
  const hasAnyCheck = hasLegacyCheck || runBuild || runAudit;
  const hasExtendedInputs = runBuild || runAudit || prettierPlugins;
  const legacyInputs = {
    run_check: String(runCheck),
    run_test: String(runTest),
    prettier_mode: prettierMode
  };
  const inputs = {
    ...legacyInputs,
    ...runBuild ? { run_build: "true" } : {},
    ...runAudit ? { run_audit: "true" } : {},
    ...prettierPlugins ? { prettier_plugins: "true" } : {}
  };
  return {
    runCheck,
    runTest,
    prettierMode,
    runBuild,
    runAudit,
    prettierPlugins,
    hasAnyCheck,
    hasLegacyCheck,
    hasExtendedInputs,
    legacyInputs,
    inputs
  };
}
async function fetchLatestBranchHeadOid(repoApiBase, branch, githubToken) {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  try {
    let refRes = await fetch(refUrl, {
      method: "GET",
      headers: buildGithubRestHeaders(githubToken)
    });
    if (refRes.status === 403 && githubToken) {
      const body = await refRes.text().catch(() => "");
      if (!isRateLimitedResponse(refRes, body)) {
        const publicRes = await fetch(refUrl, {
          method: "GET",
          headers: buildGithubRestHeaders()
        });
        if (publicRes.ok) refRes = publicRes;
      }
    }
    if (!refRes.ok) return void 0;
    const data = await refRes.json().catch(() => null);
    const sha = typeof data?.object?.sha === "string" ? data.object.sha.trim() : "";
    return FULL_SHA_PATTERN2.test(sha) ? sha : void 0;
  } catch {
    return void 0;
  }
}
async function fetchBaselineRunId(repoApiBase, workflowFile, branch, githubToken) {
  const url = `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=${encodeURIComponent(branch)}&per_page=1`;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: buildGithubRestHeaders(githubToken)
    });
    if (!res.ok) return void 0;
    const data = await res.json().catch(() => null);
    const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
    const id = runs[0]?.id;
    return runs.length === 0 ? 0 : typeof id === "number" && Number.isInteger(id) && id > 0 ? id : 0;
  } catch {
    return void 0;
  }
}
async function postWorkflowDispatch(dispatchUrl, branch, inputs, githubToken) {
  return fetch(dispatchUrl, {
    method: "POST",
    headers: {
      ...buildGithubRestHeaders(githubToken),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ ref: branch, inputs })
  });
}
async function handleCiChecksDispatch(ctx) {
  const { owner, repo, branch, workflowFile, repoApiBase, githubToken, checks } = ctx;
  const selection = normalizeDispatchSelection(checks);
  if (!selection.hasAnyCheck) {
    return {
      status: "ERROR",
      errorMessage: "Select at least one check (check, test, build, audit, or prettier) before running."
    };
  }
  const dispatchUrl = `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  try {
    const [baselineRunId, latestBranchHeadOid] = await Promise.all([
      fetchBaselineRunId(repoApiBase, workflowFile, branch, githubToken),
      fetchLatestBranchHeadOid(repoApiBase, branch, githubToken)
    ]);
    const dispatchedAt = (/* @__PURE__ */ new Date()).toISOString();
    const dispatchRes = await postWorkflowDispatch(dispatchUrl, branch, selection.inputs, githubToken);
    if (dispatchRes.status === 204 || dispatchRes.ok) {
      return {
        status: "DISPATCHED",
        actionsAccess: "ok",
        dispatched: true,
        ...baselineRunId !== void 0 ? { baselineRunId } : {},
        dispatchedAt,
        workflowFile,
        branch,
        ...latestBranchHeadOid ? { latestBranchHeadOid } : {}
      };
    }
    const errBody = await dispatchRes.text().catch(() => "");
    const detail = extractGithubApiMessage(errBody);
    if (dispatchRes.status === 422 && selection.hasExtendedInputs && /unexpected input/i.test(detail || errBody)) {
      if (selection.hasLegacyCheck) {
        const legacyRes = await postWorkflowDispatch(dispatchUrl, branch, selection.legacyInputs, githubToken);
        if (legacyRes.status === 204 || legacyRes.ok) {
          return {
            status: "DISPATCHED",
            actionsAccess: "ok",
            dispatched: true,
            ...baselineRunId !== void 0 ? { baselineRunId } : {},
            dispatchedAt,
            workflowFile,
            branch,
            ...latestBranchHeadOid ? { latestBranchHeadOid } : {},
            coverageWarning: `Workflow "${workflowFile}" does not support extended inputs (run_build/run_audit/prettier_plugins) yet; dispatched legacy checks only. Click "\u{1F4CB} +Workflow" to update.`
          };
        }
      } else {
        return {
          status: "ERROR",
          workflowFile,
          branch,
          ...latestBranchHeadOid ? { latestBranchHeadOid } : {},
          errorMessage: `Workflow "${workflowFile}" on ${owner}/${repo}@${branch} does not support extended inputs (run_build/run_audit/prettier_plugins) yet. Click "\u{1F4CB} +Workflow" in the HUD to update .github/workflows/${workflowFile}.`
        };
      }
    }
    if (dispatchRes.status === 403 && isRateLimitedResponse(dispatchRes, errBody)) {
      return {
        status: "ERROR",
        actionsAccess: "unavailable",
        errorMessage: RATE_LIMIT_MSG
      };
    }
    if (dispatchRes.status === 401 || dispatchRes.status === 403) {
      return {
        status: "ERROR",
        actionsAccess: "unavailable",
        errorMessage: 'GitHub Actions workflow dispatch refused (grant "Actions: Read and write" on GITHUB_PAT to trigger checks from the HUD).'
      };
    }
    if (dispatchRes.status === 404) {
      return {
        status: "ERROR",
        actionsAccess: "unavailable",
        workflowMissing: true,
        workflowFile,
        branch,
        ...latestBranchHeadOid ? { latestBranchHeadOid } : {},
        errorMessage: `Workflow "${workflowFile}" not found on ${owner}/${repo}@${branch}. Click "\u{1F4CB} +Workflow" in the HUD to add .github/workflows/${workflowFile}.`
      };
    }
    return {
      status: "ERROR",
      errorMessage: `GitHub Actions dispatch failed (HTTP ${dispatchRes.status})${detail ? `: ${detail}` : ""}`
    };
  } catch (err) {
    return {
      status: "ERROR",
      errorMessage: `Failed to dispatch GitHub Actions workflow: ${err?.message || "Network error"}`
    };
  }
}

// packages/edge-worker/src/modules/ciChecks.ts
var SAFE_WORKFLOW_FILE_PATTERN2 = /^[a-zA-Z0-9._-]+\.ya?ml$/;
var SAFE_SHA_PATTERN2 = /^[0-9a-f]{7,40}$/i;
var DEFAULT_BRANCH2 = "main";
var DEFAULT_CI_WORKFLOW_FILE = "bridge-checks.yml";
function sanitizeGithubHtmlUrl2(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : "";
  } catch {
    return "";
  }
}
function toWorkflowRunSummary2(raw, failedStepName) {
  if (typeof raw?.id !== "number" || !Number.isInteger(raw.id) || raw.id <= 0) return null;
  const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : "unknown";
  const conclusion = typeof raw.conclusion === "string" && raw.conclusion.trim() ? raw.conclusion.trim() : null;
  const headSha = typeof raw.head_sha === "string" ? raw.head_sha.trim() : "";
  const htmlUrl = sanitizeGithubHtmlUrl2(raw.html_url);
  return {
    id: raw.id,
    status,
    conclusion,
    headSha,
    htmlUrl,
    ...typeof raw.created_at === "string" ? { createdAt: raw.created_at } : {},
    ...typeof raw.updated_at === "string" ? { updatedAt: raw.updated_at } : {},
    ...failedStepName ? { failedStepName } : {}
  };
}
function buildStatusError(workflowFile, branch, latestBranchHeadOid, errorMessage, flags) {
  return {
    status: "OK",
    actionsAccess: "unavailable",
    workflowFile,
    branch,
    run: null,
    ...latestBranchHeadOid ? { latestBranchHeadOid } : {},
    ...flags?.workflowMissing ? { workflowMissing: true } : {},
    errorMessage
  };
}
async function handleCiChecksRequest(req, githubToken) {
  if (!req || typeof req !== "object") return { status: "ERROR", errorMessage: "Missing ci-checks request body." };
  const action = req.action;
  if (action !== "status" && action !== "dispatch") {
    return {
      status: "ERROR",
      errorMessage: 'Invalid action. Expected "status" or "dispatch".'
    };
  }
  const rawRepo = typeof req.repo === "string" ? req.repo.trim() : "";
  if (!rawRepo) return { status: "ERROR", errorMessage: 'Missing required field: "repo".' };
  let owner = "";
  let repo = "";
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err) {
    return {
      status: "ERROR",
      errorMessage: err?.message || "Invalid repository format."
    };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: "ERROR",
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`
    };
  }
  const branch = typeof req.branch === "string" && req.branch.trim() ? normalizeBranchName(req.branch) : DEFAULT_BRANCH2;
  if (!isValidBranchName(branch)) return { status: "ERROR", errorMessage: "Invalid branch name." };
  const rawWorkflow = typeof req.workflowFile === "string" && req.workflowFile.trim() ? req.workflowFile.trim() : DEFAULT_CI_WORKFLOW_FILE;
  const isAutoWorkflow = action === "status" && rawWorkflow.toLowerCase() === "auto";
  if (!isAutoWorkflow && !SAFE_WORKFLOW_FILE_PATTERN2.test(rawWorkflow)) {
    return { status: "ERROR", errorMessage: "Invalid workflowFile name." };
  }
  const headSha = typeof req.headSha === "string" && req.headSha.trim() ? req.headSha.trim() : void 0;
  if (headSha && !SAFE_SHA_PATTERN2.test(headSha)) return { status: "ERROR", errorMessage: "Invalid headSha format." };
  const afterRunId = req.afterRunId;
  if (afterRunId !== void 0 && (typeof afterRunId !== "number" || !Number.isSafeInteger(afterRunId) || afterRunId < 0)) {
    return { status: "ERROR", errorMessage: "Invalid afterRunId." };
  }
  let minCreatedAtMs;
  if (req.minCreatedAt !== void 0 && req.minCreatedAt !== "") {
    if (typeof req.minCreatedAt !== "string") return { status: "ERROR", errorMessage: "Invalid minCreatedAt format." };
    const parsed = req.minCreatedAt.trim() ? Date.parse(req.minCreatedAt.trim()) : NaN;
    if (req.minCreatedAt.trim() && !Number.isFinite(parsed))
      return { status: "ERROR", errorMessage: "Invalid minCreatedAt format." };
    if (Number.isFinite(parsed)) minCreatedAtMs = parsed;
  }
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (action === "dispatch") {
    return handleCiChecksDispatch({
      owner,
      repo,
      branch,
      workflowFile: rawWorkflow,
      repoApiBase,
      githubToken,
      checks: req.checks
    });
  }
  const workflowRunsUrl = isAutoWorkflow ? `${repoApiBase}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=8` : `${repoApiBase}/actions/workflows/${encodeURIComponent(rawWorkflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=8`;
  const fallbackRunsUrl = `${repoApiBase}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=8`;
  const branchHeadPromise = fetchLatestBranchHeadOid(repoApiBase, branch, githubToken);
  try {
    let activeHeaders = buildGithubRestHeaders(githubToken);
    let actionsAccess = "ok";
    let workflowMissing = false;
    let fallbackToRepoRuns = false;
    let res = await fetch(workflowRunsUrl, {
      method: "GET",
      headers: activeHeaders
    });
    if (res.status === 403) {
      const errBody = await res.text().catch(() => "");
      if (isRateLimitedResponse(res, errBody)) {
        return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
      }
      if (githubToken) {
        const publicHeaders = buildGithubRestHeaders();
        const publicRes = await fetch(workflowRunsUrl, {
          method: "GET",
          headers: publicHeaders
        });
        if (publicRes.ok) {
          res = publicRes;
          activeHeaders = publicHeaders;
          actionsAccess = "public_fallback";
        } else if (publicRes.status === 404 && !isAutoWorkflow) {
          const publicFallbackRes = await fetch(fallbackRunsUrl, {
            method: "GET",
            headers: publicHeaders
          });
          if (publicFallbackRes.ok) {
            res = publicFallbackRes;
            activeHeaders = publicHeaders;
            actionsAccess = "public_fallback";
            workflowMissing = true;
            fallbackToRepoRuns = true;
          }
        } else if (publicRes.status === 403) {
          const publicErrBody = await publicRes.text().catch(() => "");
          if (isRateLimitedResponse(publicRes, publicErrBody)) {
            return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
          }
        }
      }
    }
    if (res.status === 404 && !isAutoWorkflow) {
      workflowMissing = true;
      const fallbackRes = await fetch(fallbackRunsUrl, {
        method: "GET",
        headers: activeHeaders
      });
      if (fallbackRes.ok) {
        res = fallbackRes;
        fallbackToRepoRuns = true;
      }
    }
    if (!res.ok) {
      const errorMessage = res.status === 401 || res.status === 403 ? 'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow runs).' : res.status === 404 ? `Workflow "${rawWorkflow}" not found in ${owner}/${repo}.` : `GitHub Actions API returned HTTP ${res.status}.`;
      return buildStatusError(rawWorkflow, branch, await branchHeadPromise, errorMessage, {
        workflowMissing
      });
    }
    const payload = await res.json().catch(() => null);
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const filteredRuns = afterRunId !== void 0 ? runs.filter((r) => typeof r?.id === "number" && Number.isInteger(r.id) && r.id > afterRunId) : minCreatedAtMs !== void 0 ? runs.filter((r) => typeof r?.created_at === "string" && Date.parse(r.created_at) >= minCreatedAtMs - 5e3) : runs;
    const hasPostDispatchFilter = afterRunId !== void 0 || minCreatedAtMs !== void 0;
    const selected = selectRelevantRun(filteredRuns, headSha) ?? (hasPostDispatchFilter ? filteredRuns[0] ?? null : null);
    if (!selected) {
      const latestBranchHeadOid2 = await branchHeadPromise;
      return {
        status: "OK",
        actionsAccess,
        workflowFile: rawWorkflow,
        branch,
        run: null,
        ...latestBranchHeadOid2 ? { latestBranchHeadOid: latestBranchHeadOid2 } : {},
        ...workflowMissing ? { workflowMissing: true } : {},
        ...fallbackToRepoRuns ? { fallbackToRepoRuns: true } : {}
      };
    }
    const conclusion = typeof selected.conclusion === "string" && selected.conclusion.trim() ? selected.conclusion.trim() : null;
    const isCompleted = selected.status === "completed";
    const validRunId = typeof selected.id === "number" && selected.id > 0;
    const isFailed = isCompleted && isFailureConclusion2(conclusion);
    const isSuccess = isCompleted && conclusion === "success";
    const shouldInspectFailure = isFailed && validRunId;
    const isBridgeChecksWorkflow = !isAutoWorkflow && !fallbackToRepoRuns && rawWorkflow === DEFAULT_CI_WORKFLOW_FILE;
    const shouldInspectJobSummary = isSuccess && validRunId && (req.includeJobSummary === true || req.includeJobSummary !== false && isBridgeChecksWorkflow);
    const [failureDetails, jobSummary, latestBranchHeadOid] = await Promise.all([
      shouldInspectFailure ? fetchFailedJobDetails(repoApiBase, selected.id, activeHeaders, req.includeFailureLogs === true) : Promise.resolve({}),
      shouldInspectJobSummary ? fetchJobSummary(repoApiBase, selected.id, activeHeaders) : Promise.resolve({ noChecksExecuted: false }),
      branchHeadPromise
    ]);
    let checksOutcome;
    let coverageWarning;
    if (isFailed) {
      checksOutcome = "failed";
    } else if (isSuccess) {
      if (jobSummary.noChecksExecuted) {
        checksOutcome = "no_checks";
        coverageWarning = jobSummary.coverageWarning;
      } else {
        checksOutcome = "passed";
      }
    }
    return {
      status: "OK",
      actionsAccess,
      workflowFile: rawWorkflow,
      branch,
      run: toWorkflowRunSummary2(selected, failureDetails.failedStepName),
      ...latestBranchHeadOid ? { latestBranchHeadOid } : {},
      ...failureDetails.failedStepName ? { failedStepName: failureDetails.failedStepName } : {},
      ...failureDetails.failureLogExcerpt ? { failureLogExcerpt: failureDetails.failureLogExcerpt } : {},
      ...workflowMissing ? { workflowMissing: true } : {},
      ...fallbackToRepoRuns ? { fallbackToRepoRuns: true } : {},
      ...checksOutcome ? { checksOutcome } : {},
      ...coverageWarning ? { coverageWarning } : {}
    };
  } catch (err) {
    const latestBranchHeadOid = await branchHeadPromise.catch(() => void 0);
    return buildStatusError(
      rawWorkflow,
      branch,
      latestBranchHeadOid,
      `Failed to query GitHub Actions: ${err?.message || "Network error"}`
    );
  }
}

// shared/patchPayloadParser.ts
function isValidPatchBlock(b) {
  return Boolean(b && typeof b === "object" && typeof b.search === "string" && typeof b.replace === "string");
}
function isValidPatchOperation(p) {
  if (!p || typeof p.path !== "string") return false;
  if (p.action === "modify") {
    const hasValidBlocks = Array.isArray(p.blocks) && p.blocks.length > 0 && p.blocks.every(isValidPatchBlock);
    return hasValidBlocks || typeof p.fullContent === "string";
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
function extractJsonFromResponse(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  const v2Parsed = parseV2PatchPayloadFromCode(trimmed);
  if (v2Parsed) {
    return JSON.stringify(v2Parsed);
  }
  const outerFenceMatch = trimmed.match(/^```(?:json|md|markdown)?\s*([\s\S]*)\s*```$/i);
  const candidate = outerFenceMatch && outerFenceMatch[1] ? outerFenceMatch[1].trim() : trimmed;
  const braceIdx = candidate.indexOf("{");
  if (braceIdx !== -1) {
    const balanced = extractBalancedJsonObject(candidate, braceIdx);
    if (balanced) return balanced.trim();
  }
  return candidate;
}

// packages/edge-worker/src/modules/webhookFormat.ts
var GITHUB_COMMENTS_PATH_RE = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\/comments$/;
function isSafeGithubCommentsUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === "https://api.github.com" && parsed.username === "" && parsed.password === "" && GITHUB_COMMENTS_PATH_RE.test(parsed.pathname) && parsed.search === "" && parsed.hash === "";
  } catch {
    return false;
  }
}
function resolveSafeGithubCommentsUrl(payload, repoFullName) {
  const candidate = payload.issue?.comments_url || payload.pull_request?.comments_url;
  if (!candidate || !isSafeGithubCommentsUrl(candidate)) {
    return null;
  }
  const parts = repoFullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  const parsed = new URL(candidate);
  const expectedPrefix = `/repos/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}/issues/`;
  if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
    return null;
  }
  return parsed.toString();
}
function sanitizePublicErrorMessage(raw, maxChars = 240) {
  const text = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw ?? "");
  const collapsed = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const redacted = collapsed.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]").replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[REDACTED]").replace(/\b(?:gh[pous]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, "[REDACTED]").replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]");
  if (!redacted) {
    return "Unknown error";
  }
  const limit = Math.max(1, Math.floor(maxChars));
  if (redacted.length <= limit) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, limit - 1)).trimEnd()}\u2026`;
}
function formatWebhookErrorComment(prefix, rawError) {
  return `${prefix}${sanitizePublicErrorMessage(rawError)}`;
}
function formatWebhookPatchResultComment(patchResponse, commitMessage) {
  if (patchResponse.status === "COMMITTED") {
    return `\u2705 **Gemini Bridge applied patch successfully!**

- Commit: \`${patchResponse.newHeadOid}\`
- Headline: ${commitMessage}`;
  }
  if (patchResponse.status === "PREFLIGHT_FAILED") {
    const errorList = (patchResponse.errors || []).map((e) => `- [${e.stage}] \`${e.file}:${e.line || 1}\` ${e.message}`).join("\n");
    return `\u274C **Gemini Bridge Preflight Linter Failed:**

${errorList}`;
  }
  const safeDetail = patchResponse.errorMessage && patchResponse.errorMessage.trim().length > 0 ? `
${sanitizePublicErrorMessage(patchResponse.errorMessage)}` : "";
  return `\u26A0\uFE0F **Gemini Bridge Patch Result:** ${patchResponse.status}${safeDetail}`;
}

// packages/edge-worker/src/modules/webhookHandler.ts
async function verifyGithubWebhookSignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const hex = signatureHeader.slice(7).trim();
  if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    return false;
  }
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const data = typeof rawBody === "string" ? enc.encode(rawBody) : new Uint8Array(rawBody);
  return await crypto.subtle.verify("HMAC", key, sigBytes, data);
}
async function postGithubComment(commentsUrl, body, token) {
  if (!isSafeGithubCommentsUrl(commentsUrl)) {
    console.warn("[webhookHandler] Refused to post GitHub comment to disallowed comments_url");
    return false;
  }
  try {
    const res = await fetch(commentsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "gemini-git-bridge/3.1"
      },
      body: JSON.stringify({ body })
    });
    return res.ok;
  } catch {
    return false;
  }
}
function extractPatchPayload(text) {
  const parsed = parseV2PatchPayloadFromCode(text);
  if (parsed) return parsed;
  return JSON.parse(extractJsonFromResponse(text));
}
function resolveWebhookTriggerEntity(payload) {
  const raw = payload;
  if (raw.comment && typeof raw.comment === "object" && !Array.isArray(raw.comment)) {
    return raw.comment;
  }
  if (raw.issue && typeof raw.issue === "object" && !Array.isArray(raw.issue)) {
    return raw.issue;
  }
  if (raw.pull_request && typeof raw.pull_request === "object" && !Array.isArray(raw.pull_request)) {
    return raw.pull_request;
  }
  return void 0;
}
async function executeWorkerWorkflow(payload, env) {
  const repo = payload.repository?.full_name;
  if (!repo) {
    return {
      mode: "worker",
      status: "ERROR",
      message: "Missing repository in payload"
    };
  }
  const branch = payload.pull_request?.head?.ref || payload.repository?.default_branch || "main";
  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const rawComment = typeof triggerEntity?.body === "string" ? triggerEntity.body : "";
  const prompt = rawComment.replace(/@gemini\b/gi, "").trim();
  if (!prompt) {
    return {
      mode: "worker",
      status: "ERROR",
      message: "No instruction prompt found after @gemini mention"
    };
  }
  const githubToken = env.GITHUB_PAT || env.GITHUB_TOKEN;
  if (!githubToken) {
    return {
      mode: "worker",
      status: "ERROR",
      message: "GITHUB_PAT / GITHUB_TOKEN not configured in Worker environment"
    };
  }
  const commentsUrl = resolveSafeGithubCommentsUrl(payload, repo);
  const rawModel = (env.GEMINI_MODEL || "").trim();
  if (rawModel && !/^[a-zA-Z0-9._-]+$/.test(rawModel)) {
    const err = "Invalid GEMINI_MODEL configuration";
    if (commentsUrl) {
      await postGithubComment(commentsUrl, `\u274C **Gemini Bridge Error:** ${err}`, githubToken);
    }
    return { mode: "worker", status: "ERROR", message: err };
  }
  const model = rawModel || "gemini-2.0-flash";
  try {
    const mixResult = await handleMixRequest({ repo, branch }, githubToken);
    if (mixResult.status !== "OK") {
      const rawErr = mixResult.errorMessage || "Failed to assemble repository context";
      console.error("[webhookHandler] Repo mix failed:", rawErr);
      const safeErr = sanitizePublicErrorMessage(rawErr);
      if (commentsUrl) {
        await postGithubComment(
          commentsUrl,
          formatWebhookErrorComment("\u274C **Gemini Bridge Error:** Failed to mix repository context: ", rawErr),
          githubToken
        );
      }
      return { mode: "worker", status: "ERROR", message: safeErr };
    }
    const geminiApiKey = env.GEMINI_API_KEY;
    if (!geminiApiKey) {
      const err = "GEMINI_API_KEY not configured in Worker environment";
      if (commentsUrl) {
        await postGithubComment(commentsUrl, `\u274C **Gemini Bridge Error:** ${err}`, githubToken);
      }
      return { mode: "worker", status: "ERROR", message: err };
    }
    const systemPrompt = `You are an automated Git patch assistant.
Given a repository XML context and an issue prompt, return ONLY a valid JSON object strictly conforming to the GeminiPatchPayload schema.
Do NOT output markdown fences or additional text.`;
    const contextText = Array.isArray(mixResult.parts) && mixResult.parts.length > 0 ? mixResult.parts.map((p) => p.xmlContent || "").join("\n\n") : mixResult.xmlContent || "";
    const userQuery = `Task Instruction:
${prompt}

Repository Context:
${contextText}`;
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiApiKey
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: `${systemPrompt}

${userQuery}` }]
            }
          ]
        })
      }
    );
    if (!geminiRes.ok) {
      const statusText = await geminiRes.text();
      console.error(`[webhookHandler] Gemini API call failed (${geminiRes.status}):`, statusText);
      const safeSummary = sanitizePublicErrorMessage(statusText);
      const err = `Gemini API call failed (${geminiRes.status}): ${safeSummary}`;
      if (commentsUrl) {
        await postGithubComment(commentsUrl, `\u274C **Gemini Bridge Error:** ${err}`, githubToken);
      }
      return { mode: "worker", status: "ERROR", message: err };
    }
    const geminiData = await geminiRes.json();
    const candidateText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const patchPayload = extractPatchPayload(candidateText);
    const patchResponse = await handlePatchRequest(
      {
        repo,
        branch,
        expectedHeadOid: mixResult.headOid,
        payload: patchPayload
      },
      githubToken
    );
    if (patchResponse.status !== "COMMITTED" && patchResponse.errorMessage) {
      console.error(`[webhookHandler] Patch result (${patchResponse.status}):`, patchResponse.errorMessage);
    }
    if (commentsUrl) {
      const msg = formatWebhookPatchResultComment(patchResponse, patchPayload.commitMessage);
      await postGithubComment(commentsUrl, msg, githubToken);
    }
    return {
      mode: "worker",
      status: patchResponse.status === "COMMITTED" ? "SUCCESS" : patchResponse.status === "PREFLIGHT_FAILED" ? "PREFLIGHT_FAILED" : "ERROR",
      commitSha: patchResponse.newHeadOid,
      errors: patchResponse.errors,
      message: patchResponse.errorMessage
    };
  } catch (err) {
    console.error("[webhookHandler] Execution exception:", err);
    const safeSummary = sanitizePublicErrorMessage(err);
    if (commentsUrl) {
      await postGithubComment(
        commentsUrl,
        formatWebhookErrorComment("\u{1F4A5} **Gemini Bridge Execution Exception:** ", err),
        githubToken
      );
    }
    return {
      mode: "worker",
      status: "ERROR",
      message: safeSummary,
      errors: [err]
    };
  }
}
async function handleGithubWebhookRequest(request, env, ctx) {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" }
    });
  }
  const rawBody = await request.text();
  const signatureHeader = request.headers.get("x-hub-signature-256");
  const secret = env.GITHUB_WEBHOOK_SECRET || "";
  if (!secret) {
    return new Response(
      JSON.stringify({
        success: false,
        error: "Unauthorized: GITHUB_WEBHOOK_SECRET not configured"
      }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );
  }
  const isValid = await verifyGithubWebhookSignature(rawBody, signatureHeader, secret);
  if (!isValid) {
    return new Response(
      JSON.stringify({
        success: false,
        error: "Unauthorized: Invalid GitHub webhook HMAC signature"
      }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );
  }
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ success: false, error: "Malformed JSON payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const commentText = typeof triggerEntity?.body === "string" ? triggerEntity.body : "";
  const hasGeminiMention = /@gemini\b/i.test(commentText);
  if (!hasGeminiMention) {
    return new Response(
      JSON.stringify({
        status: "IGNORED",
        message: "No @gemini trigger found in payload"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  const action = payload.action;
  if (action && action !== "created" && action !== "opened") {
    return new Response(
      JSON.stringify({
        status: "IGNORED",
        message: "Webhook action not eligible for processing"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  const authorAssociation = typeof triggerEntity?.author_association === "string" ? triggerEntity.author_association : "";
  const allowed = ["OWNER", "MEMBER", "COLLABORATOR"];
  if (!authorAssociation || !allowed.includes(authorAssociation)) {
    return new Response(
      JSON.stringify({
        status: "IGNORED",
        message: "Unauthorized sender association"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  const workflowPromise = executeWorkerWorkflow(payload, env).catch((err) => {
    console.error("[webhookHandler] Background workflow unhandled error:", err);
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(workflowPromise);
  }
  return new Response(
    JSON.stringify({
      status: "ACCEPTED",
      message: "Webhook received, signature verified, and execution scheduled."
    }),
    { status: 202, headers: { "Content-Type": "application/json" } }
  );
}

// shared/version.ts
var BRIDGE_VERSION = "3.5.6";

// packages/edge-worker/src/index.ts
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-bridge-secret",
  "Access-Control-Max-Age": "86400"
};
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json"
    }
  });
}
function errorResponse(message, status = 400, details) {
  return jsonResponse(
    {
      success: false,
      error: message,
      ...details ? { details } : {}
    },
    status
  );
}
function resolveSecret(env) {
  return env.WORKER_SECRET || env.BRIDGE_SECRET || "";
}
function resolveGithubToken(env) {
  return env.GITHUB_PAT || env.GITHUB_TOKEN || "";
}
function constantTimeEqual(provided, secret) {
  const enc = new TextEncoder();
  const providedBytes = enc.encode(provided);
  const secretBytes = enc.encode(secret);
  if (secretBytes.length === 0) {
    return false;
  }
  let diff = providedBytes.length ^ secretBytes.length;
  for (let i = 0; i < secretBytes.length; i++) {
    const pByte = i < providedBytes.length ? providedBytes[i] : 0;
    diff |= pByte ^ secretBytes[i];
  }
  return diff === 0;
}
function verifyAuth(request, env) {
  const secret = resolveSecret(env);
  if (!secret) {
    return false;
  }
  const customHeader = request.headers.get("x-bridge-secret");
  if (customHeader && constantTimeEqual(customHeader, secret)) {
    return true;
  }
  const authHeader = request.headers.get("Authorization");
  if (authHeader) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token && constantTimeEqual(token, secret)) {
      return true;
    }
  }
  return false;
}
var index_default = {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      });
    }
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return jsonResponse({
        status: "ok",
        service: "gemini-git-bridge",
        version: BRIDGE_VERSION,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        hasBridgeSecret: Boolean(resolveSecret(env)),
        hasGithubToken: Boolean(resolveGithubToken(env))
      });
    }
    if (path === "/api/webhook/github") {
      return handleGithubWebhookRequest(request, env, ctx);
    }
    if (!verifyAuth(request, env)) {
      return errorResponse(
        "Unauthorized: Invalid or missing WORKER_SECRET / BRIDGE_SECRET in Authorization or x-bridge-secret header",
        401
      );
    }
    const githubToken = resolveGithubToken(env);
    if (!githubToken) {
      return errorResponse(
        "Server configuration error: GITHUB_PAT / GITHUB_TOKEN secret is not set in Worker environment.",
        500
      );
    }
    try {
      if (request.method === "POST" && (path === "/push" || path === "/commit" || path === "/api/commit" || path === "/")) {
        const body = await request.json().catch(() => {
          throw new ClientValidationError("Malformed JSON payload");
        });
        const commitRes = await handleCommitRequest(body, githubToken);
        return jsonResponse(commitRes.body, commitRes.httpStatus);
      }
      if (request.method === "POST" && path === "/api/mix") {
        const body = await request.json().catch(() => {
          throw new Error("Malformed JSON payload");
        });
        const mixResult = await handleMixRequest(body, githubToken);
        return jsonResponse(mixResult, mixResult.status === "OK" ? 200 : 400);
      }
      if (request.method === "POST" && path === "/api/patch") {
        const body = await request.json().catch(() => {
          throw new Error("Malformed JSON payload");
        });
        const patchResult = await handlePatchRequest(body, githubToken);
        return jsonResponse(patchResult, patchResult.status === "ERROR" ? 400 : 200);
      }
      if (request.method === "POST" && path === "/api/merge") {
        const body = await request.json().catch(() => {
          throw new ClientValidationError("Malformed JSON payload");
        });
        const mergeResult = await handleMergeRequest(body, githubToken);
        return jsonResponse(mergeResult, mergeResult.status === "ERROR" ? 400 : 200);
      }
      if (request.method === "POST" && path === "/api/history") {
        const body = await request.json().catch(() => {
          throw new ClientValidationError("Malformed JSON payload");
        });
        const historyResult = await handleHistoryRequest(body, githubToken);
        return jsonResponse(historyResult, historyResult.status === "ERROR" ? 400 : 200);
      }
      if (request.method === "POST" && path === "/api/release-status") {
        const body = await request.json().catch(() => {
          throw new ClientValidationError("Malformed JSON payload");
        });
        const releaseResult = await handleReleaseStatusRequest(body, githubToken, BRIDGE_VERSION);
        return jsonResponse(releaseResult, releaseResult.status === "ERROR" ? 400 : 200);
      }
      if (request.method === "POST" && path === "/api/ci-checks") {
        const body = await request.json().catch(() => {
          throw new ClientValidationError("Malformed JSON payload");
        });
        const ciResult = await handleCiChecksRequest(body, githubToken);
        return jsonResponse(ciResult, ciResult.status === "ERROR" ? 400 : 200);
      }
      if (request.method === "POST" && path === "/graphql") {
        const body = await request.json().catch(() => {
          throw new Error("Malformed JSON payload");
        });
        if (!body.query) {
          return errorResponse('Missing required field: "query" in GraphQL request.');
        }
        const result = await executeGraphQL(body.query, body.variables || {}, githubToken);
        return jsonResponse({ success: true, data: result });
      }
      return errorResponse(`Endpoint not found: ${request.method} ${path}`, 404);
    } catch (err) {
      if (err instanceof ClientValidationError) {
        return errorResponse(err.message, 400);
      }
      if (err instanceof UpstreamRequestError) {
        return errorResponse(err.message, err.httpStatus, {
          errorCode: err.errorCode,
          retryable: err.retryable
        });
      }
      const classified = classifyGitHubError(err);
      console.error("Request processing error:", err);
      return errorResponse(classified.message || "Internal server error", 500, {
        errorCode: classified.code,
        retryable: classified.retryable
      });
    }
  }
};
export {
  index_default as default,
  errorResponse,
  jsonResponse,
  resolveGithubToken,
  resolveSecret,
  verifyAuth
};
