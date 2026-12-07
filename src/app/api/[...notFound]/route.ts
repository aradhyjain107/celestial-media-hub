import { NextRequest } from 'next/server';
import { problemJsonResponse } from '@/lib/agent/problemDetails';

export const dynamic = 'force-dynamic';

function handleNotFound(req: NextRequest) {
  const pathname = req.nextUrl?.pathname || '/api';
  return problemJsonResponse({
    status: 404,
    code: 'api_route_not_found',
    title: 'API Route Not Found',
    error: 'Not Found',
    detail: `No API endpoint exists at "${pathname}".`,
    resolution: 'Check GET /openapi.json or GET /api for the list of supported API routes.',
    instance: pathname,
  });
}

export const GET = handleNotFound;
export const POST = handleNotFound;
export const PUT = handleNotFound;
export const PATCH = handleNotFound;
export const DELETE = handleNotFound;
export const OPTIONS = handleNotFound;
