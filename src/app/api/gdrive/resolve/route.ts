import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/security/auth';
import { sanitizeError } from '@/lib/security/errors';
import { problemJsonResponse } from '@/lib/agent/problemDetails';
import { getServerHardwareProfile } from '@/lib/system/serverHardwareProfiler';
import { probeMediaStreams } from '@/lib/media/ffmpeg';
import {
  resolveGoogleDriveStream,
  computeGdriveHardwareLimits,
  GDriveValidationError,
} from '@/lib/media/gdrive';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to resolve Google Drive links.',
      resolution: 'Obtain a session JWT via GET /api/auth/session and send Authorization: Bearer <token>.',
      instance: '/api/gdrive/resolve',
    });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!rawUrl) {
      return problemJsonResponse({
        status: 400,
        code: 'missing_parameter',
        title: 'Missing Google Drive URL',
        error: 'Google Drive URL is required',
        detail: 'Request body must include a non-empty "url" string.',
        resolution: 'Pass a public Google Drive file URL in the JSON body: {"url":"https://drive.google.com/file/d/.../view"}.',
        instance: '/api/gdrive/resolve',
      });
    }

    const [resolved, profile] = await Promise.all([
      resolveGoogleDriveStream(rawUrl),
      getServerHardwareProfile(),
    ]);
    const hw = computeGdriveHardwareLimits(profile);

    const streamInfo = await Promise.race([
      probeMediaStreams(resolved.streamUrl, resolved.ffmpegHeaders).catch(() => ({
        hasVideo: true,
        hasAudio: true,
        duration: 0,
      })),
      new Promise<{ hasVideo: boolean; hasAudio: boolean; duration: number }>((resolve) =>
        setTimeout(() => resolve({ hasVideo: true, hasAudio: true, duration: 0 }), 5_000)
      ),
    ]);

    return NextResponse.json({
      fileId: resolved.fileId,
      filename: resolved.filename,
      sizeBytes: resolved.sizeBytes,
      mimeType: resolved.mimeType,
      sourceUrl: resolved.sourceUrl,
      duration: streamInfo.duration,
      hasVideo: streamInfo.hasVideo,
      hasAudio: streamInfo.hasAudio,
      isConstrainedContainer: hw.isConstrained,
      tierLabel: hw.tierLabel,
      limitsMB: hw.limitsMB,
    });
  } catch (error: unknown) {
    if (error instanceof GDriveValidationError) {
      return problemJsonResponse({
        status: error.status,
        code: error.code,
        title: 'Google Drive Import Error',
        error: error.message,
        detail: error.message,
        resolution: error.resolution,
        instance: '/api/gdrive/resolve',
      });
    }
    const safe = sanitizeError(error, 'POST /api/gdrive/resolve');
    return problemJsonResponse({
      status: safe.status,
      code: safe.code,
      title: safe.title,
      error: safe.error,
      detail: safe.detail,
      resolution: safe.resolution,
      instance: '/api/gdrive/resolve',
    });
  }
}

function methodNotAllowed() {
  return problemJsonResponse(
    {
      status: 405,
      code: 'method_not_allowed',
      title: 'Method Not Allowed',
      detail: 'Only POST is supported on /api/gdrive/resolve.',
      resolution: 'Send a POST JSON request with {"url":"https://drive.google.com/file/d/.../view"}.',
      instance: '/api/gdrive/resolve',
    },
    { Allow: 'POST, OPTIONS' }
  );
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
