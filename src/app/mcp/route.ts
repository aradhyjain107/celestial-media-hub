import { NextRequest, NextResponse } from 'next/server';
import { getSiteUrl, prefersMarkdown } from '@/lib/agent/siteContent';
import {
  MCP_EXECUTION_TOOL_NAMES,
  handleMcpJsonRpc,
  renderMcpHtmlPage,
  renderMcpMarkdown,
  type JsonRpcRequest,
} from '@/lib/agent/mcpServer';
import {
  closeMcpSession,
  getMcpSession,
  resolveMcpRequestAuth,
  type McpSessionRecord,
} from '@/lib/agent/mcpSessions';
import { cancelAgentJobBySystem } from '@/lib/agent/mediaExecutor';
import { checkRateLimit } from '@/lib/security/ratelimit';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function wantsEventStream(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes('text/event-stream') && !lower.startsWith('application/json');
}

function getClientIp(req: NextRequest): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((part) => part.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }

  return req.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function classifyMcpRateBucket(items: JsonRpcRequest[]): { bucket: string; limit: number } {
  let hasExec = false;
  let hasSessionCreate = false;

  for (const item of items) {
    if (item?.method === 'tools/call') {
      const name = typeof item?.params?.name === 'string' ? item.params.name : '';
      if (MCP_EXECUTION_TOOL_NAMES.has(name)) {
        hasExec = true;
        break;
      }
      if (name === 'celestial_create_session') {
        hasSessionCreate = true;
      }
    }
  }

  if (hasExec) return { bucket: 'mcp-exec', limit: 30 };
  if (hasSessionCreate) return { bucket: 'mcp-session', limit: 20 };
  return { bucket: 'mcp-read', limit: 600 };
}

export async function POST(req: NextRequest) {
  const siteUrl = getSiteUrl();
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON payload' },
      },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const items: JsonRpcRequest[] = Array.isArray(body) ? body : [body];
  if (Array.isArray(body) && body.length === 0) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const incomingSessionId = req.headers.get('mcp-session-id');
  const existingSession = getMcpSession(incomingSessionId);
  const resolvedAuth = await resolveMcpRequestAuth(req);

  // Per-IP sliding-window rate limiting (exec bucket partitioned by verified session/user for NAT safety)
  const clientIp = getClientIp(req);
  const { bucket, limit } = classifyMcpRateBucket(items);
  const ipCeiling = checkRateLimit(`${clientIp}:mcp-ip-ceiling`, { limit: 600, windowMs: 60_000 });
  if (!ipCeiling.allowed) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: Array.isArray(body) ? null : (body?.id ?? null),
        error: {
          code: -32029,
          message: `IP rate limit ceiling exceeded. Retry after ${ipCeiling.retryAfter ?? 60}s.`,
        },
      },
      {
        status: 429,
        headers: {
          ...CORS_HEADERS,
          'Retry-After': String(ipCeiling.retryAfter ?? 60),
          'X-RateLimit-Limit': '600',
          'X-RateLimit-Remaining': '0',
        },
      }
    );
  }
  const rlKey =
    bucket === 'mcp-exec'
      ? `${clientIp}:${resolvedAuth?.authSession.userId || existingSession?.userId || 'anon'}:mcp-exec`
      : `${clientIp}:${bucket}`;
  const rl = checkRateLimit(rlKey, { limit, windowMs: 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: Array.isArray(body) ? null : (body?.id ?? null),
        error: {
          code: -32029,
          message: `Rate limit exceeded (${bucket}). Retry after ${rl.retryAfter ?? 60}s.`,
        },
      },
      {
        status: 429,
        headers: {
          ...CORS_HEADERS,
          'Retry-After': String(rl.retryAfter ?? 60),
          'X-RateLimit-Limit': String(limit),
          'X-RateLimit-Remaining': '0',
        },
      }
    );
  }

  const createdHolder: { session: McpSessionRecord | null } = { session: null };
  const ctx = {
    req,
    mcpSession: existingSession,
    authSession: resolvedAuth?.authSession ?? null,
    onSessionCreated: (s: McpSessionRecord) => {
      createdHolder.session = s;
    },
  };

  const responseHeaders: Record<string, string> = {
    ...CORS_HEADERS,
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(rl.remaining),
  };

  if (Array.isArray(body)) {
    const results = (
      await Promise.all(body.map((item) => handleMcpJsonRpc(item, siteUrl, ctx)))
    ).filter((item): item is NonNullable<typeof item> => item !== null);

    const activeSessionId = createdHolder.session?.sessionId ?? existingSession?.sessionId;
    if (activeSessionId) responseHeaders['Mcp-Session-Id'] = activeSessionId;

    if (results.length === 0) {
      return new NextResponse(null, { status: 202, headers: responseHeaders });
    }

    if (wantsEventStream(req.headers.get('accept'))) {
      const ssePayload = results.map((r) => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join('');
      return new NextResponse(ssePayload, {
        status: 200,
        headers: {
          ...responseHeaders,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      });
    }

    return NextResponse.json(results, { status: 200, headers: responseHeaders });
  }

  const result = await handleMcpJsonRpc(body, siteUrl, ctx);
  const activeSessionId = createdHolder.session?.sessionId ?? existingSession?.sessionId;
  if (activeSessionId) responseHeaders['Mcp-Session-Id'] = activeSessionId;

  if (result === null) {
    return new NextResponse(null, { status: 202, headers: responseHeaders });
  }

  if (wantsEventStream(req.headers.get('accept'))) {
    return new NextResponse(`event: message\ndata: ${JSON.stringify(result)}\n\n`, {
      status: 200,
      headers: {
        ...responseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
      },
    });
  }

  return NextResponse.json(result, { status: 200, headers: responseHeaders });
}

export async function GET(req: NextRequest) {
  const siteUrl = getSiteUrl();
  const accept = req.headers.get('accept');

  if (prefersMarkdown(accept)) {
    return new NextResponse(renderMcpMarkdown(siteUrl), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/markdown; charset=utf-8',
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300, must-revalidate',
      },
    });
  }

  if ((accept || '').toLowerCase().includes('text/html')) {
    return new NextResponse(renderMcpHtmlPage(siteUrl), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        Vary: 'Accept',
        'Cache-Control': 'public, max-age=300, must-revalidate',
      },
    });
  }

  // Authenticated SSE push channel for live MCP job progress notifications
  if ((accept || '').toLowerCase().includes('text/event-stream')) {
    const auth = await resolveMcpRequestAuth(req);
    if (auth?.mcpSession) {
      const session = auth.mcpSession;
      const encoder = new TextEncoder();
      let cleanup = () => {};

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': connected\n\n'));

          const subscriber = (sseEvent: string) => {
            try {
              controller.enqueue(encoder.encode(sseEvent));
            } catch {
              cleanup();
            }
          };

          session.subscribers.add(subscriber);

          const keepalive = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(': keepalive\n\n'));
            } catch {
              cleanup();
            }
          }, 25_000);
          if (typeof keepalive.unref === 'function') keepalive.unref();

          const onAbort = () => {
            cleanup();
            try {
              controller.close();
            } catch {}
          };

          cleanup = () => {
            clearInterval(keepalive);
            session.subscribers.delete(subscriber);
            req.signal?.removeEventListener('abort', onAbort);
          };

          req.signal?.addEventListener('abort', onAbort, { once: true });
        },
        cancel() {
          cleanup();
        },
      });

      return new NextResponse(stream, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Mcp-Session-Id': session.sessionId,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
    }
  }

  return NextResponse.json(
    {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed. Send JSON-RPC 2.0 POST requests to /mcp, or GET with Accept: text/event-stream and a valid Mcp-Session-Id.',
      },
      id: null,
    },
    {
      status: 405,
      headers: {
        ...CORS_HEADERS,
        Allow: 'POST, OPTIONS, DELETE',
        Vary: 'Accept',
      },
    }
  );
}

export async function DELETE(req: NextRequest) {
  const sessionId = req.headers.get('mcp-session-id');
  if (sessionId) {
    closeMcpSession(sessionId, (jobId, userId) => cancelAgentJobBySystem(jobId, userId));
  }
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
