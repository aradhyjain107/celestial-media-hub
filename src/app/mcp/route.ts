import { NextRequest, NextResponse } from 'next/server';
import { getSiteUrl, prefersMarkdown } from '@/lib/agent/siteContent';
import { handleMcpJsonRpc, renderMcpHtmlPage, renderMcpMarkdown } from '@/lib/agent/mcpServer';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function wantsEventStream(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes('text/event-stream') && !lower.startsWith('application/json');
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

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return NextResponse.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
        { status: 400, headers: CORS_HEADERS }
      );
    }
    const results = (
      await Promise.all(body.map((item) => handleMcpJsonRpc(item, siteUrl)))
    ).filter((item): item is NonNullable<typeof item> => item !== null);

    if (results.length === 0) {
      return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
    }

    if (wantsEventStream(req.headers.get('accept'))) {
      const ssePayload = results.map((r) => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join('');
      return new NextResponse(ssePayload, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      });
    }

    return NextResponse.json(results, { status: 200, headers: CORS_HEADERS });
  }

  const result = await handleMcpJsonRpc(body, siteUrl);
  if (result === null) {
    return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
  }

  if (wantsEventStream(req.headers.get('accept'))) {
    return new NextResponse(`event: message\ndata: ${JSON.stringify(result)}\n\n`, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
      },
    });
  }

  return NextResponse.json(result, { status: 200, headers: CORS_HEADERS });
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
        'Vary': 'Accept',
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
        'Vary': 'Accept',
        'Cache-Control': 'public, max-age=300, must-revalidate',
      },
    });
  }

  return NextResponse.json(
    {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed. Send JSON-RPC 2.0 POST requests to /mcp.',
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

export async function DELETE() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
