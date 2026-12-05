import type {
  HybridWorkerEnv,
  HybridTaskResult,
  GitHubWebhookPayload,
  GeminiPatchPayload
} from '../types';
import { handleMixRequest } from './mixer';
import { handlePatchRequest } from './patcher';
import { parseV2PatchPayloadFromCode, extractJsonFromResponse } from '../../../../shared/patchPayloadParser';

/**
 * Computes an HMAC-SHA256 signature in GitHub format ("sha256=<hex>").
 * Uses pure Web Crypto API (SubtleCrypto).
 */
export async function computeGithubWebhookSignature(
  rawBody: string | ArrayBuffer,
  secret: string
): Promise<string> {
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const key = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = typeof rawBody === 'string' ? enc.encode(rawBody) : new Uint8Array(rawBody);
  const signature = await crypto.subtle.sign('HMAC', key, data);
  const hex = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

/**
 * Verifies GitHub x-hub-signature-256 header using Web Crypto API.
 * Guarantees constant-time comparison via crypto.subtle.verify.
 */
export async function verifyGithubWebhookSignature(
  rawBody: string | ArrayBuffer,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  if (!signatureHeader || !secret) {
    return false;
  }
  if (!signatureHeader.startsWith('sha256=')) {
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
  const key = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const data = typeof rawBody === 'string' ? enc.encode(rawBody) : new Uint8Array(rawBody);
  return await crypto.subtle.verify('HMAC', key, sigBytes, data);
}

const GITHUB_COMMENTS_PATH_RE = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\/comments$/;

/**
 * Validates that a GitHub comments URL targets https://api.github.com and
 * matches /repos/<owner>/<repo>/issues/<number>/comments with no embedded credentials or query/hash.
 */
export function isSafeGithubCommentsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.origin === 'https://api.github.com' &&
      parsed.username === '' &&
      parsed.password === '' &&
      GITHUB_COMMENTS_PATH_RE.test(parsed.pathname) &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

/**
 * Resolves and validates the webhook comments_url against https://api.github.com and repoFullName.
 */
export function resolveSafeGithubCommentsUrl(
  payload: GitHubWebhookPayload,
  repoFullName: string
): string | null {
  const candidate = payload.issue?.comments_url || payload.pull_request?.comments_url;
  if (!candidate || !isSafeGithubCommentsUrl(candidate)) {
    return null;
  }
  const parts = repoFullName.split('/');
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

/**
 * Helper to post feedback comments back to GitHub PR/Issue.
 */
export async function postGithubComment(
  commentsUrl: string,
  body: string,
  token: string
): Promise<boolean> {
  if (!isSafeGithubCommentsUrl(commentsUrl)) {
    console.warn('[webhookHandler] Refused to post GitHub comment to disallowed comments_url');
    return false;
  }
  try {
    const res = await fetch(commentsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'gemini-git-bridge/3.1'
      },
      body: JSON.stringify({ body })
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Sanitizes and caps upstream error messages before posting them to public GitHub comments.
 */
export function sanitizePublicErrorMessage(raw: unknown, maxChars = 240): string {
  const text = typeof raw === 'string'
    ? raw
    : raw instanceof Error
      ? raw.message
      : String(raw ?? '');
  const collapsed = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = collapsed
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pous]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  if (!redacted) {
    return 'Unknown error';
  }
  const limit = Math.max(1, Math.floor(maxChars));
  if (redacted.length <= limit) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/**
 * Parses Gemini response text and extracts JSON patch payload.
 */
export function extractPatchPayload(text: string): GeminiPatchPayload {
  const parsed = parseV2PatchPayloadFromCode(text);
  if (parsed) return parsed;
  return JSON.parse(extractJsonFromResponse(text)) as GeminiPatchPayload;
}

export interface WebhookTriggerEntity {
  body?: unknown;
  author_association?: unknown;
}

/**
 * Resolves the single triggering entity for a GitHub webhook event.
 * Reads comment, issue, and pull_request in strict precedence order so a comment
 * event never inherits body or author_association from its parent issue or PR.
 */
export function resolveWebhookTriggerEntity(
  payload: GitHubWebhookPayload
): WebhookTriggerEntity | undefined {
  const raw = payload as unknown as Record<string, unknown>;
  if (raw.comment && typeof raw.comment === 'object' && !Array.isArray(raw.comment)) {
    return raw.comment as WebhookTriggerEntity;
  }
  if (raw.issue && typeof raw.issue === 'object' && !Array.isArray(raw.issue)) {
    return raw.issue as WebhookTriggerEntity;
  }
  if (raw.pull_request && typeof raw.pull_request === 'object' && !Array.isArray(raw.pull_request)) {
    return raw.pull_request as WebhookTriggerEntity;
  }
  return undefined;
}

/**
 * Executes the full background worker workflow:
 * 1. Mixes repo context via handleMixRequest
 * 2. Asks Gemini REST API for GeminiPatchPayload
 * 3. Applies patches in-memory and commits via handlePatchRequest
 * 4. Posts result comment back to GitHub Issue or PR
 */
export async function executeWorkerWorkflow(
  payload: GitHubWebhookPayload,
  env: HybridWorkerEnv
): Promise<HybridTaskResult> {
  const repo = payload.repository?.full_name;
  if (!repo) {
    return { mode: 'worker', status: 'ERROR', message: 'Missing repository in payload' };
  }

  const branch =
    payload.pull_request?.head?.ref ||
    payload.repository?.default_branch ||
    'main';

  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const rawComment = typeof triggerEntity?.body === 'string' ? triggerEntity.body : '';

  // Strip @gemini mention
  const prompt = rawComment.replace(/@gemini\b/gi, '').trim();
  if (!prompt) {
    return { mode: 'worker', status: 'ERROR', message: 'No instruction prompt found after @gemini mention' };
  }

  const githubToken = env.GITHUB_PAT || env.GITHUB_TOKEN;
  if (!githubToken) {
    return { mode: 'worker', status: 'ERROR', message: 'GITHUB_PAT / GITHUB_TOKEN not configured in Worker environment' };
  }

  const commentsUrl = resolveSafeGithubCommentsUrl(payload, repo);

  const rawModel = (env.GEMINI_MODEL || '').trim();
  if (rawModel && !/^[a-zA-Z0-9._-]+$/.test(rawModel)) {
    const err = 'Invalid GEMINI_MODEL configuration';
    if (commentsUrl) {
      await postGithubComment(commentsUrl, `❌ **Gemini Bridge Error:** ${err}`, githubToken);
    }
    return { mode: 'worker', status: 'ERROR', message: err };
  }
  const model = rawModel || 'gemini-2.0-flash';

  try {
    // 1. Repo Mix
    const mixResult = await handleMixRequest({ repo, branch }, githubToken);
    if (mixResult.status !== 'OK') {
      const err = mixResult.errorMessage || 'Failed to assemble repository context';
      if (commentsUrl) {
        await postGithubComment(commentsUrl, `❌ **Gemini Bridge Error:** Failed to mix repository context: ${err}`, githubToken);
      }
      return { mode: 'worker', status: 'ERROR', message: err };
    }

    // 2. Query Gemini REST API
    const geminiApiKey = env.GEMINI_API_KEY;
    if (!geminiApiKey) {
      const err = 'GEMINI_API_KEY not configured in Worker environment';
      if (commentsUrl) {
        await postGithubComment(commentsUrl, `❌ **Gemini Bridge Error:** ${err}`, githubToken);
      }
      return { mode: 'worker', status: 'ERROR', message: err };
    }

    const systemPrompt = `You are an automated Git patch assistant.
Given a repository XML context and an issue prompt, return ONLY a valid JSON object strictly conforming to the GeminiPatchPayload schema.
Do NOT output markdown fences or additional text.`;

    const contextText =
      Array.isArray(mixResult.parts) && mixResult.parts.length > 0
        ? mixResult.parts.map((p: any) => p.xmlContent || '').join('\n\n')
        : (mixResult.xmlContent || '');

    const userQuery = `Task Instruction:\n${prompt}\n\nRepository Context:\n${contextText}`;

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: `${systemPrompt}\n\n${userQuery}` }]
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
        await postGithubComment(commentsUrl, `❌ **Gemini Bridge Error:** ${err}`, githubToken);
      }
      return { mode: 'worker', status: 'ERROR', message: err };
    }

    const geminiData: any = await geminiRes.json();
    const candidateText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const patchPayload = extractPatchPayload(candidateText);

    // 3. Apply Patch via Patcher Engine
    const patchResponse = await handlePatchRequest(
      {
        repo,
        branch,
        expectedHeadOid: mixResult.headOid,
        payload: patchPayload
      },
      githubToken
    );

    // 4. Post Feedback Comment
    if (commentsUrl) {
      if (patchResponse.status === 'COMMITTED') {
        const msg = `✅ **Gemini Bridge applied patch successfully!**\n\n- Commit: \`${patchResponse.newHeadOid}\`\n- Headline: ${patchPayload.commitMessage}`;
        await postGithubComment(commentsUrl, msg, githubToken);
      } else if (patchResponse.status === 'PREFLIGHT_FAILED') {
        const errorList = (patchResponse.errors || [])
          .map((e) => `- [${e.stage}] \`${e.file}:${e.line || 1}\` ${e.message}`)
          .join('\n');
        const msg = `❌ **Gemini Bridge Preflight Linter Failed:**\n\n${errorList}`;
        await postGithubComment(commentsUrl, msg, githubToken);
      } else {
        const msg = `⚠️ **Gemini Bridge Patch Result:** ${patchResponse.status}\n${patchResponse.errorMessage || ''}`;
        await postGithubComment(commentsUrl, msg, githubToken);
      }
    }

    return {
      mode: 'worker',
      status: patchResponse.status === 'COMMITTED' ? 'SUCCESS' : (patchResponse.status === 'PREFLIGHT_FAILED' ? 'PREFLIGHT_FAILED' : 'ERROR'),
      commitSha: patchResponse.newHeadOid,
      errors: patchResponse.errors,
      message: patchResponse.errorMessage
    };
  } catch (err: any) {
    console.error('[webhookHandler] Execution exception:', err);
    const safeSummary = sanitizePublicErrorMessage(err);
    if (commentsUrl) {
      await postGithubComment(commentsUrl, `💥 **Gemini Bridge Execution Exception:** ${safeSummary}`, githubToken);
    }
    return { mode: 'worker', status: 'ERROR', message: safeSummary, errors: [err] };
  }
}

/**
 * Route handler for POST /api/webhook/github.
 * Verifies HMAC signature, validates @gemini trigger, responds with 202 immediately,
 * and schedules background execution via ctx.waitUntil.
 */
export async function handleGithubWebhookRequest(
  request: Request,
  env: HybridWorkerEnv,
  ctx?: { waitUntil: (p: Promise<any>) => void }
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const rawBody = await request.text();
  const signatureHeader = request.headers.get('x-hub-signature-256');
  const secret = env.GITHUB_WEBHOOK_SECRET || '';
  if (!secret) {
    return new Response(
      JSON.stringify({ success: false, error: 'Unauthorized: GITHUB_WEBHOOK_SECRET not configured' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const isValid = await verifyGithubWebhookSignature(rawBody, signatureHeader, secret);
  if (!isValid) {
    return new Response(
      JSON.stringify({ success: false, error: 'Unauthorized: Invalid GitHub webhook HMAC signature' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  let payload: GitHubWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as GitHubWebhookPayload;
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: 'Malformed JSON payload' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const commentText = typeof triggerEntity?.body === 'string' ? triggerEntity.body : '';

  const hasGeminiMention = /@gemini\b/i.test(commentText);
  if (!hasGeminiMention) {
    return new Response(
      JSON.stringify({ status: 'IGNORED', message: 'No @gemini trigger found in payload' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const action = payload.action;
  if (action && action !== 'created' && action !== 'opened') {
    return new Response(
      JSON.stringify({ status: 'IGNORED', message: 'Webhook action not eligible for processing' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const authorAssociation =
    typeof triggerEntity?.author_association === 'string' ? triggerEntity.author_association : '';
  const allowed = ['OWNER', 'MEMBER', 'COLLABORATOR'];
  if (!authorAssociation || !allowed.includes(authorAssociation)) {
    return new Response(
      JSON.stringify({ status: 'IGNORED', message: 'Unauthorized sender association' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  // P1: Respond immediately with 202 Accepted to prevent GitHub 10s webhook timeout.
  // Execution runs in background via ctx.waitUntil.
  const workflowPromise = executeWorkerWorkflow(payload, env).catch((err) => {
    console.error('[webhookHandler] Background workflow unhandled error:', err);
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(workflowPromise);
  }

  return new Response(
    JSON.stringify({
      status: 'ACCEPTED',
      message: 'Webhook received, signature verified, and execution scheduled.'
    }),
    { status: 202, headers: { 'Content-Type': 'application/json' } }
  );
}
