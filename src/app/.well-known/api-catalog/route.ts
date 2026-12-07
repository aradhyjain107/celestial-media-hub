import { NextResponse } from 'next/server';
import { buildApiCatalog } from '@/lib/agent/openapiSpec';
import { getSiteUrl } from '@/lib/agent/siteContent';

export const dynamic = 'force-dynamic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export async function GET() {
  const siteUrl = getSiteUrl();
  const catalog = buildApiCatalog(siteUrl);
  return new NextResponse(JSON.stringify(catalog, null, 2), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'Vary': 'Accept',
      'Link': `<${siteUrl}/.well-known/api-catalog>; rel="api-catalog", <${siteUrl}/api/v1/tools>; rel="item", <${siteUrl}/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"`,
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
