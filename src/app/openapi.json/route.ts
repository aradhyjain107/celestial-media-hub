import { NextResponse } from 'next/server';
import { buildOpenApiSpec } from '@/lib/agent/openapiSpec';
import { getSiteUrl } from '@/lib/agent/siteContent';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export async function GET() {
  const spec = buildOpenApiSpec(getSiteUrl());
  return NextResponse.json(spec, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
