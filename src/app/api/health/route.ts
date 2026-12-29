import { NextResponse } from 'next/server';
import { problemJsonResponse } from '../../../lib/agent/problemDetails';
import { getGovernorTelemetry, getPublicLoadAndRestrictions, readMemoryTelemetry } from '../../../lib/system/workloadGovernor';

const TOOL_ROUTES = [
  '/tools/hevc',
  '/tools/converter',
  '/tools/muter',
  '/tools/trimmer',
  '/tools/spotify',
  '/tools/youtube',
];

let cachedHealthBody: Record<string, unknown> | null = null;
let cachedHealthStatus = 'ok';
let cachedHealthAt = 0;

export async function GET() {
  const now = Date.now();
  if (!process.env.VITEST && cachedHealthBody && now - cachedHealthAt < 500) {
    return NextResponse.json(cachedHealthBody, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Celestial-Health': cachedHealthStatus,
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
    });
  }

  const uptime = process.uptime();
  const mem = readMemoryTelemetry();
  const memMB = mem.rssMB;
  const timestamp = new Date().toISOString();

  // Build per-route status map (all are statically registered, so OK if server is up)
  const routes: Record<string, string> = {};
  for (const route of TOOL_ROUTES) {
    // eslint-disable-next-line security/detect-object-injection
    routes[route] = 'ok';
  }

  // Memory pressure check — warn based on cgroup quota in constrained cloud containers or 1.2 GB RSS locally
  const memStatus = mem.constrained
    ? (mem.usageRatio > 0.82 || memMB > Math.round(mem.limitMB * 0.82) ? 'warn' : 'ok')
    : (memMB > 1200 ? 'warn' : 'ok');
  const overallStatus = memStatus === 'warn' ? 'degraded' : 'ok';

  const body = {
    status: overallStatus,
    uptime: Math.round(uptime * 10) / 10,
    memoryMB: memMB,
    memoryLimitMB: mem.limitMB,
    constrained: mem.constrained,
    memStatus,
    governor: getGovernorTelemetry(),
    traffic: getPublicLoadAndRestrictions(),
    nodeVersion: process.version,
    nextVersion: '14.2.35',
    timestamp,
    routes,
  };

  cachedHealthBody = body;
  cachedHealthStatus = overallStatus;
  cachedHealthAt = now;

  return NextResponse.json(body, {
    status: 200,
    headers: {
      // Never cache the health endpoint
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Celestial-Health': overallStatus,
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}

function methodNotAllowed() {
  return problemJsonResponse(
    {
      status: 405,
      code: 'method_not_allowed',
      title: 'Method Not Allowed',
      detail: 'Only GET, HEAD, and OPTIONS are supported on /api/health.',
      resolution: 'Send a GET request to /api/health to read live service health.',
      instance: '/api/health',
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
