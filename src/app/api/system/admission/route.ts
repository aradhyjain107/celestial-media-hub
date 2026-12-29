import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/security/auth';
import { problemJsonResponse } from '@/lib/agent/problemDetails';
import {
  cancelAdmissionTicket,
  getPublicLoadAndRestrictions,
  pollAdmissionTicket,
  requestAdmissionTicket,
  WorkloadLimitError,
  type WorkloadLane,
} from '@/lib/system/workloadGovernor';
import { sanitizeError } from '@/lib/security/errors';

export const dynamic = 'force-dynamic';

const ALLOWED_KINDS = new Set(['youtube', 'spotify', 'videoEncode', 'gif']);

export async function GET(req: NextRequest) {
  const ticketId = req.nextUrl?.searchParams?.get('ticketId')?.trim();
  const traffic = getPublicLoadAndRestrictions();

  if (!ticketId) {
    return NextResponse.json(
      { ok: true, traffic },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      }
    );
  }

  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to poll an admission ticket.',
      resolution: 'Call GET /api/auth/session to obtain a session JWT.',
      instance: '/api/system/admission',
    });
  }

  const ticket = pollAdmissionTicket(ticketId, session.userId);
  if (!ticket) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Admission ticket not found or expired.',
        code: 'TICKET_NOT_FOUND',
        traffic,
      },
      {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  }

  return NextResponse.json(
    { ok: true, ticket, traffic: getPublicLoadAndRestrictions() },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}

export async function POST(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to request an upload admission ticket.',
      resolution: 'Call GET /api/auth/session to obtain a session JWT.',
      instance: '/api/system/admission',
    });
  }

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawLane = body.lane === 'fast' ? 'fast' : 'heavy';
    const lane: WorkloadLane = rawLane;
    const payloadBytes =
      typeof body.payloadBytes === 'number' && Number.isFinite(body.payloadBytes) && body.payloadBytes > 0
        ? body.payloadBytes
        : 0;
    const rawKind = typeof body.kind === 'string' && ALLOWED_KINDS.has(body.kind)
      ? (body.kind as 'youtube' | 'spotify' | 'videoEncode' | 'gif')
      : undefined;
    const durationSec =
      typeof body.durationSec === 'number' && Number.isFinite(body.durationSec) && body.durationSec > 0
        ? body.durationSec
        : undefined;
    const batchCount =
      typeof body.batchCount === 'number' && Number.isFinite(body.batchCount) && body.batchCount > 0
        ? Math.floor(body.batchCount)
        : undefined;
    const format = typeof body.format === 'string' ? body.format.slice(0, 16) : undefined;
    const quality = typeof body.quality === 'string' ? body.quality.slice(0, 16) : undefined;

    const ticket = requestAdmissionTicket({
      userId: session.userId,
      lane,
      payloadBytes,
      kind: rawKind,
      durationSec,
      batchCount,
      format,
      quality,
    });

    const traffic = getPublicLoadAndRestrictions();
    return NextResponse.json(
      { ok: true, ticket, traffic },
      {
        status: ticket.status === 'granted' ? 200 : 202,
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  } catch (err: unknown) {
    if (err instanceof WorkloadLimitError) {
      return NextResponse.json(
        {
          ok: false,
          error: err.userMessage,
          code: err.safeCode,
          traffic: getPublicLoadAndRestrictions(),
        },
        {
          status: err.status,
          headers: { 'Cache-Control': 'no-store' },
        }
      );
    }
    const sanitized = sanitizeError(err, 'POST /api/system/admission');
    return NextResponse.json(
      { ok: false, error: sanitized.error, traffic: getPublicLoadAndRestrictions() },
      { status: sanitized.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to cancel an admission ticket.',
      resolution: 'Call GET /api/auth/session to obtain a session JWT.',
      instance: '/api/system/admission',
    });
  }

  let ticketId = req.nextUrl?.searchParams?.get('ticketId')?.trim() || '';
  if (!ticketId) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.ticketId === 'string') {
      ticketId = body.ticketId.trim();
    }
  }

  if (!ticketId) {
    return NextResponse.json({ ok: false, error: 'Missing ticketId parameter.' }, { status: 400 });
  }

  const cancelled = cancelAdmissionTicket(ticketId, session.userId);
  return NextResponse.json(
    { ok: true, cancelled, traffic: getPublicLoadAndRestrictions() },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
