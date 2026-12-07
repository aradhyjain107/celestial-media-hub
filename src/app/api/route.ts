import { NextResponse } from 'next/server';
import { getSiteUrl } from '@/lib/agent/siteContent';
import { problemJsonResponse } from '@/lib/agent/problemDetails';

export const dynamic = 'force-dynamic';

export async function GET() {
  const siteUrl = getSiteUrl();
  return NextResponse.json(
    {
      name: 'Celestial Media Hub API',
      version: '2.0.0',
      documentation_url: `${siteUrl}/docs`,
      developer_portal_url: `${siteUrl}/developers`,
      openapi_url: `${siteUrl}/openapi.json`,
      api_catalog_url: `${siteUrl}/.well-known/api-catalog`,
      mcp_url: `${siteUrl}/mcp`,
      cli_url: `${siteUrl}/cli`,
      endpoints: {
        tools_catalog: `${siteUrl}/api/v1/tools`,
        health: `${siteUrl}/api/health`,
        hardware: `${siteUrl}/api/system/hardware`,
        auth_session: `${siteUrl}/api/auth/session`,
      },
    },
    {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'public, max-age=300, must-revalidate',
        'Link': `<${siteUrl}/.well-known/api-catalog>; rel="api-catalog", <${siteUrl}/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json", <${siteUrl}/docs>; rel="service-doc"`,
      },
    }
  );
}

function methodNotAllowed() {
  return problemJsonResponse(
    {
      status: 405,
      code: 'method_not_allowed',
      title: 'Method Not Allowed',
      detail: 'Only GET, HEAD, and OPTIONS are supported on /api.',
      resolution: 'Send a GET request to /api for API discovery links, or consult /openapi.json.',
      instance: '/api',
    },
    {
      Allow: 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    }
  );
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
