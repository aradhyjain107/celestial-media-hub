import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from './auth';
import { checkRateLimit, classifyRouteGroup, RATE_LIMIT_GROUPS } from './ratelimit';
import { problemJsonResponse } from '../agent/problemDetails';

export const ALLOWED_UPLOAD_CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-API-Key',
  'X-Admission-Ticket',
  'X-File-Name',
  'X-Video-Codec',
  'X-Video-Crf',
  'X-Video-Preset',
  'X-Resolution',
  'X-Audio-Bitrate',
  'X-Audio-Format',
  'X-Image-Quality',
  'X-Image-Format',
  'X-Max-Dimension',
  'X-Hardware-Accel',
  'X-Output-Format',
  'X-Preset',
  'X-Speed',
  'X-Strip-Audio',
  'X-Strip-Metadata',
  'X-Gif-Fps',
  'X-Gif-Palette',
  'X-Mute-Mode',
  'X-Trim-Mode',
  'X-Start-Time',
  'X-End-Time',
  'X-Fade-In',
  'X-Fade-Out',
].join(', ');

function getClientIp(req: NextRequest): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((part) => part.trim()).filter(Boolean);
    if (hops.length > 0) {
      return hops[hops.length - 1];
    }
  }

  return req.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function isValidHostHeader(raw: string): boolean {
  const parts = raw.split(':');
  if (parts.length > 2) return false;
  const host = parts[0];
  const port = parts[1];
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) return false;
  if (port !== undefined && !/^\d{1,5}$/.test(port)) return false;
  return true;
}

function resolveRequestOrigin(req: NextRequest): string {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const hostHeader = forwardedHost || req.headers.get('host')?.trim();
  if (hostHeader && isValidHostHeader(hostHeader)) {
    const hostnameOnly = hostHeader.split(':')[0]?.toLowerCase() ?? '';
    const isLocal = hostnameOnly === 'localhost' || hostnameOnly === '127.0.0.1';
    const proto =
      forwardedProto === 'http' || forwardedProto === 'https'
        ? forwardedProto
        : isLocal
          ? 'http'
          : 'https';
    return `${proto}://${hostHeader}`;
  }
  return req.nextUrl?.origin || 'http://localhost';
}

/**
 * Node-runtime security guard for binary media upload routes excluded from Next.js
 * Edge Middleware `config.matcher` to eliminate 2x RAM `cloneBodyStream()` buffering.
 */
export function enforceUploadRouteSecurity(
  req: NextRequest,
  pathnameOverride?: string
): NextResponse | null {
  if (
    Boolean(process.env.VITEST) &&
    !(globalThis as Record<string, unknown>).__FORCE_ROUTE_SECURITY_IN_TEST
  ) {
    return null;
  }

  const pathname = pathnameOverride || req.nextUrl?.pathname || '/api/upload';
  const rawHost =
    req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    req.headers.get('host')?.trim() ||
    '';

  if (rawHost && !isValidHostHeader(rawHost)) {
    return problemJsonResponse({
      status: 400,
      code: 'invalid_parameter',
      title: 'Invalid Host header',
      error: 'Invalid Host header',
      detail: 'The request Host header failed syntactic validation.',
      resolution: 'Send a valid hostname or host:port in the Host header.',
      instance: pathname,
    });
  }

  const origin = req.headers.get('origin');
  const configuredOrigin = (
    process.env.ALLOWED_ORIGIN?.trim() ||
    process.env.RENDER_EXTERNAL_URL?.trim() ||
    ''
  ).replace(/\/+$/, '');
  const allowedOrigin = configuredOrigin || resolveRequestOrigin(req);

  if (req.method === 'OPTIONS') {
    if (origin && origin !== allowedOrigin) {
      return problemJsonResponse({
        status: 403,
        code: 'cors_origin_forbidden',
        title: 'CORS policy violation: Origin not allowed',
        error: 'CORS policy violation: Origin not allowed',
        detail: 'The request Origin header is not permitted for protected media processing endpoints.',
        resolution: 'Send requests from the same origin or call public endpoints (/api, /api/v1/tools, /api/health, /mcp).',
        instance: pathname,
      });
    }

    return new NextResponse(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': ALLOWED_UPLOAD_CORS_HEADERS,
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
      },
    });
  }

  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site' && !(origin && origin === allowedOrigin)) {
    return problemJsonResponse(
      {
        status: 403,
        code: 'cross_site_request_forbidden',
        title: 'Forbidden cross-site API request',
        error: 'Forbidden cross-site API request',
        detail: 'Cross-site requests to protected media processing endpoints are blocked by Fetch Metadata policy.',
        resolution: 'Issue requests from the same origin or use public read-only endpoints (/api/v1/tools, /openapi.json, /mcp).',
        instance: pathname,
      },
      { Vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site' }
    );
  }

  const clientIp = getClientIp(req);
  const routeGroup = classifyRouteGroup(pathname);
  const session = verifyAuth(req);

  const monitoringSecret = process.env.MONITORING_SECRET?.trim();
  const isInternalMonitoring =
    Boolean(monitoringSecret) &&
    req.headers.get('x-monitoring-secret') === monitoringSecret;

  if (!isInternalMonitoring) {
    const ipCeiling = checkRateLimit(`${clientIp}:ip-ceiling`, { limit: 600, windowMs: 60_000 });
    if (!ipCeiling.allowed) {
      return problemJsonResponse(
        {
          status: 429,
          code: 'rate_limit_exceeded',
          title: 'Too Many Requests',
          error: 'Too Many Requests',
          detail: `IP rate limit ceiling exceeded. Please wait ${ipCeiling.retryAfter ?? 60} second(s) before retrying.`,
          resolution: 'Wait for Retry-After seconds before retrying.',
          instance: pathname,
        },
        {
          'Retry-After': String(ipCeiling.retryAfter ?? 60),
          'X-RateLimit-Limit': '600',
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(ipCeiling.resetAt),
        }
      );
    }
  }

  const rateLimitKey = isInternalMonitoring
    ? `internal-monitoring:${routeGroup}`
    : session
      ? `${clientIp}:${session.userId}:${routeGroup}`
      : `${clientIp}:${routeGroup}`;

  const rateLimitConfig = isInternalMonitoring
    ? { limit: 1000, windowMs: 60_000 }
    : (Object.entries(RATE_LIMIT_GROUPS).find(([group]) => group === routeGroup)?.[1] ?? { limit: 30, windowMs: 60_000 });

  const rateLimit = checkRateLimit(rateLimitKey, rateLimitConfig);
  if (!rateLimit.allowed) {
    return problemJsonResponse(
      {
        status: 429,
        code: 'rate_limit_exceeded',
        title: 'Too Many Requests',
        error: 'Too Many Requests',
        detail: `Rate limit exceeded. Please wait ${rateLimit.retryAfter ?? 60} second(s) before retrying.`,
        resolution: 'Wait for Retry-After seconds before retrying this endpoint.',
        instance: pathname,
      },
      {
        'Retry-After': String(rateLimit.retryAfter ?? 60),
        'X-RateLimit-Limit': String(rateLimitConfig.limit),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(rateLimit.resetAt),
      }
    );
  }

  if (!session) {
    return problemJsonResponse(
      {
        status: 401,
        code: 'unauthorized',
        title: 'Unauthorized',
        error: 'Unauthorized',
        detail: 'Authentication required. Call GET /api/auth/session or provide a valid Bearer JWT.',
        resolution: 'Obtain a session token from GET /api/auth/session and send Authorization: Bearer <token>.',
        instance: pathname,
      },
      {
        'WWW-Authenticate': 'Bearer realm="Celestial Media Hub"',
      }
    );
  }

  return null;
}

export function handleUploadRouteOptions(req: NextRequest): NextResponse {
  return enforceUploadRouteSecurity(req) ?? new NextResponse(null, { status: 204 });
}
