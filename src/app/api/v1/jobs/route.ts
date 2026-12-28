import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/security/auth';
import { problemJsonResponse } from '@/lib/agent/problemDetails';
import { getSiteUrl } from '@/lib/agent/siteContent';
import {
  cancelAgentJob,
  getAgentJobSnapshot,
  listAgentJobSnapshots,
  runOrStartSocialMediaTool,
  runOrStartSpotifyTool,
  startAudioTrimMergeJob,
  startCompressMediaJob,
  startConvertMediaJob,
  startMuteVideoJob,
  type AgentJobSnapshot,
} from '@/lib/agent/mediaExecutor';
import { AgentInputError, type AgentMediaInput } from '@/lib/media/remoteMedia';
import { GDriveValidationError } from '@/lib/media/gdrive';
import { WorkloadLimitError } from '@/lib/system/workloadGovernor';
import { sanitizeError } from '@/lib/security/errors';

export const dynamic = 'force-dynamic';

function extractInputs(params: Record<string, any>): AgentMediaInput[] {
  if (Array.isArray(params.inputs) && params.inputs.length > 0) {
    return params.inputs.filter((item): item is AgentMediaInput => Boolean(item && typeof item === 'object'));
  }
  if (params.inputMediaId || params.sourceJobId || params.sourceUrl) {
    return [
      {
        inputMediaId: params.inputMediaId,
        sourceJobId: params.sourceJobId,
        sourceFile: params.sourceFile,
        sourceUrl: params.sourceUrl,
      },
    ];
  }
  return [];
}

function handleJobError(err: unknown, instance: string) {
  if (err instanceof AgentInputError) {
    return problemJsonResponse({
      status: err.status,
      code: err.code,
      title: 'Job Request Error',
      detail: err.message,
      resolution: err.resolution,
      instance,
    });
  }
  if (err instanceof GDriveValidationError) {
    return problemJsonResponse({
      status: err.status,
      code: err.code,
      title: 'Google Drive Validation Error',
      detail: err.message,
      resolution: err.resolution,
      instance,
    });
  }
  if (err instanceof WorkloadLimitError) {
    return problemJsonResponse({
      status: err.status,
      code: 'rate_limit_exceeded',
      title: 'Workload Limit Exceeded',
      detail: err.userMessage,
      resolution: 'Reduce workload size or wait for an active job to finish.',
      instance,
    });
  }
  const sanitized = sanitizeError(err, instance);
  return problemJsonResponse({
    status: sanitized.status,
    code: 'internal_error',
    title: 'Job Processing Error',
    detail: sanitized.error,
    resolution: 'Verify parameters and retry.',
    instance,
  });
}

export async function POST(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to start media jobs.',
      resolution: 'Call GET /api/auth/session and send Authorization: Bearer <token>.',
      instance: '/api/v1/jobs',
    });
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return problemJsonResponse({
      status: 400,
      code: 'invalid_parameter',
      title: 'Invalid JSON Body',
      detail: 'Request body must be valid JSON.',
      resolution: 'Send { "tool": "mute|compress|convert|youtube|trim|spotify", "params": { ... } }.',
      instance: '/api/v1/jobs',
    });
  }

  const tool = typeof body?.tool === 'string' ? body.tool : '';
  const params = body?.params && typeof body.params === 'object' ? body.params : {};
  const waitForCompletion = body?.waitForCompletion !== false;
  const waitTimeoutMs = typeof body?.waitTimeoutMs === 'number' ? body.waitTimeoutMs : 25_000;
  const siteUrl = getSiteUrl();

  try {
    let result: AgentJobSnapshot | Record<string, unknown>;
    if (tool === 'mute') {
      result = await startMuteVideoJob({
        inputs: extractInputs(params),
        mode: params.mode,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else if (tool === 'compress') {
      result = await startCompressMediaJob({
        inputs: extractInputs(params),
        videoCodec: params.videoCodec,
        crf: params.crf,
        videoPreset: params.videoPreset,
        resolution: params.resolution,
        hardwareAccel: params.hardwareAccel,
        audioFormat: params.audioFormat,
        audioBitrate: params.audioBitrate,
        imageFormat: params.imageFormat,
        imageQuality: params.imageQuality,
        maxDimension: params.maxDimension,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else if (tool === 'convert') {
      result = await startConvertMediaJob({
        inputs: extractInputs(params),
        outputFormat: String(params.outputFormat || 'mp4'),
        preset: params.preset,
        startTime: params.startTime,
        endTime: params.endTime,
        stripAudio: params.stripAudio,
        stripMetadata: params.stripMetadata,
        visualizerStyle: params.visualizerStyle,
        visualizerColor: params.visualizerColor,
        visualizerBg: params.visualizerBg,
        companionInput: params.companionInput,
        audioSyncMode: params.audioSyncMode,
        videoStartTime: params.videoStartTime,
        videoEndTime: params.videoEndTime,
        resolution: params.resolution,
        speed: params.speed,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else if (tool === 'youtube') {
      result = await runOrStartSocialMediaTool({
        action: params.action || 'download',
        url: params.url,
        urls: params.urls,
        format: params.format,
        quality: params.quality,
        isPlaylist: params.isPlaylist,
        selectedIndices: params.selectedIndices,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else if (tool === 'trim') {
      result = await startAudioTrimMergeJob({
        inputs: extractInputs(params),
        mode: params.mode || 'trim',
        outputFormat: params.outputFormat,
        startTime: params.startTime,
        endTime: params.endTime,
        fadeIn: params.fadeIn,
        fadeOut: params.fadeOut,
        crossfade: params.crossfade,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else if (tool === 'spotify') {
      result = await runOrStartSpotifyTool({
        action: params.action || 'download',
        url: String(params.url || ''),
        format: params.format,
        quality: params.quality,
        selectedTrackIndices: params.selectedTrackIndices,
        maxTracks: params.maxTracks,
        spotifyClientId: params.spotifyClientId,
        spotifyClientSecret: params.spotifyClientSecret,
        session,
        siteUrl,
        waitForCompletion,
        waitTimeoutMs,
      });
    } else {
      return problemJsonResponse({
        status: 400,
        code: 'invalid_parameter',
        title: 'Unknown Media Tool',
        detail: `Unsupported tool "${tool}".`,
        resolution: 'Pass one of: mute, compress, convert, youtube, trim, spotify.',
        instance: '/api/v1/jobs',
      });
    }

    const statusVal = (result as AgentJobSnapshot).status;
    const httpStatus = statusVal === 'queued' || statusVal === 'processing' || statusVal === 'postprocess' ? 202 : 200;
    return NextResponse.json(result, { status: httpStatus });
  } catch (err: unknown) {
    return handleJobError(err, '/api/v1/jobs');
  }
}

export async function GET(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return problemJsonResponse({
      status: 401,
      code: 'unauthorized',
      title: 'Unauthorized',
      error: 'Unauthorized',
      detail: 'Authentication required to inspect media jobs.',
      resolution: 'Call GET /api/auth/session and send Authorization: Bearer <token>.',
      instance: '/api/v1/jobs',
    });
  }

  const jobId = req.nextUrl?.searchParams?.get('jobId')?.trim();
  if (!jobId) {
    const jobs = listAgentJobSnapshots(session.userId, session.role === 'admin');
    return NextResponse.json({ count: jobs.length, jobs }, { status: 200 });
  }

  try {
    const snap = getAgentJobSnapshot(jobId, session);
    if (!snap) {
      return problemJsonResponse({
        status: 404,
        code: 'tool_not_found',
        title: 'Job Not Found',
        detail: `Job "${jobId}" was not found or has expired.`,
        resolution: 'Call GET /api/v1/jobs without jobId to list your active and recent jobs.',
        instance: `/api/v1/jobs?jobId=${encodeURIComponent(jobId)}`,
      });
    }
    return NextResponse.json(snap, { status: 200 });
  } catch (err: unknown) {
    return handleJobError(err, '/api/v1/jobs');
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
      detail: 'Authentication required to cancel media jobs.',
      resolution: 'Call GET /api/auth/session and send Authorization: Bearer <token>.',
      instance: '/api/v1/jobs',
    });
  }

  const jobId = req.nextUrl?.searchParams?.get('jobId')?.trim();
  if (!jobId) {
    return problemJsonResponse({
      status: 400,
      code: 'invalid_parameter',
      title: 'Missing jobId',
      detail: 'Query parameter "jobId" is required to cancel a job.',
      resolution: 'Send DELETE /api/v1/jobs?jobId=<uuid>.',
      instance: '/api/v1/jobs',
    });
  }

  try {
    const snap = cancelAgentJob(jobId, session);
    if (!snap) {
      return problemJsonResponse({
        status: 404,
        code: 'tool_not_found',
        title: 'Job Not Found',
        detail: `Job "${jobId}" was not found or has expired.`,
        resolution: 'Verify the jobId or call GET /api/v1/jobs to list jobs.',
        instance: `/api/v1/jobs?jobId=${encodeURIComponent(jobId)}`,
      });
    }
    return NextResponse.json({ cancelled: true, jobId: snap.jobId, status: snap.status }, { status: 200 });
  } catch (err: unknown) {
    return handleJobError(err, '/api/v1/jobs');
  }
}
