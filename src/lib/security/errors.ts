/**
 * Centralized error sanitization for API routes.
 *
 * SECURITY: Never expose raw error messages, stack traces, or internal file
 * paths to HTTP clients. Log full details server-side only.
 */

import { buildProblemDetails, ProblemCode } from '../agent/problemDetails';

/** Generic messages returned to clients for each HTTP status bucket. */
const CLIENT_MESSAGES: Record<number, string> = {
  400: 'Bad request. Please check your input and try again.',
  401: 'Authentication required.',
  403: 'You do not have permission to perform this action.',
  404: 'The requested resource was not found.',
  429: 'Too many requests. Please slow down.',
  500: 'An internal server error occurred. Please try again later.',
};

const STATUS_PROBLEM_META: Record<
  number,
  { code: ProblemCode; title: string; resolution: string }
> = {
  400: {
    code: 'invalid_parameter',
    title: 'Bad Request',
    resolution: 'Validate request parameters against GET /openapi.json and retry.',
  },
  401: {
    code: 'unauthorized',
    title: 'Unauthorized',
    resolution: 'Obtain a session JWT via GET /api/auth/session and send Authorization: Bearer <token>.',
  },
  403: {
    code: 'forbidden',
    title: 'Forbidden',
    resolution: 'Use the same session token that created the job or send same-origin requests.',
  },
  404: {
    code: 'api_route_not_found',
    title: 'Not Found',
    resolution: 'Verify the requested resource or endpoint against GET /openapi.json.',
  },
  429: {
    code: 'rate_limit_exceeded',
    title: 'Too Many Requests',
    resolution: 'Honor the Retry-After response header before retrying.',
  },
  500: {
    code: 'internal_error',
    title: 'Internal Server Error',
    resolution: 'Retry the request shortly or check GET /api/health for service status.',
  },
};

/**
 * Logs the full error server-side and returns a sanitized, client-safe
 * error message alongside RFC 9457 Problem Details fields.
 */
export function sanitizeError(
  err: unknown,
  context: string,
  status: number = 500
): {
  error: string;
  status: number;
  code: ProblemCode;
  title: string;
  detail: string;
  resolution: string;
  type: string;
  documentation_url: string;
} {
  // Log full details server-side (never reaches the client)
  if (process.env.NODE_ENV !== 'test') {
    console.error(`[${context}] Error (${status}):`, err);
  }

  // eslint-disable-next-line security/detect-object-injection
  const message = CLIENT_MESSAGES[status] ?? CLIENT_MESSAGES[500];
  // eslint-disable-next-line security/detect-object-injection
  const meta = STATUS_PROBLEM_META[status] ?? STATUS_PROBLEM_META[500];
  const problem = buildProblemDetails({
    status,
    code: meta.code,
    title: meta.title,
    detail: message,
    resolution: meta.resolution,
    instance: context,
    error: message,
  });

  return {
    error: message,
    status,
    code: problem.code,
    title: problem.title,
    detail: problem.detail,
    resolution: problem.resolution,
    type: problem.type,
    documentation_url: problem.documentation_url,
  };
}

const KNOWN_SAFE_SSE_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    'YOUTUBE_BOT_CHECK',
    'YouTube blocked automated download from this shared cloud IP (bot verification required). Run Celestial Media Hub locally via Desktop App.',
  ],
  [
    'MEDIA_UNAVAILABLE',
    'This video is private, deleted, copyright-restricted, or unavailable in the server region.',
  ],
  [
    'AGE_RESTRICTED',
    'This video requires account sign-in or age verification and cannot be fetched anonymously.',
  ],
  [
    'UPSTREAM_TIMEOUT',
    'Media extraction timed out on the cloud server. Try audio-only, lower resolution, or run locally via Desktop App.',
  ],
  [
    'YOUTUBE_RATE_LIMIT',
    'YouTube temporarily rate-limited this server IP (HTTP 429). Please wait a few minutes or run locally via Desktop App.',
  ],
  [
    'FORMAT_UNAVAILABLE',
    'The requested format or resolution is not available for this link. Try another format or quality option.',
  ],
  [
    'POSTPROCESS_FAILED',
    'Media downloaded, but FFmpeg post-processing failed during conversion or muxing.',
  ],
  [
    'MEMORY_LIMIT_EXCEEDED',
    'Cloud container exceeded its 512 MB memory limit while solving the stream. Run Celestial Media Hub locally via Desktop App for unrestricted downloads.',
  ],
  [
    'ENCODE_MEMORY_GUARD',
    'Encoding stopped safely at 90% of the 512 MB cloud memory limit so the server stays online. Switch Codec to H.264 or Resolution to 720p, or run Celestial Media Hub locally.',
  ],
  [
    'YOUTUBE_EXTRACTOR_FAILED',
    'YouTube blocked or rejected extraction from this shared cloud IP. Run Celestial Media Hub locally via Desktop App (or try another link).',
  ],
  [
    'NETWORK_ERROR',
    'Upstream extractor blocked or failed (HTTP 403 / connection error). Try again or run locally via Desktop App.',
  ],
  [
    'WORKLOAD_EXCEEDS_CLOUD_LIMIT',
    'This task exceeds the 512 MB free cloud container limit (file size, duration, or batch count). Try audio-only / lower resolution / fewer items, or run Celestial Media Hub locally for unrestricted multi-hour 4K processing.',
  ],
  [
    'SERVER_BUSY_LOW_MEMORY',
    'Cloud server is currently at memory capacity processing another task. Please wait 30 seconds and retry, or run Celestial Media Hub locally.',
  ],
  [
    'LIVESTREAM_UNSUPPORTED',
    'Active live streams cannot be downloaded directly until the stream finishes. Try a completed video upload.',
  ],
  [
    'FILENAME_TOO_LONG',
    'Target media title exceeded filesystem path limits. Please retry.',
  ],
]);

/**
 * Classifies known public upstream failure reasons into allowlisted static client
 * messages without ever exposing raw error strings, paths, or stack traces.
 */
export function resolveSafeSseMessage(err: unknown): string | undefined {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!raw) return undefined;
  for (const [code, safeMessage] of Array.from(KNOWN_SAFE_SSE_MESSAGES.entries())) {
    if (raw.includes(`[SAFE:${code}]`)) {
      return safeMessage;
    }
  }
  return undefined;
}

/**
 * Returns a sanitized SSE error payload string.
 * Use inside ReadableStream error handlers to avoid leaking internal details.
 *
 * @param err     The caught error.
 * @param context A short label for server-side logging.
 */
export function sanitizeSseError(err: unknown, context: string): string {
  console.error(`[${context}] SSE Error:`, err);
  const safeMessage = resolveSafeSseMessage(err) ?? 'Processing failed. Please try again.';
  return `data: ${JSON.stringify({ error: safeMessage })}\n\n`;
}
