import { NextRequest, NextResponse } from 'next/server';
import { STUDIO_TOOLS, getSiteUrl } from '@/lib/agent/siteContent';
import { problemJsonResponse } from '@/lib/agent/problemDetails';

export const dynamic = 'force-dynamic';

const SLUG_REGEX = /^[a-z0-9-]{1,64}$/;

export async function GET(req: NextRequest) {
  const siteUrl = getSiteUrl();
  const searchParams = req.nextUrl?.searchParams ?? new URL(req.url || `${siteUrl}/api/v1/tools`).searchParams;
  const rawSlug = searchParams.get('slug');
  const rawLimit = searchParams.get('limit');

  if (rawSlug !== null) {
    if (!SLUG_REGEX.test(rawSlug)) {
      return problemJsonResponse(
        {
          status: 400,
          code: 'invalid_parameter',
          title: 'Invalid Tool Slug Parameter',
          error: 'Invalid parameter: slug',
          detail: 'Query parameter "slug" must be a lowercase alphanumeric identifier (1-64 characters).',
          resolution: 'Pass a valid slug (muter, hevc, converter, youtube, trimmer, spotify) or omit slug to list all tools.',
          instance: '/api/v1/tools',
          siteUrl,
        },
        {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        }
      );
    }

    const matched = STUDIO_TOOLS.find((t) => t.slug === rawSlug);
    if (!matched) {
      return problemJsonResponse(
        {
          status: 404,
          code: 'tool_not_found',
          title: 'Studio Tool Not Found',
          error: 'Tool not found',
          detail: `No studio tool matches slug "${rawSlug}".`,
          resolution: 'Call GET /api/v1/tools without slug to list all available tool slugs.',
          instance: `/api/v1/tools?slug=${encodeURIComponent(rawSlug)}`,
          siteUrl,
        },
        {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        }
      );
    }

    return NextResponse.json(
      {
        version: 'v1',
        count: 1,
        tools: [
          {
            ...matched,
            url: `${siteUrl}${matched.path}`,
          },
        ],
      },
      {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Cache-Control': 'public, max-age=300, must-revalidate',
          'RateLimit-Limit': '120',
          'Link': `<${siteUrl}/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"`,
        },
      }
    );
  }

  let limit = STUDIO_TOOLS.length;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      return problemJsonResponse(
        {
          status: 400,
          code: 'invalid_parameter',
          title: 'Invalid Limit Parameter',
          error: 'Invalid parameter: limit',
          detail: 'Query parameter "limit" must be an integer between 1 and 50.',
          resolution: 'Pass an integer between 1 and 50 for "limit", or omit it.',
          instance: '/api/v1/tools',
          siteUrl,
        },
        {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        }
      );
    }
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (parsedLimit < 1 || parsedLimit > 50) {
      return problemJsonResponse(
        {
          status: 400,
          code: 'invalid_parameter',
          title: 'Invalid Limit Parameter',
          error: 'Invalid parameter: limit',
          detail: 'Query parameter "limit" must be between 1 and 50.',
          resolution: 'Pass an integer between 1 and 50 for "limit".',
          instance: '/api/v1/tools',
          siteUrl,
        },
        {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        }
      );
    }
    limit = parsedLimit;
  }

  const tools = STUDIO_TOOLS.slice(0, limit).map((tool) => ({
    ...tool,
    url: `${siteUrl}${tool.path}`,
  }));

  return NextResponse.json(
    {
      version: 'v1',
      count: tools.length,
      tools,
    },
    {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'public, max-age=300, must-revalidate',
        'RateLimit-Limit': '120',
        'Link': `<${siteUrl}/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"`,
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
      detail: 'Only GET, HEAD, and OPTIONS are supported on /api/v1/tools.',
      resolution: 'Send a GET request to /api/v1/tools with optional ?slug= or ?limit= query parameters.',
      instance: '/api/v1/tools',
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
