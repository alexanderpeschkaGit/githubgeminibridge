import { DEFAULT_GEMINI_MODEL } from '../types';
import type { HybridWorkerEnv, HybridTaskResult, GitHubWebhookPayload, GeminiPatchPayload } from '../types';
import { handleMixRequest } from './mixer';
import { handlePatchRequest } from './patcher';
import { parseV2PatchPayloadFromCode, extractJsonFromResponse } from '../../../../shared/patchPayloadParser';
import {
  formatWebhookErrorComment,
  formatWebhookPatchResultComment,
  isSafeGithubCommentsUrl,
  resolveSafeGithubCommentsUrl,
  resolveWebhookTargetBranch,
  sanitizePublicErrorMessage,
} from './webhookFormat';

export {
  isSafeGithubCommentsUrl,
  resolveSafeGithubCommentsUrl,
  resolveWebhookTargetBranch,
  sanitizePublicErrorMessage,
};

/**
 * Computes an HMAC-SHA256 signature in GitHub format ("sha256=<hex>").
 * Uses pure Web Crypto API (SubtleCrypto).
 */
export async function computeGithubWebhookSignature(rawBody: string | ArrayBuffer, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const key = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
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
  secret: string,
): Promise<boolean> {
  if (!signatureHeader || !secret || !signatureHeader.startsWith('sha256=')) {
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
  const key = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);

  const data = typeof rawBody === 'string' ? enc.encode(rawBody) : new Uint8Array(rawBody);
  return await crypto.subtle.verify('HMAC', key, sigBytes, data);
}

/**
 * Helper to post feedback comments back to GitHub PR/Issue.
 */
export async function postGithubComment(commentsUrl: string, body: string, token: string): Promise<boolean> {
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
        'User-Agent': 'gemini-git-bridge/3.1',
      },
      body: JSON.stringify({ body }),
    });
    return res.ok;
  } catch {
    return false;
  }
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
export function resolveWebhookTriggerEntity(payload: GitHubWebhookPayload): WebhookTriggerEntity | undefined {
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
  env: HybridWorkerEnv,
): Promise<HybridTaskResult> {
  const repo = payload.repository?.full_name;
  if (!repo) {
    return {
      mode: 'worker',
      status: 'ERROR',
      message: 'Missing repository in payload',
    };
  }

  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const rawComment = typeof triggerEntity?.body === 'string' ? triggerEntity.body : '';

  // Strip @gemini mention
  const prompt = rawComment.replace(/@gemini\b/gi, '').trim();
  if (!prompt) {
    return {
      mode: 'worker',
      status: 'ERROR',
      message: 'No instruction prompt found after @gemini mention',
    };
  }

  const githubToken = env.GITHUB_PAT || env.GITHUB_TOKEN;
  if (!githubToken) {
    return {
      mode: 'worker',
      status: 'ERROR',
      message: 'GITHUB_PAT / GITHUB_TOKEN not configured in Worker environment',
    };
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
  const model = rawModel || DEFAULT_GEMINI_MODEL;

  try {
    const branchResolution = await resolveWebhookTargetBranch(payload, repo, githubToken);
    if (!branchResolution.ok) {
      const safeErr = sanitizePublicErrorMessage(branchResolution.errorMessage);
      if (commentsUrl) {
        await postGithubComment(
          commentsUrl,
          formatWebhookErrorComment('❌ **Gemini Bridge Error:** ', branchResolution.errorMessage),
          githubToken,
        );
      }
      return { mode: 'worker', status: 'ERROR', message: safeErr };
    }
    const branch = branchResolution.branch;

    // 1. Repo Mix
    const mixResult = await handleMixRequest({ repo, branch }, githubToken);
    if (mixResult.status !== 'OK') {
      const rawErr = mixResult.errorMessage || 'Failed to assemble repository context';
      console.error('[webhookHandler] Repo mix failed:', rawErr);
      const safeErr = sanitizePublicErrorMessage(rawErr);
      if (commentsUrl) {
        await postGithubComment(
          commentsUrl,
          formatWebhookErrorComment('❌ **Gemini Bridge Error:** Failed to mix repository context: ', rawErr),
          githubToken,
        );
      }
      return { mode: 'worker', status: 'ERROR', message: safeErr };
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
        : mixResult.xmlContent || '';

    const userQuery = `Task Instruction:\n${prompt}\n\nRepository Context:\n${contextText}`;

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiApiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: `${systemPrompt}\n\n${userQuery}` }],
            },
          ],
        }),
      },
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
        payload: patchPayload,
      },
      githubToken,
    );

    if (patchResponse.status !== 'COMMITTED' && patchResponse.errorMessage) {
      console.error(`[webhookHandler] Patch result (${patchResponse.status}):`, patchResponse.errorMessage);
    }

    // 4. Post Feedback Comment
    if (commentsUrl) {
      const msg = formatWebhookPatchResultComment(patchResponse, patchPayload.commitMessage);
      await postGithubComment(commentsUrl, msg, githubToken);
    }

    return {
      mode: 'worker',
      status:
        patchResponse.status === 'COMMITTED'
          ? 'SUCCESS'
          : patchResponse.status === 'PREFLIGHT_FAILED'
            ? 'PREFLIGHT_FAILED'
            : 'ERROR',
      commitSha: patchResponse.newHeadOid,
      errors: patchResponse.errors,
      message: patchResponse.errorMessage,
    };
  } catch (err: any) {
    console.error('[webhookHandler] Execution exception:', err);
    const safeSummary = sanitizePublicErrorMessage(err);
    if (commentsUrl) {
      await postGithubComment(
        commentsUrl,
        formatWebhookErrorComment('💥 **Gemini Bridge Execution Exception:** ', err),
        githubToken,
      );
    }
    return {
      mode: 'worker',
      status: 'ERROR',
      message: safeSummary,
      errors: [err],
    };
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
  ctx?: { waitUntil: (p: Promise<any>) => void },
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const rawBody = await request.text();
  const signatureHeader = request.headers.get('x-hub-signature-256');
  const secret = env.GITHUB_WEBHOOK_SECRET || '';
  if (!secret) {
    return new Response(
      JSON.stringify({
        success: false,
        error: 'Unauthorized: GITHUB_WEBHOOK_SECRET not configured',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const isValid = await verifyGithubWebhookSignature(rawBody, signatureHeader, secret);
  if (!isValid) {
    return new Response(
      JSON.stringify({
        success: false,
        error: 'Unauthorized: Invalid GitHub webhook HMAC signature',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let payload: GitHubWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as GitHubWebhookPayload;
  } catch {
    return new Response(JSON.stringify({ success: false, error: 'Malformed JSON payload' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const triggerEntity = resolveWebhookTriggerEntity(payload);
  const commentText = typeof triggerEntity?.body === 'string' ? triggerEntity.body : '';

  const hasGeminiMention = /@gemini\b/i.test(commentText);
  if (!hasGeminiMention) {
    return new Response(
      JSON.stringify({
        status: 'IGNORED',
        message: 'No @gemini trigger found in payload',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const action = payload.action;
  if (action && action !== 'created' && action !== 'opened') {
    return new Response(
      JSON.stringify({
        status: 'IGNORED',
        message: 'Webhook action not eligible for processing',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const authorAssociation =
    typeof triggerEntity?.author_association === 'string' ? triggerEntity.author_association : '';
  const allowed = ['OWNER', 'MEMBER', 'COLLABORATOR'];
  if (!authorAssociation || !allowed.includes(authorAssociation)) {
    return new Response(
      JSON.stringify({
        status: 'IGNORED',
        message: 'Unauthorized sender association',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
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
      message: 'Webhook received, signature verified, and execution scheduled.',
    }),
    { status: 202, headers: { 'Content-Type': 'application/json' } },
  );
}
