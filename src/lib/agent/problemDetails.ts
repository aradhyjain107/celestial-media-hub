import { NextResponse } from 'next/server';
import { getSiteUrl } from './siteContent';

export type ProblemCode =
  | 'invalid_parameter'
  | 'missing_parameter'
  | 'tool_not_found'
  | 'api_route_not_found'
  | 'method_not_allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'cors_origin_forbidden'
  | 'cross_site_request_forbidden'
  | 'rate_limit_exceeded'
  | 'internal_error';

export interface ProblemDetailsInput {
  status: number;
  code: ProblemCode;
  title: string;
  detail: string;
  resolution: string;
  instance: string;
  error?: string;
  siteUrl?: string;
}

export interface ProblemDetailsPayload {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: ProblemCode;
  resolution: string;
  documentation_url: string;
  error: string;
  message: string;
}

export function buildProblemDetails({
  status,
  code,
  title,
  detail,
  resolution,
  instance,
  error,
  siteUrl,
}: ProblemDetailsInput): ProblemDetailsPayload {
  const resolvedSiteUrl = (siteUrl || getSiteUrl()).replace(/\/+$/, '');
  return {
    type: `${resolvedSiteUrl}/docs#errors-${code}`,
    title,
    status,
    detail,
    instance,
    code,
    resolution,
    documentation_url: `${resolvedSiteUrl}/docs#errors`,
    error: error ?? title,
    message: detail,
  };
}

export function problemJsonResponse(
  opts: ProblemDetailsInput,
  initHeaders?: Record<string, string>
): NextResponse {
  const body = buildProblemDetails(opts);
  return new NextResponse(JSON.stringify(body), {
    status: opts.status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...initHeaders,
    },
  });
}
