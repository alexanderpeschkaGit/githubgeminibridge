/**
 * Strict CORS allowlist for the Cloudflare Edge Worker.
 * Pure Web APIs only — zero Node.js imports.
 */

import type { WorkerEnv } from '../types';

const STATIC_ALLOWED_ORIGINS = new Set<string>([
  'https://gemini.google.com',
  'https://aistudio.google.com',
]);

const LOCAL_DEV_ORIGIN_PATTERN = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

const BASE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-bridge-secret',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
};

function parseExtraAllowedOrigins(raw?: string): Set<string> {
  const extras = new Set<string>();
  if (!raw || typeof raw !== 'string') return extras;
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === trimmed) {
        extras.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return extras;
}

export function isAllowedOrigin(origin: string | null | undefined, env?: Partial<WorkerEnv>): boolean {
  if (!origin || typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed === '*') return false;
  if (STATIC_ALLOWED_ORIGINS.has(trimmed)) return true;
  if (LOCAL_DEV_ORIGIN_PATTERN.test(trimmed)) return true;
  return parseExtraAllowedOrigins(env?.ALLOWED_ORIGINS).has(trimmed);
}

export function resolveCorsHeaders(request: Request, env?: Partial<WorkerEnv>): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (origin && isAllowedOrigin(origin, env)) {
    return {
      ...BASE_CORS_HEADERS,
      'Access-Control-Allow-Origin': origin.trim(),
    };
  }
  return { ...BASE_CORS_HEADERS };
}

export function handleCorsPreflight(request: Request, env?: Partial<WorkerEnv>): Response {
  const origin = request.headers.get('Origin');
  if (origin && !isAllowedOrigin(origin, env)) {
    return new Response(null, {
      status: 403,
      headers: { Vary: 'Origin' },
    });
  }
  return new Response(null, {
    status: 204,
    headers: resolveCorsHeaders(request, env),
  });
}
