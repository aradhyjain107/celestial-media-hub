import { NextResponse } from 'next/server';
import { buildMcpServerCard } from '@/lib/agent/openapiSpec';
import { getSiteUrl } from '@/lib/agent/siteContent';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export async function GET() {
  return new NextResponse(JSON.stringify(buildMcpServerCard(getSiteUrl()), null, 2), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/mcp-server-card+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
