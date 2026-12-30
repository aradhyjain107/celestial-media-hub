import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/security/auth';
import { enforceUploadRouteSecurity, handleUploadRouteOptions } from '@/lib/security/uploadRouteSecurity';
import { problemJsonResponse } from '@/lib/agent/problemDetails';
import { stageStreamMediaUpload } from '@/lib/agent/mediaExecutor';
import { AgentInputError } from '@/lib/media/remoteMedia';
import { acquirePreBodyWorkloadSlot, assertRequestSizeAllowed, WorkloadLimitError } from '@/lib/system/workloadGovernor';
import { sanitizeError } from '@/lib/security/errors';

export const dynamic = 'force-dynamic';
export { handleUploadRouteOptions as OPTIONS };

export async function POST(req: NextRequest) {
  const secBlock = enforceUploadRouteSecurity(req, '/api/v1/media/upload');
  if (secBlock) return secBlock;

  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to upload media files.',
      resolution: 'Call GET /api/auth/session or celestial_create_session to obtain a Bearer JWT.',
      instance: '/api/v1/media/upload',
    });
  }

  let releaseSlot: (() => void) | null = null;
  try {
    assertRequestSizeAllowed(req);
    releaseSlot = await acquirePreBodyWorkloadSlot({
      req,
      userId: session.userId,
      lane: 'fast',
    });
    const contentType = (req.headers.get('content-type') || '').toLowerCase();

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const candidate = formData.get('file') || formData.get('files');
      if (!candidate || typeof (candidate as Blob).stream !== 'function') {
        return problemJsonResponse({
          status: 400,
          code: 'invalid_parameter',
          title: 'Missing Upload File',
          detail: 'Multipart form must include a "file" field containing the media binary.',
          resolution: 'Send multipart/form-data with field name "file", or send application/octet-stream with X-File-Name header.',
          instance: '/api/v1/media/upload',
        });
      }
      const fileObj = candidate as File;
      const result = await stageStreamMediaUpload({
        filename: fileObj.name || 'upload.bin',
        stream: fileObj,
        session,
      });
      return NextResponse.json(result, { status: 201 });
    }

    const rawHeaderName = req.headers.get('x-file-name');
    const queryName = req.nextUrl?.searchParams?.get('filename');
    let filename = 'upload.bin';
    if (rawHeaderName) {
      try {
        filename = decodeURIComponent(rawHeaderName);
      } catch {
        filename = rawHeaderName;
      }
    } else if (queryName) {
      filename = queryName;
    }

    if (!req.body) {
      return problemJsonResponse({
        status: 400,
        code: 'invalid_parameter',
        title: 'Empty Request Body',
        detail: 'Request body must contain a binary media stream.',
        resolution: 'Send binary file contents with Content-Type: application/octet-stream and X-File-Name header.',
        instance: '/api/v1/media/upload',
      });
    }

    const result = await stageStreamMediaUpload({
      filename,
      stream: req.body,
      session,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err: unknown) {
    if (err instanceof WorkloadLimitError) {
      return problemJsonResponse({
        status: err.status,
        code: 'rate_limit_exceeded',
        title: 'Workload Limit Exceeded',
        detail: err.userMessage,
        resolution: 'Upload a smaller file or run Celestial Media Hub locally.',
        instance: '/api/v1/media/upload',
      });
    }
    if (err instanceof AgentInputError) {
      return problemJsonResponse({
        status: err.status,
        code: err.code,
        title: 'Invalid Media Upload',
        detail: err.message,
        resolution: err.resolution,
        instance: '/api/v1/media/upload',
      });
    }
    const sanitized = sanitizeError(err, 'POST /api/v1/media/upload');
    return problemJsonResponse({
      status: sanitized.status,
      code: 'internal_error',
      title: 'Upload Failed',
      detail: sanitized.error,
      resolution: 'Verify the file is valid and try again.',
      instance: '/api/v1/media/upload',
    });
  } finally {
    releaseSlot?.();
  }
}

function methodNotAllowed() {
  return problemJsonResponse(
    {
      status: 405,
      code: 'method_not_allowed',
      title: 'Method Not Allowed',
      detail: 'Only POST is supported on /api/v1/media/upload.',
      resolution: 'Send a POST request with multipart/form-data ("file") or application/octet-stream + X-File-Name header.',
      instance: '/api/v1/media/upload',
    },
    { Allow: 'POST, OPTIONS' }
  );
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
