import type {
  WorkerEnv,
  HybridWorkerEnv,
  CommitRequest,
  MixRequest,
  WorkerPatchRequest,
  WorkerMergeRequest,
  WorkerHistoryRequest,
  WorkerReleaseStatusRequest,
  WorkerCiChecksRequest,
  WorkerBranchHeadRequest,
} from './types';
import {
  handleCommitRequest,
  handlePatchRequest,
  ClientValidationError,
  UpstreamRequestError,
} from './modules/patcher';
import { handleMixRequest } from './modules/mixer';
import { handleMergeRequest } from './modules/merger';
import { handleHistoryRequest } from './modules/history';
import { handleReleaseStatusRequest } from './modules/releaseStatus';
import { handleCiChecksRequest } from './modules/ciChecks';
import { handleBranchHeadRequest, handleLegacyBranchHeadGraphqlRequest } from './modules/branchHead';
import { handleGithubWebhookRequest } from './modules/webhookHandler';
import { classifyGitHubError } from './utils/github';
import { resolveCorsHeaders, handleCorsPreflight } from './utils/cors';
import { BRIDGE_VERSION } from '../../../shared/version';

export function jsonResponse(
  data: any,
  status = 200,
  corsHeaders: Record<string, string> = { Vary: 'Origin' },
): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

export function errorResponse(
  message: string,
  status = 400,
  details?: any,
  corsHeaders: Record<string, string> = { Vary: 'Origin' },
): Response {
  return jsonResponse(
    {
      success: false,
      error: message,
      ...(details ? { details } : {}),
    },
    status,
    corsHeaders,
  );
}

export function resolveSecret(env: WorkerEnv): string {
  return env.WORKER_SECRET || env.BRIDGE_SECRET || '';
}

export function resolveGithubToken(env: WorkerEnv): string {
  return env.GITHUB_PAT || env.GITHUB_TOKEN || '';
}

function constantTimeEqual(provided: string, secret: string): boolean {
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

export function verifyAuth(request: Request, env: WorkerEnv): boolean {
  const secret = resolveSecret(env);
  if (!secret) {
    return false;
  }

  const customHeader = request.headers.get('x-bridge-secret');
  if (customHeader && constantTimeEqual(customHeader, secret)) {
    return true;
  }

  const authHeader = request.headers.get('Authorization');
  if (authHeader) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token && constantTimeEqual(token, secret)) {
      return true;
    }
  }

  return false;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: any): Promise<Response> {
    // 1. Handle CORS Preflight
    if (request.method === 'OPTIONS') {
      return handleCorsPreflight(request, env);
    }

    const corsHeaders = resolveCorsHeaders(request, env);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // 2. Health check endpoint (public)
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return jsonResponse(
        {
          status: 'ok',
          service: 'gemini-git-bridge',
          version: BRIDGE_VERSION,
          timestamp: new Date().toISOString(),
          hasBridgeSecret: Boolean(resolveSecret(env)),
          hasGithubToken: Boolean(resolveGithubToken(env)),
        },
        200,
        corsHeaders,
      );
    }

    // 2b. GitHub Webhook endpoint (authenticated via HMAC-SHA256 signature, not Bearer token)
    if (path === '/api/webhook/github') {
      return handleGithubWebhookRequest(request, env as HybridWorkerEnv, ctx);
    }

    // 3. Authenticate all protected endpoints
    if (!verifyAuth(request, env)) {
      return errorResponse(
        'Unauthorized: Invalid or missing WORKER_SECRET / BRIDGE_SECRET in Authorization or x-bridge-secret header',
        401,
        undefined,
        corsHeaders,
      );
    }

    const githubToken = resolveGithubToken(env);
    if (!githubToken) {
      return errorResponse(
        'Server configuration error: GITHUB_PAT / GITHUB_TOKEN secret is not set in Worker environment.',
        500,
        undefined,
        corsHeaders,
      );
    }

    try {
      // 4. V1 Commit / Push Relay Endpoint (Supports POST /push, /commit, /api/commit)
      if (
        request.method === 'POST' &&
        (path === '/push' || path === '/commit' || path === '/api/commit' || path === '/')
      ) {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as CommitRequest;

        const commitRes = await handleCommitRequest(body, githubToken);
        return jsonResponse(commitRes.body, commitRes.httpStatus, corsHeaders);
      }

      // 5. V2 Mix Engine Endpoint (Stage 1)
      if (request.method === 'POST' && path === '/api/mix') {
        const body = (await request.json().catch(() => {
          throw new Error('Malformed JSON payload');
        })) as MixRequest;

        const mixResult = await handleMixRequest(body, githubToken);
        return jsonResponse(mixResult, mixResult.status === 'OK' ? 200 : 400, corsHeaders);
      }

      // 6. V2 In-Memory Patcher Endpoint (Stage 2 & Stage 4)
      if (request.method === 'POST' && path === '/api/patch') {
        const body = (await request.json().catch(() => {
          throw new Error('Malformed JSON payload');
        })) as WorkerPatchRequest;

        const patchResult = await handlePatchRequest(body, githubToken);
        return jsonResponse(patchResult, patchResult.status === 'ERROR' ? 400 : 200, corsHeaders);
      }

      // 6b. V2 Squash & Merge Endpoint (Track 1)
      if (request.method === 'POST' && path === '/api/merge') {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as WorkerMergeRequest;

        const mergeResult = await handleMergeRequest(body, githubToken);
        return jsonResponse(mergeResult, mergeResult.status === 'ERROR' ? 400 : 200, corsHeaders);
      }

      // 6c. V2 Apply History Undo / Redo Endpoint
      if (request.method === 'POST' && path === '/api/history') {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as WorkerHistoryRequest;

        const historyResult = await handleHistoryRequest(body, githubToken);
        return jsonResponse(historyResult, historyResult.status === 'ERROR' ? 400 : 200, corsHeaders);
      }

      // 6d. V2 Self-Hosting Release & Deploy Status Endpoint
      if (request.method === 'POST' && path === '/api/release-status') {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as WorkerReleaseStatusRequest;

        const releaseResult = await handleReleaseStatusRequest(body, githubToken, BRIDGE_VERSION);
        return jsonResponse(releaseResult, releaseResult.status === 'ERROR' ? 400 : 200, corsHeaders);
      }

      // 6e. V2 Configurable GitHub Actions Quality Checks Endpoint
      if (request.method === 'POST' && path === '/api/ci-checks') {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as WorkerCiChecksRequest;

        const ciResult = await handleCiChecksRequest(body, githubToken);
        return jsonResponse(ciResult, ciResult.status === 'ERROR' ? 400 : 200, corsHeaders);
      }

      // 7. V2 Read-Only Branch Head Lookup Endpoint (replaces removed open POST /graphql proxy)
      if (request.method === 'POST' && path === '/api/branch-head') {
        const body = (await request.json().catch(() => {
          throw new ClientValidationError('Malformed JSON payload');
        })) as WorkerBranchHeadRequest;

        const headResult = await handleBranchHeadRequest(body, githubToken);
        return jsonResponse(headResult, headResult.status === 'OK' ? 200 : 400, corsHeaders);
      }

      // 7b. Bounded 1-cycle compatibility shim for stale HUD BranchHead queries only
      // (all other queries/mutations/shapes return 404 with zero upstream GitHub calls)
      if (request.method === 'POST' && path === '/graphql') {
        const body = await request.json().catch(() => null);
        const shimResult = await handleLegacyBranchHeadGraphqlRequest(body, githubToken);
        if (shimResult) {
          return jsonResponse(shimResult.body, shimResult.status, corsHeaders);
        }
        return errorResponse(`Endpoint not found: ${request.method} ${path}`, 404, undefined, corsHeaders);
      }

      return errorResponse(`Endpoint not found: ${request.method} ${path}`, 404, undefined, corsHeaders);
    } catch (err: any) {
      if (err instanceof ClientValidationError) {
        return errorResponse(err.message, 400, undefined, corsHeaders);
      }
      if (err instanceof UpstreamRequestError) {
        return errorResponse(
          err.message,
          err.httpStatus,
          {
            errorCode: err.errorCode,
            retryable: err.retryable,
          },
          corsHeaders,
        );
      }
      const classified = classifyGitHubError(err);
      console.error('Request processing error:', err);
      return errorResponse(
        classified.message || 'Internal server error',
        500,
        {
          errorCode: classified.code,
          retryable: classified.retryable,
        },
        corsHeaders,
      );
    }
  },
};
