import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from './lib/security/auth';
import { checkRateLimit, classifyRouteGroup, RATE_LIMIT_GROUPS } from './lib/security/ratelimit';
import {
  STATIC_OR_MACHINE_PATHS,
  getPageMarkdown,
  isKnownNonApiPath,
  normalizePagePath,
  prefersMarkdown,
  renderNotFoundMarkdown,
} from './lib/agent/siteContent';
import { problemJsonResponse } from './lib/agent/problemDetails';

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.svg|upi-qr\\.png|og-image\\.png|bootstrap-guard\\.js|hardware-probe-worker\\.js|api/compress|api/convert|api/mute|api/audio-trim|api/hevc|api/v1/media/upload).*)',
  ],
};

// Public read-only endpoints that bypass global auth and cross-site Fetch Metadata walls
const PUBLIC_API_ROUTES = new Set<string>([
  '/api',
  '/api/health',
  '/api/system/hardware',
  '/api/v1/tools',
]);

const HOMEPAGE_DISCOVERY_LINK_HEADER =
  '</.well-known/api-catalog>; rel="api-catalog", </openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json", </docs>; rel="service-doc", </llms.txt>; rel="describedby"';

/**
 * Extracts the best available client identifier for rate limiting.
 * Prefers Cloudflare's verified header, then the rightmost proxy-appended hop
 * of X-Forwarded-For (preventing client spoofing of leftmost XFF entries),
 * falling back to X-Real-IP and local loopback.
 */
function getClientIp(req: NextRequest): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map(part => part.trim()).filter(Boolean);
    if (hops.length > 0) {
      return hops[hops.length - 1];
    }
  }

  return req.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function handleAgentContentNegotiation(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;
  const normalizedPath = normalizePagePath(pathname);
  const acceptHeader = req.headers.get('accept');

  // Let machine-readable endpoints & static files handle their own Content-Type
  if (STATIC_OR_MACHINE_PATHS.has(normalizedPath)) {
    return NextResponse.next();
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && prefersMarkdown(acceptHeader)) {
    const markdown = getPageMarkdown(normalizedPath);
    if (markdown) {
      const headers: Record<string, string> = {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Vary': 'Accept',
        'Cache-Control': 'public, max-age=0, must-revalidate',
      };
      if (normalizedPath === '/') {
        headers['Link'] = HOMEPAGE_DISCOVERY_LINK_HEADER;
      }
      return new NextResponse(req.method === 'HEAD' ? null : markdown, {
        status: 200,
        headers,
      });
    }

    if (!isKnownNonApiPath(normalizedPath)) {
      return new NextResponse(
        req.method === 'HEAD' ? null : renderNotFoundMarkdown(pathname),
        {
          status: 404,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Vary': 'Accept',
            'Cache-Control': 'no-store',
          },
        }
      );
    }
  }

  const res = NextResponse.next();
  if (normalizedPath === '/') {
    res.headers.set('Link', HOMEPAGE_DISCOVERY_LINK_HEADER);
  }
  const existingVary = res.headers.get('Vary');
  if (!existingVary) {
    res.headers.set('Vary', 'Accept');
  } else if (!existingVary.toLowerCase().includes('accept')) {
    res.headers.set('Vary', `${existingVary}, Accept`);
  }
  return res;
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

function isBindOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '0.0.0.0' || h === '::' || h === '[::]' || h === '127.0.0.1' || h === 'localhost';
}

function resolveRequestOrigin(req: NextRequest): string {
  const trustProxyHeaders =
    process.env.TRUST_PROXY === 'true' ||
    process.env.RENDER === 'true' ||
    isBindOrLoopbackHost(req.nextUrl.hostname);

  if (trustProxyHeaders) {
    const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    if (forwardedHost && isValidHostHeader(forwardedHost)) {
      const rawProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      const proto = rawProto === 'http' || rawProto === 'https'
        ? rawProto
        : req.nextUrl.protocol.replace(':', '') || 'https';
      return `${proto}://${forwardedHost}`;
    }
  }
  return req.nextUrl.origin;
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    return handleAgentContentNegotiation(req);
  }

  const clientIp = getClientIp(req);

  // Public read-only API discovery & telemetry routes (CORS-open, 120 req/min)
  if (PUBLIC_API_ROUTES.has(pathname)) {
    if (req.method === 'OPTIONS') {
      return new NextResponse(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin, Accept',
        },
      });
    }
    const pubLimit = checkRateLimit(`${clientIp}:public`, { limit: 600, windowMs: 60_000 });
    if (!pubLimit.allowed) {
      return problemJsonResponse(
        {
          status: 429,
          code: 'rate_limit_exceeded',
          title: 'Too Many Requests',
          error: 'Too Many Requests',
          detail: `Public API rate limit exceeded. Please wait ${pubLimit.retryAfter ?? 60} second(s) before retrying.`,
          resolution: 'Honor the Retry-After header before retrying.',
          instance: pathname,
        },
        {
          'Retry-After': String(pubLimit.retryAfter ?? 60),
          'Access-Control-Allow-Origin': '*',
        }
      );
    }
    const publicRes = NextResponse.next();
    publicRes.headers.set('Access-Control-Allow-Origin', '*');
    publicRes.headers.set('Vary', 'Origin, Accept, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site');
    return publicRes;
  }

  // ── CORS & Preflight (OPTIONS) ─────────────────────────────────────────
  const origin = req.headers.get('origin');
  const configuredOrigin = (
    process.env.ALLOWED_ORIGIN?.trim() ||
    process.env.RENDER_EXTERNAL_URL?.trim() ||
    ''
  ).replace(/\/+$/, '');
  const allowedOrigin = configuredOrigin || resolveRequestOrigin(req);

  if (req.method === 'OPTIONS') {
    // If request has an Origin header that doesn't match allowed origin, reject CORS preflight (403)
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
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Admission-Ticket, X-File-Name, X-Video-Codec, X-Video-Crf, X-Video-Preset, X-Resolution, X-Audio-Bitrate, X-Audio-Format, X-Image-Quality, X-Image-Format, X-Max-Dimension, X-Hardware-Accel, X-Output-Format, X-Preset, X-Speed, X-Strip-Audio, X-Strip-Metadata, X-Gif-Fps, X-Gif-Palette, X-Mute-Mode, X-Trim-Mode, X-Start-Time, X-End-Time, X-Fade-In, X-Fade-Out',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
      },
    });
  }

  // ── Fetch Metadata Resource Isolation (Sec-Fetch-*) ────────────────────
  // Reject unexpected cross-site API requests before rate-limiting or auth checks
  const fetchSite = req.headers.get('sec-fetch-site');
  const fetchMode = req.headers.get('sec-fetch-mode');
  const fetchDest = req.headers.get('sec-fetch-dest');
  const isSafeCrossSiteNavigation =
    fetchMode === 'navigate' &&
    req.method === 'GET' &&
    !pathname.startsWith('/api/experimental/') &&
    !['object', 'embed'].includes(fetchDest || '');

  if (
    fetchSite === 'cross-site' &&
    !(origin && origin === allowedOrigin) &&
    !isSafeCrossSiteNavigation
  ) {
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


  // ── Strip incoming untrusted client identity headers ────────────────────
  const requestHeaders = new Headers(req.headers);
  requestHeaders.delete('x-user-id');
  requestHeaders.delete('x-user-role');
  requestHeaders.delete('x-user-email');

  // Dedicated high-capacity rate-limit bucket for anonymous session bootstrap
  // so 100+ users behind a shared NAT/office IP can mint JWTs simultaneously.
  if (pathname === '/api/auth/session') {
    const authBootstrapLimit = checkRateLimit(`${clientIp}:auth-session`, { limit: 240, windowMs: 60_000 });
    if (!authBootstrapLimit.allowed) {
      return problemJsonResponse(
        {
          status: 429,
          code: 'rate_limit_exceeded',
          title: 'Too Many Requests',
          error: 'Too Many Requests',
          detail: `Session bootstrap rate limit exceeded. Please wait ${authBootstrapLimit.retryAfter} second(s) before retrying.`,
          resolution: 'Wait for Retry-After seconds before retrying.',
          instance: pathname,
        },
        {
          'Retry-After': String(authBootstrapLimit.retryAfter ?? 60),
          'X-RateLimit-Limit': '240',
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(authBootstrapLimit.resetAt),
        }
      );
    }
    const sessionRes = NextResponse.next({
      request: { headers: requestHeaders },
    });
    sessionRes.headers.set('Vary', 'Origin, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site');
    return sessionRes;
  }

  // Dedicated waiting-room admission endpoint so 100+ concurrent queued users polling
  // ticket heartbeats behind a shared NAT IP never exhaust standard API rate limits.
  if (pathname === '/api/system/admission') {
    const isPublicLoadRead = req.method === 'GET' && !req.nextUrl.searchParams.has('ticketId');
    if (isPublicLoadRead) {
      const pubAdmissionLimit = checkRateLimit(`${clientIp}:admission-public`, { limit: 120, windowMs: 60_000 });
      if (!pubAdmissionLimit.allowed) {
        return problemJsonResponse(
          {
            status: 429,
            code: 'rate_limit_exceeded',
            title: 'Too Many Requests',
            error: 'Too Many Requests',
            detail: `Admission telemetry rate limit exceeded. Please wait ${pubAdmissionLimit.retryAfter ?? 60} second(s).`,
            resolution: 'Wait for Retry-After seconds before retrying.',
            instance: pathname,
          },
          { 'Retry-After': String(pubAdmissionLimit.retryAfter ?? 60) }
        );
      }
      return NextResponse.next({ request: { headers: requestHeaders } });
    }

    const admissionSession = verifyAuth(req);
    if (!admissionSession) {
      return problemJsonResponse({
        status: 401,
        code: 'unauthorized',
        title: 'Unauthorized',
        error: 'Unauthorized',
        detail: 'Authentication required to access the pre-upload waiting room.',
        resolution: 'Call GET /api/auth/session to obtain a Bearer JWT.',
        instance: pathname,
      });
    }

    const ipAdmissionCeiling = checkRateLimit(`${clientIp}:admission-ip-ceiling`, { limit: 1800, windowMs: 60_000 });
    const userAdmissionLimit = checkRateLimit(`${clientIp}:${admissionSession.userId}:admission`, { limit: 180, windowMs: 60_000 });
    const activeLimit = !ipAdmissionCeiling.allowed ? ipAdmissionCeiling : userAdmissionLimit;
    if (!activeLimit.allowed) {
      return problemJsonResponse(
        {
          status: 429,
          code: 'rate_limit_exceeded',
          title: 'Too Many Requests',
          error: 'Too Many Requests',
          detail: `Waiting room rate limit exceeded. Please wait ${activeLimit.retryAfter ?? 60} second(s).`,
          resolution: 'Wait for Retry-After seconds before polling again.',
          instance: pathname,
        },
        { 'Retry-After': String(activeLimit.retryAfter ?? 60) }
      );
    }

    requestHeaders.set('x-user-id', admissionSession.userId);
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // ── Rate Limiting (R7) ──────────────────────────────────────────────────
  // Applied BEFORE auth enforcement to protect against credential-stuffing / DoS.
  // Authenticated sessions are partitioned per verified userId so 100 users behind
  // one shared NAT IP do not starve each other; unauthenticated floods share ip:routeGroup.
  const routeGroup = classifyRouteGroup(pathname);
  const session = verifyAuth(req);

  // Isolate authenticated internal monitoring daemon requests only when a server secret is configured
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
          detail: `IP rate limit ceiling exceeded. Please wait ${ipCeiling.retryAfter} second(s) before retrying.`,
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
    : (Object.entries(RATE_LIMIT_GROUPS).find(([group]) => group === routeGroup)?.[1] ?? RATE_LIMIT_GROUPS.standard);

  const rateLimit = checkRateLimit(rateLimitKey, rateLimitConfig);

  if (!rateLimit.allowed) {
    return problemJsonResponse(
      {
        status: 429,
        code: 'rate_limit_exceeded',
        title: 'Too Many Requests',
        error: 'Too Many Requests',
        detail: `Rate limit exceeded. Please wait ${rateLimit.retryAfter} second(s) before retrying.`,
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

  // ── Authentication (R1) ─────────────────────────────────────────────────
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to access Celestial Media Hub API endpoints.',
      resolution: 'Call GET /api/auth/session to obtain a scoped JWT, then send Authorization: Bearer <token>.',
      instance: pathname,
    });
  }

  // ── Inject verified identity headers ────────────────────────────────────
  requestHeaders.set('x-user-id', session.userId);
  requestHeaders.set('x-user-role', session.role);
  if (session.email) {
    requestHeaders.set('x-user-email', session.email);
  }

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  // Expose rate limit state to clients on allowed responses
  response.headers.set('X-RateLimit-Limit', String(rateLimitConfig.limit));
  response.headers.set('X-RateLimit-Remaining', String(rateLimit.remaining));
  response.headers.set('X-RateLimit-Reset', String(rateLimit.resetAt));

  // Propagate verified identity to response headers
  response.headers.set('x-user-id', session.userId);
  response.headers.set('x-user-role', session.role);
  if (session.email) {
    response.headers.set('x-user-email', session.email);
  }

  // Set Access-Control-Allow-Origin and Fetch Metadata Vary headers on actual responses
  response.headers.set('Vary', 'Origin, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site');
  if (origin && origin === allowedOrigin) {
    response.headers.set('Access-Control-Allow-Origin', allowedOrigin);
  } else if (!origin) {
    response.headers.set('Access-Control-Allow-Origin', allowedOrigin);
  }

  return response;

}
