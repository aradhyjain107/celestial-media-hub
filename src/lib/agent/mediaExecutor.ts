import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthSession } from '../security/auth';
import { registerJobOwner, unregisterJobOwner, verifyJobOwnership } from '../security/auth';
import { sanitizeError, resolveSafeSseMessage } from '../security/errors';
import { env } from '../system/env';
import { createJobDir, cleanupJobDir, markJobActive, markJobInactive, sanitizeFilename, writeInputFile } from '../system/temp';
import {
  acquireWorkloadSlot,
  assertCloudMediaCapability,
  enforceScratchDiskQuota,
  readMemoryTelemetry,
  WorkloadLimitError,
  type WorkloadLane,
} from '../system/workloadGovernor';
import {
  buildAudioVideoSynthesisArgs,
  buildAtempoFilter,
  buildHardwareQualityArgs,
  buildVisualizerSynthesisArgs,
  executeFfmpeg,
  getOptimalFfmpegThreads,
  isEncoderAvailable,
  probeMediaStreams,
  resolveBestHardwareEncoder,
  type MediaStreamInfo,
} from '../media/ffmpeg';
import { buildSoftwareVideoCompressArgs } from '../media/videoCompressArgs';
import { buildFfmpegInputArgs } from '../media/gdrive';
import { decideStrategy, buildStrategyArgs } from '../media/remuxDecision';
import { isPdfFile, convertPdfToImage } from '../media/pdfRasterizer';
import { executeYtdlp, getPlaylistInfo, getVideoInfo } from '../media/ytdlp';
import { resolveSpotifyTracks } from '../media/spotifyMeta';
import { createZipArchive } from '../utils/archive';
import {
  AgentInputError,
  resolveAgentMediaInput,
  type AgentMediaInput,
} from '../media/remoteMedia';
import { isValidMediaUrl } from '../../schemas/youtube';
import { parseCustomSpotifyCredentials } from '../../schemas/spotify';
import { publishMcpNotification, type McpSessionRecord } from './mcpSessions';

export type AgentJobTool = 'mute' | 'compress' | 'convert' | 'youtube' | 'trim' | 'spotify';
export type AgentJobStatus = 'queued' | 'processing' | 'postprocess' | 'done' | 'error' | 'cancelled';

export interface AgentJobFile {
  filename: string;
  sizeBytes: number;
  downloadUrl: string;
}

export interface AgentJobSnapshot {
  jobId: string;
  tool: AgentJobTool;
  status: AgentJobStatus;
  progress: number;
  stage: string;
  createdAt: string;
  updatedAt: string;
  files: AgentJobFile[];
  primaryDownloadUrl?: string;
  metadata?: Record<string, unknown>;
  error?: string;
  pollInstruction?: string;
}

interface AgentJobRecord {
  jobId: string;
  userId: string;
  mcpSessionId?: string;
  tool: AgentJobTool;
  status: AgentJobStatus;
  progress: number;
  stage: string;
  createdAt: number;
  updatedAt: number;
  files: AgentJobFile[];
  primaryDownloadUrl?: string;
  metadata?: Record<string, unknown>;
  error?: string;
  abortController: AbortController;
  completionPromise: Promise<void>;
  cleanupTimer?: NodeJS.Timeout;
}

const MAX_JOBS = 500;
const JOB_TTL_MS = 30 * 60 * 1000;
const DOWNLOAD_TTL_MS = 15 * 60 * 1000;
const STAGED_MEDIA_TTL_MS = 30 * 60 * 1000;

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wma', '.alac']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp', '.tiff', '.heic', '.heif']);
const AUDIO_FORMATS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus']);
const VIDEO_FORMATS = new Set(['mp4', 'mkv', 'mov', 'webm', 'gif']);
const IMAGE_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'avif']);

const JOBS_KEY = Symbol.for('celestial.agentJobs');

function getJobStore(): Map<string, AgentJobRecord> {
  const g = globalThis as Record<symbol, Map<string, AgentJobRecord> | undefined>;
  // eslint-disable-next-line security/detect-object-injection
  if (!g[JOBS_KEY]) {
    // eslint-disable-next-line security/detect-object-injection
    g[JOBS_KEY] = new Map<string, AgentJobRecord>();
  }
  // eslint-disable-next-line security/detect-object-injection
  return g[JOBS_KEY]!;
}

function sweepOldJobs(): void {
  const store = getJobStore();
  const now = Date.now();
  store.forEach((job, id) => {
    if (now - job.updatedAt > JOB_TTL_MS && ['done', 'error', 'cancelled'].includes(job.status)) {
      if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
      store.delete(id);
    }
  });
  if (store.size >= MAX_JOBS) {
    let oldestId: string | null = null;
    let oldestTime = Infinity;
    store.forEach((job, id) => {
      if (job.updatedAt < oldestTime) {
        oldestTime = job.updatedAt;
        oldestId = id;
      }
    });
    if (oldestId) store.delete(oldestId);
  }
}

function scheduleJobDirCleanup(jobId: string, ttlMs: number): NodeJS.Timeout {
  const timer = setTimeout(() => {
    try {
      cleanupJobDir(jobId);
      unregisterJobOwner(jobId);
    } catch {
      // Best-effort cleanup
    }
  }, ttlMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function buildAuthenticatedDownloadUrl(
  siteUrl: string,
  jobId: string,
  filename: string,
  token: string
): string {
  const base = siteUrl.replace(/\/+$/, '');
  return `${base}/api/download?jobId=${encodeURIComponent(jobId)}&file=${encodeURIComponent(filename)}&keep=1&token=${encodeURIComponent(token)}`;
}

function snapshotJob(job: AgentJobRecord): AgentJobSnapshot {
  const snap: AgentJobSnapshot = {
    jobId: job.jobId,
    tool: job.tool,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt).toISOString(),
    files: job.files,
  };
  if (job.primaryDownloadUrl) snap.primaryDownloadUrl = job.primaryDownloadUrl;
  if (job.metadata) snap.metadata = job.metadata;
  if (job.error) snap.error = job.error;
  if (job.status === 'queued' || job.status === 'processing' || job.status === 'postprocess') {
    snap.pollInstruction = `Job is still ${job.status}. Poll celestial_manage_job (action: "status", jobId: "${job.jobId}") or GET /api/v1/jobs?jobId=${job.jobId}.`;
  }
  return snap;
}

function updateJobProgress(job: AgentJobRecord, progress: number, stage: string, status?: AgentJobStatus): void {
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.stage = stage;
  if (status) job.status = status;
  job.updatedAt = Date.now();
  publishMcpNotification(job.mcpSessionId || job.userId, 'notifications/progress', {
    jobId: job.jobId,
    tool: job.tool,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
  });
}

async function consumeMediaSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (evt: { progress?: number; stage?: string; status?: string; error?: string }) => void,
  signal: AbortSignal
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        throw new Error('Job cancelled');
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const jsonPart = trimmed.slice(5).trim();
        if (!jsonPart) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(jsonPart) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof parsed.error === 'string' && parsed.error.length > 0) {
          throw new Error(resolveSafeSseMessage(parsed.error));
        }
        onEvent({
          progress: typeof parsed.progress === 'number' ? parsed.progress : undefined,
          stage: typeof parsed.stage === 'string' ? parsed.stage : undefined,
          status: typeof parsed.status === 'string' ? parsed.status : undefined,
        });
      }
    }
    if (buffer.trim().startsWith('data:')) {
      try {
        const parsed = JSON.parse(buffer.trim().slice(5).trim()) as Record<string, unknown>;
        if (typeof parsed.error === 'string' && parsed.error.length > 0) {
          throw new Error(resolveSafeSseMessage(parsed.error));
        }
      } catch (err) {
        if (err instanceof Error && !err.message.includes('JSON')) throw err;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors after completion
    }
  }
}

function finalizeOutputFiles(
  jobDir: string,
  outputNames: string[],
  siteUrl: string,
  jobId: string,
  token: string
): { files: AgentJobFile[]; primaryDownloadUrl: string } {
  const existing = outputNames.filter((name) => {
    const full = path.resolve(jobDir, name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return full.startsWith(path.resolve(jobDir) + path.sep) && fs.existsSync(full);
  });

  if (existing.length === 0) {
    throw new Error('Processing completed without producing an output file.');
  }

  let primaryName = existing[0];
  if (existing.length > 1) {
    const zipName = `celestial_${jobId.slice(0, 8)}.zip`;
    createZipArchive(jobDir, existing, zipName);
    primaryName = zipName;
  }

  const allNames = existing.length > 1 ? [primaryName, ...existing] : existing;
  const files: AgentJobFile[] = allNames.map((filename) => {
    const full = path.resolve(jobDir, filename);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const sizeBytes = fs.statSync(full).size;
    return {
      filename,
      sizeBytes,
      downloadUrl: buildAuthenticatedDownloadUrl(siteUrl, jobId, filename, token),
    };
  });

  return {
    files,
    primaryDownloadUrl: buildAuthenticatedDownloadUrl(siteUrl, jobId, primaryName, token),
  };
}

function createAndRunJob(
  opts: {
    tool: AgentJobTool;
    lane?: WorkloadLane;
    session: AuthSession;
    mcpSession?: McpSessionRecord | null;
    siteUrl: string;
    initialStage?: string;
    metadata?: Record<string, unknown>;
  },
  runner: (ctx: {
    jobId: string;
    jobDir: string;
    signal: AbortSignal;
    job: AgentJobRecord;
  }) => Promise<{ outputNames: string[]; metadata?: Record<string, unknown> }>
): AgentJobRecord {
  sweepOldJobs();
  const jobId = randomUUID();
  const jobDir = createJobDir(jobId);
  registerJobOwner(jobId, opts.session.userId);
  markJobActive(jobId);

  const abortController = new AbortController();
  const now = Date.now();

  let resolveCompletion!: () => void;
  const completionPromise = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });

  const job: AgentJobRecord = {
    jobId,
    userId: opts.session.userId,
    mcpSessionId: opts.mcpSession?.sessionId,
    tool: opts.tool,
    status: 'queued',
    progress: 0,
    stage: opts.initialStage || 'queued',
    createdAt: now,
    updatedAt: now,
    files: [],
    metadata: opts.metadata,
    abortController,
    completionPromise,
  };

  getJobStore().set(jobId, job);
  opts.mcpSession?.activeJobIds.add(jobId);

  void (async () => {
    let releaseSlot: (() => void) | null = null;
    try {
      updateJobProgress(job, 0, 'waiting_for_slot', 'queued');
      releaseSlot = await acquireWorkloadSlot(abortController.signal, 180_000, opts.lane ?? 'heavy');
      if (abortController.signal.aborted) throw new Error('Job cancelled');

      updateJobProgress(job, 1, 'starting', 'processing');
      const result = await runner({ jobId, jobDir, signal: abortController.signal, job });
      if (abortController.signal.aborted) throw new Error('Job cancelled');

      const { files, primaryDownloadUrl } = finalizeOutputFiles(
        jobDir,
        result.outputNames,
        opts.siteUrl,
        jobId,
        opts.session.token
      );
      job.files = files;
      job.primaryDownloadUrl = primaryDownloadUrl;
      if (result.metadata) {
        job.metadata = { ...(job.metadata || {}), ...result.metadata };
      }
      updateJobProgress(job, 100, 'completed', 'done');
      const isConstrained = readMemoryTelemetry().constrained;
      const ttlMs = isConstrained ? 3 * 60 * 1000 : DOWNLOAD_TTL_MS;
      job.cleanupTimer = scheduleJobDirCleanup(jobId, ttlMs);
      if (isConstrained) enforceScratchDiskQuota();
    } catch (err: unknown) {
      if (abortController.signal.aborted) {
        job.status = 'cancelled';
        job.stage = 'cancelled';
        job.error = 'Job was cancelled.';
      } else if (err instanceof WorkloadLimitError) {
        job.status = 'error';
        job.stage = 'failed';
        job.error = err.userMessage;
      } else if (err instanceof AgentInputError) {
        job.status = 'error';
        job.stage = 'failed';
        job.error = err.message;
      } else {
        const sanitized = sanitizeError(err, `MCP ${opts.tool}`);
        job.status = 'error';
        job.stage = 'failed';
        job.error = sanitized.error;
      }
      job.updatedAt = Date.now();
      publishMcpNotification(job.mcpSessionId || job.userId, 'notifications/progress', {
        jobId: job.jobId,
        tool: job.tool,
        status: job.status,
        progress: job.progress,
        stage: job.stage,
        error: job.error,
      });
      // Clean failed/cancelled job dir promptly
      try {
        cleanupJobDir(jobId);
        unregisterJobOwner(jobId);
      } catch {
        // Best-effort cleanup
      }
    } finally {
      markJobInactive(jobId);
      opts.mcpSession?.activeJobIds.delete(jobId);
      releaseSlot?.();
      resolveCompletion();
    }
  })();

  return job;
}

async function awaitJobWithOptionalTimeout(
  job: AgentJobRecord,
  waitForCompletion: boolean = true,
  waitTimeoutMs: number = 25_000
): Promise<AgentJobSnapshot> {
  if (!waitForCompletion) {
    return snapshotJob(job);
  }
  const clamped = Math.max(1000, Math.min(55_000, waitTimeoutMs));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      job.completionPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, clamped);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return snapshotJob(job);
}

// ── 1. Staged Uploads & Probing ───────────────────────────────────────────────

export async function stageBase64MediaUpload(opts: {
  filename: string;
  base64Data: string;
  session: AuthSession;
}): Promise<{
  mediaId: string;
  filename: string;
  sizeBytes: number;
  mediaInfo: MediaStreamInfo;
  expiresInSeconds: number;
}> {
  const telemetry = readMemoryTelemetry();
  const maxBase64Chars = telemetry.constrained ? 21_000_000 : 70_000_000;
  const rawInput = opts.base64Data.trim();
  const stripped = rawInput.includes(';base64,') ? rawInput.slice(rawInput.indexOf(';base64,') + 8) : rawInput;

  if (!stripped) {
    throw new AgentInputError('base64Data is empty.', 400, 'invalid_parameter');
  }
  if (stripped.length > maxBase64Chars) {
    const limitMB = telemetry.constrained ? 15 : 50;
    throw new AgentInputError(
      `Inline base64 payload exceeds the ${limitMB} MB MCP limit. Stream larger files via POST /api/v1/media/upload instead.`,
      413,
      'invalid_parameter',
      'Use POST /api/v1/media/upload with Content-Type: application/octet-stream and X-File-Name header.'
    );
  }

  const buffer = Buffer.from(stripped, 'base64');
  if (buffer.byteLength === 0) {
    throw new AgentInputError('Decoded base64 payload is empty.', 400, 'invalid_parameter');
  }

  const mediaId = randomUUID();
  const safeName = sanitizeFilename(opts.filename || 'upload.bin');
  const filePath = await writeInputFile(mediaId, safeName, buffer);
  registerJobOwner(mediaId, opts.session.userId);
  const ttlMs = readMemoryTelemetry().constrained ? 5 * 60 * 1000 : STAGED_MEDIA_TTL_MS;
  scheduleJobDirCleanup(mediaId, ttlMs);

  const mediaInfo = await probeMediaStreams(filePath);
  return {
    mediaId,
    filename: path.basename(filePath),
    sizeBytes: buffer.byteLength,
    mediaInfo,
    expiresInSeconds: Math.round(ttlMs / 1000),
  };
}

export async function stageStreamMediaUpload(opts: {
  filename: string;
  stream: ReadableStream<Uint8Array> | File | Blob;
  session: AuthSession;
}): Promise<{
  mediaId: string;
  filename: string;
  sizeBytes: number;
  mediaInfo: MediaStreamInfo;
  expiresInSeconds: number;
}> {
  const mediaId = randomUUID();
  const safeName = sanitizeFilename(opts.filename || 'upload.bin');
  let filePath: string;
  try {
    filePath = await writeInputFile(mediaId, safeName, opts.stream);
  } catch (err) {
    cleanupJobDir(mediaId);
    throw err;
  }

  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const sizeBytes = fs.statSync(filePath).size;
  if (sizeBytes === 0) {
    cleanupJobDir(mediaId);
    throw new AgentInputError('Uploaded file is empty.', 400, 'invalid_parameter');
  }

  registerJobOwner(mediaId, opts.session.userId);
  scheduleJobDirCleanup(mediaId, STAGED_MEDIA_TTL_MS);

  const mediaInfo = await probeMediaStreams(filePath);
  return {
    mediaId,
    filename: path.basename(filePath),
    sizeBytes,
    mediaInfo,
    expiresInSeconds: Math.round(STAGED_MEDIA_TTL_MS / 1000),
  };
}

export async function probeAgentMedia(opts: {
  input: AgentMediaInput;
  session: AuthSession;
}): Promise<{
  filename: string;
  sizeBytes: number;
  isRemote: boolean;
  approxBitrateKbps: number | null;
  streams: MediaStreamInfo;
}> {
  const probeJobId = `probe_${randomUUID()}`;
  try {
    const resolved = await resolveAgentMediaInput(opts.input, probeJobId, opts.session, {
      downloadRemoteToDisk: false,
    });
    const streams = resolved.isRemote && resolved.streamUrl
      ? await probeMediaStreams(resolved.streamUrl, resolved.remoteHeaders)
      : await probeMediaStreams(resolved.localPath!);

    const approxBitrateKbps =
      streams.duration > 0 && resolved.sizeBytes > 0
        ? Math.round((resolved.sizeBytes * 8) / (streams.duration * 1000))
        : null;

    return {
      filename: resolved.filename,
      sizeBytes: resolved.sizeBytes,
      isRemote: resolved.isRemote,
      approxBitrateKbps,
      streams,
    };
  } finally {
    try {
      cleanupJobDir(probeJobId);
    } catch {
      // Best-effort cleanup
    }
  }
}

// ── 2. Real Sample-Based & Heuristic Compression Estimation ───────────────────

export async function estimateAgentCompression(opts: {
  mediaType?: 'video' | 'audio' | 'image';
  inputSizeMB?: number;
  codec?: string;
  crf?: number;
  audioBitrateKbps?: number;
  imageQuality?: number;
  input?: AgentMediaInput;
  session?: AuthSession | null;
}): Promise<{
  mode: 'measured_sample' | 'heuristic';
  mediaType: 'video' | 'audio' | 'image';
  inputSizeMB: number;
  estimatedSizeMB: number;
  savingsPercent: number;
  probedInfo?: MediaStreamInfo;
  note: string;
}> {
  const hasRealInput = Boolean(
    opts.input && (opts.input.inputMediaId || opts.input.sourceJobId || opts.input.sourceUrl)
  );

  if (hasRealInput && opts.session) {
    const estJobId = `est_${randomUUID()}`;
    const estDir = createJobDir(estJobId);
    try {
      const resolved = await resolveAgentMediaInput(opts.input!, estJobId, opts.session, {
        downloadRemoteToDisk: true,
      });
      const localPath = resolved.localPath!;
      const info = await probeMediaStreams(localPath);
      const ext = path.extname(resolved.filename).toLowerCase();
      const detectedType: 'video' | 'audio' | 'image' =
        opts.mediaType ?? (IMAGE_EXTS.has(ext) ? 'image' : info.hasVideo ? 'video' : 'audio');
      const inputSizeMB = Number((resolved.sizeBytes / (1024 * 1024)).toFixed(3));
      const telemetry = readMemoryTelemetry();

      if (detectedType === 'image' && resolved.sizeBytes <= 25 * 1024 * 1024) {
        const imgFmt = opts.codec && ['webp', 'jpeg', 'png', 'avif'].includes(opts.codec) ? opts.codec : 'webp';
        const q = Math.min(100, Math.max(10, opts.imageQuality ?? 80));
        const outName = `sample.${imgFmt === 'jpeg' ? 'jpg' : imgFmt}`;
        const outPath = path.join(estDir, outName);
        const args = ['-i', localPath, '-threads', getOptimalFfmpegThreads()];
        if (imgFmt === 'webp') args.push('-c:v', 'libwebp', '-quality', String(q));
        else if (imgFmt === 'jpeg') args.push('-q:v', String(Math.max(2, Math.round(31 - (q / 100) * 29))));
        else if (imgFmt === 'avif') args.push('-c:v', 'libaom-av1', '-crf', String(Math.round(63 - (q / 100) * 45)), '-still-picture', '1');
        args.push('-y', outPath);
        await consumeMediaSseStream(executeFfmpeg(localPath, args, 1), () => {}, new AbortController().signal);
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const outBytes = fs.statSync(outPath).size;
        const estimatedSizeMB = Number((outBytes / (1024 * 1024)).toFixed(3));
        const savingsPercent = inputSizeMB > 0 ? Math.round((1 - outBytes / resolved.sizeBytes) * 100) : 0;
        return {
          mode: 'measured_sample',
          mediaType: detectedType,
          inputSizeMB,
          estimatedSizeMB,
          savingsPercent,
          probedInfo: info,
          note: 'Measured directly by encoding the source image.',
        };
      }

      if (info.duration >= 1 && (!telemetry.constrained || resolved.sizeBytes <= 60 * 1024 * 1024)) {
        const sampleSec = Math.min(2, info.duration);
        const outExt = detectedType === 'audio' ? (opts.codec === 'flac' ? 'flac' : opts.codec === 'ogg' ? 'ogg' : 'mp3') : 'mp4';
        const outPath = path.join(estDir, `sample.${outExt}`);
        const args: string[] = ['-i', localPath, '-t', String(sampleSec)];

        if (detectedType === 'video') {
          const codec = opts.codec && ['hevc', 'h264', 'av1', 'vp9'].includes(opts.codec) ? opts.codec : 'hevc';
          const crf = Math.min(35, Math.max(18, opts.crf ?? 28));
          const swArgs = await buildSoftwareVideoCompressArgs({
            videoCodec: codec as 'hevc' | 'h264' | 'av1' | 'vp9',
            videoCrf: crf,
            videoPreset: 'ultrafast',
            constrained: telemetry.constrained,
            hasEncoder: isEncoderAvailable,
          });
          args.push(...swArgs, '-c:a', 'aac', '-b:a', '128k', '-y', outPath);
        } else {
          const kbps = opts.audioBitrateKbps ?? 128;
          if (outExt === 'flac') args.push('-c:a', 'flac', '-y', outPath);
          else if (outExt === 'ogg') args.push('-c:a', 'libopus', '-b:a', `${kbps}k`, '-y', outPath);
          else args.push('-c:a', 'libmp3lame', '-b:a', `${kbps}k`, '-y', outPath);
        }

        await consumeMediaSseStream(executeFfmpeg(localPath, args, sampleSec), () => {}, new AbortController().signal);
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const sampleBytes = fs.statSync(outPath).size;
        const estimatedBytes = Math.max(sampleBytes, Math.round((sampleBytes / sampleSec) * info.duration));
        const estimatedSizeMB = Number((estimatedBytes / (1024 * 1024)).toFixed(2));
        const savingsPercent = inputSizeMB > 0 ? Math.round((1 - estimatedBytes / resolved.sizeBytes) * 100) : 0;
        return {
          mode: 'measured_sample',
          mediaType: detectedType,
          inputSizeMB,
          estimatedSizeMB,
          savingsPercent,
          probedInfo: info,
          note: `Measured by encoding a ${sampleSec.toFixed(1)}s slice of the source file and extrapolating across ${info.duration.toFixed(1)}s.`,
        };
      }
    } finally {
      try {
        cleanupJobDir(estJobId);
      } catch {
        // Best-effort cleanup
      }
    }
  }

  // Fallback heuristic mode
  const mediaType = opts.mediaType ?? 'video';
  const inputSizeMB = Number(opts.inputSizeMB ?? 0);
  if (!Number.isFinite(inputSizeMB) || inputSizeMB <= 0) {
    throw new AgentInputError(
      'Provide inputSizeMB (> 0) for heuristic estimation, or an input media resource for measured estimation.',
      400,
      'invalid_parameter'
    );
  }

  let ratio = 0.55;
  if (mediaType === 'video') {
    const crf = Number.isFinite(Number(opts.crf)) ? Math.min(35, Math.max(18, Number(opts.crf))) : 28;
    const codec = opts.codec || 'hevc';
    const baseRatio = Math.max(0.18, Math.min(0.88, 1 - (crf - 16) * 0.032));
    const codecFactor = codec === 'av1' ? 0.82 : codec === 'hevc' ? 0.9 : codec === 'vp9' ? 0.94 : 1.05;
    ratio = Math.max(0.15, Math.min(0.95, baseRatio * codecFactor));
  } else if (mediaType === 'audio') {
    const codec = opts.codec || 'mp3';
    if (codec === 'flac') {
      ratio = 0.65;
    } else {
      const kbps = Number.isFinite(Number(opts.audioBitrateKbps)) ? Number(opts.audioBitrateKbps) : 128;
      ratio = Math.max(0.12, Math.min(0.9, kbps / 320));
    }
  } else {
    const codec = opts.codec || 'webp';
    const quality = Number.isFinite(Number(opts.imageQuality)) ? Math.min(100, Math.max(10, Number(opts.imageQuality))) : 80;
    ratio = codec === 'png' ? 0.85 : Math.max(0.15, Math.min(0.92, (quality / 100) * (codec === 'avif' ? 0.5 : 0.72)));
  }

  return {
    mode: 'heuristic',
    mediaType,
    inputSizeMB,
    estimatedSizeMB: Number((inputSizeMB * ratio).toFixed(2)),
    savingsPercent: Math.round((1 - ratio) * 100),
    note: 'Heuristic estimate; pass inputMediaId, sourceJobId, or sourceUrl for measured sample-slice accuracy.',
  };
}

// ── 3. Tool 02: Video Muter ───────────────────────────────────────────────────

export async function startMuteVideoJob(opts: {
  inputs: AgentMediaInput[];
  mode?: 'remove' | 'silence';
  session: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<AgentJobSnapshot> {
  if (!opts.inputs.length || opts.inputs.length > 20) {
    throw new AgentInputError('inputs must contain between 1 and 20 media items.', 400, 'invalid_parameter');
  }
  const mode = opts.mode === 'silence' ? 'silence' : 'remove';

  const job = createAndRunJob(
    { tool: 'mute', lane: 'fast', session: opts.session, mcpSession: opts.mcpSession, siteUrl: opts.siteUrl, metadata: { mode } },
    async ({ jobId, jobDir, signal, job: activeJob }) => {
      const outputNames: string[] = [];
      for (let i = 0; i < opts.inputs.length; i++) {
        const resolved = await resolveAgentMediaInput(opts.inputs.at(i)!, jobId, opts.session, { workload: 'videoRemux' });
        const inputSrc = resolved.isRemote && resolved.streamUrl ? resolved.streamUrl : resolved.localPath!;
        const info = await probeMediaStreams(inputSrc, resolved.remoteHeaders);
        if (!info.hasVideo) {
          throw new AgentInputError(`Input "${resolved.filename}" contains no video stream.`, 400, 'invalid_parameter');
        }
        const parsed = path.parse(resolved.filename);
        const outName = `muted_${parsed.name}${opts.inputs.length > 1 ? `_${i + 1}` : ''}${parsed.ext || '.mp4'}`;
        const outPath = path.join(jobDir, outName);

        const args = [
          ...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders),
          '-threads',
          getOptimalFfmpegThreads(),
        ];
        if (mode === 'silence') {
          args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100', '-map', '0:v:0?', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest');
        } else {
          args.push('-map', '0:v:0?', '-c:v', 'copy', '-an');
        }
        const outExt = path.extname(outName).toLowerCase();
        if (outExt === '.mp4' || outExt === '.mov' || outExt === '.m4v') {
          args.push('-movflags', '+faststart');
        }
        args.push('-y', outPath);

        const stream = executeFfmpeg(inputSrc, args, info.duration);
        await consumeMediaSseStream(stream, (evt) => {
          if (typeof evt.progress === 'number') {
            const pct = ((i + evt.progress / 100) / opts.inputs.length) * 100;
            updateJobProgress(activeJob, pct, `muting ${resolved.filename}`, 'processing');
          }
        }, signal);
        outputNames.push(outName);
      }
      return { outputNames };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 4. Tool 03: Universal Compressor ──────────────────────────────────────────

export async function startCompressMediaJob(opts: {
  inputs: AgentMediaInput[];
  videoCodec?: 'hevc' | 'h264' | 'av1' | 'vp9';
  crf?: number;
  videoPreset?: 'ultrafast' | 'fast' | 'medium' | 'slow';
  resolution?: 'original' | '1080p' | '720p' | '480p';
  hardwareAccel?: boolean;
  audioFormat?: 'mp3' | 'aac' | 'ogg' | 'flac';
  audioBitrate?: string;
  imageFormat?: 'webp' | 'jpeg' | 'png' | 'avif';
  imageQuality?: number;
  maxDimension?: string;
  session: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<AgentJobSnapshot> {
  if (!opts.inputs.length || opts.inputs.length > 20) {
    throw new AgentInputError('inputs must contain between 1 and 20 media items.', 400, 'invalid_parameter');
  }

  const videoCodec = opts.videoCodec ?? 'hevc';
  const videoCrf = Math.min(35, Math.max(18, Math.round(opts.crf ?? 28)));
  const videoPreset = opts.videoPreset ?? 'medium';
  const resolution = opts.resolution ?? 'original';
  const audioFormat = opts.audioFormat ?? 'mp3';
  const audioBitrate = opts.audioBitrate ?? '128k';
  const imageFormat = opts.imageFormat ?? 'webp';
  const imageQuality = Math.min(100, Math.max(10, Math.round(opts.imageQuality ?? 80)));

  const job = createAndRunJob(
    {
      tool: 'compress',
      session: opts.session,
      mcpSession: opts.mcpSession,
      siteUrl: opts.siteUrl,
      metadata: { videoCodec, videoCrf, resolution, audioFormat, imageFormat },
    },
    async ({ jobId, jobDir, signal, job: activeJob }) => {
      const telemetry = readMemoryTelemetry();
      const outputNames: string[] = [];

      for (let i = 0; i < opts.inputs.length; i++) {
        const resolved = await resolveAgentMediaInput(opts.inputs.at(i)!, jobId, opts.session, { workload: 'videoEncode' });
        const inputSrc = resolved.isRemote && resolved.streamUrl ? resolved.streamUrl : resolved.localPath!;
        const ext = path.extname(resolved.filename).toLowerCase();
        const parsed = path.parse(resolved.filename);
        const suffix = opts.inputs.length > 1 ? `_${i + 1}` : '';

        if (IMAGE_EXTS.has(ext)) {
          const outExt = imageFormat === 'jpeg' ? 'jpg' : imageFormat;
          const outName = `compressed_${parsed.name}${suffix}.${outExt}`;
          const outPath = path.join(jobDir, outName);
          const args = [...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders), '-threads', getOptimalFfmpegThreads()];
          if (opts.maxDimension && opts.maxDimension !== 'original' && /^\d+$/.test(opts.maxDimension)) {
            args.push('-vf', `scale='min(${opts.maxDimension},iw)':-2`);
          }
          if (imageFormat === 'webp') args.push('-c:v', 'libwebp', '-quality', String(imageQuality));
          else if (imageFormat === 'jpeg') args.push('-q:v', String(Math.max(2, Math.round(31 - (imageQuality / 100) * 29))));
          else if (imageFormat === 'avif') args.push('-c:v', 'libaom-av1', '-crf', String(Math.round(63 - (imageQuality / 100) * 45)), '-still-picture', '1');
          args.push('-y', outPath);
          await consumeMediaSseStream(executeFfmpeg(inputSrc, args, 1), () => {}, signal);
          outputNames.push(outName);
          updateJobProgress(activeJob, ((i + 1) / opts.inputs.length) * 100, `compressed ${resolved.filename}`, 'processing');
          continue;
        }

        const info = await probeMediaStreams(inputSrc, resolved.remoteHeaders);
        if (AUDIO_EXTS.has(ext) || (!info.hasVideo && info.hasAudio)) {
          const outName = `compressed_${parsed.name}${suffix}.${audioFormat}`;
          const outPath = path.join(jobDir, outName);
          const args = [...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders), '-threads', getOptimalFfmpegThreads()];
          if (audioFormat === 'flac') args.push('-c:a', 'flac');
          else if (audioFormat === 'ogg') args.push('-c:a', 'libopus', '-b:a', audioBitrate);
          else if (audioFormat === 'aac') args.push('-c:a', 'aac', '-b:a', audioBitrate);
          else args.push('-c:a', 'libmp3lame', '-b:a', audioBitrate);
          args.push('-y', outPath);
          await consumeMediaSseStream(executeFfmpeg(inputSrc, args, info.duration), (evt) => {
            if (typeof evt.progress === 'number') {
              updateJobProgress(activeJob, ((i + evt.progress / 100) / opts.inputs.length) * 100, `compressing ${resolved.filename}`, 'processing');
            }
          }, signal);
          outputNames.push(outName);
          continue;
        }

        assertCloudMediaCapability({ kind: 'videoEncode', durationSec: info.duration });
        const outName = `compressed_${parsed.name}${suffix}.mp4`;
        const outPath = path.join(jobDir, outName);
        const args = [...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders)];

        const hwEncoder = opts.hardwareAccel ? await resolveBestHardwareEncoder(videoCodec) : null;
        if (hwEncoder) {
          args.push(...buildHardwareQualityArgs(hwEncoder, videoCrf));
        } else {
          const swArgs = await buildSoftwareVideoCompressArgs({
            videoCodec,
            videoCrf,
            videoPreset,
            constrained: telemetry.constrained,
            hasEncoder: isEncoderAvailable,
          });
          args.push(...swArgs);
        }

        const vfParts: string[] = [];
        if (resolution === '1080p') vfParts.push('scale=-2:1080');
        else if (resolution === '720p') vfParts.push('scale=-2:720');
        else if (resolution === '480p') vfParts.push('scale=-2:480');
        if (hwEncoder?.includes('vaapi')) vfParts.push('format=nv12,hwupload');
        if (vfParts.length > 0) args.push('-vf', vfParts.join(','));

        args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', outPath);

        await consumeMediaSseStream(executeFfmpeg(inputSrc, args, info.duration), (evt) => {
          if (typeof evt.progress === 'number') {
            updateJobProgress(activeJob, ((i + evt.progress / 100) / opts.inputs.length) * 100, `compressing ${resolved.filename}`, 'processing');
          }
        }, signal);
        outputNames.push(outName);
      }

      return { outputNames };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 5. Tool 04: Universal Converter & Audio-to-Video Studio ───────────────────

export async function startConvertMediaJob(opts: {
  inputs: AgentMediaInput[];
  outputFormat: string;
  preset?: 'auto' | 'high' | 'web' | 'twitter' | 'instagram' | 'tiktok' | 'whatsapp' | 'discord' | 'email';
  startTime?: number;
  endTime?: number;
  stripAudio?: boolean;
  stripMetadata?: boolean;
  visualizerStyle?: 'none' | 'waveform' | 'frequency' | 'circular' | 'minimal' | 'obsidian_pulse' | 'cyber_bars' | 'nebula_spectrum' | 'minimal_wave';
  visualizerColor?: string;
  visualizerBg?: string;
  companionInput?: AgentMediaInput;
  audioSyncMode?: 'fit-audio' | 'fit-video' | 'loop-video' | 'trim-audio';
  videoStartTime?: number;
  videoEndTime?: number;
  resolution?: string;
  speed?: number;
  session: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<AgentJobSnapshot> {
  if (!opts.inputs.length || opts.inputs.length > 20) {
    throw new AgentInputError('inputs must contain between 1 and 20 media items.', 400, 'invalid_parameter');
  }
  const outputFormat = opts.outputFormat.toLowerCase().replace(/^\./, '');
  if (!VIDEO_FORMATS.has(outputFormat) && !AUDIO_FORMATS.has(outputFormat) && !IMAGE_FORMATS.has(outputFormat)) {
    throw new AgentInputError(`Unsupported outputFormat "${outputFormat}".`, 400, 'invalid_parameter');
  }

  const preset = opts.preset ?? 'auto';
  const colorRe = /^#[0-9a-fA-F]{6}$/;
  const visualizerColor = opts.visualizerColor && colorRe.test(opts.visualizerColor) ? opts.visualizerColor : undefined;
  const visualizerBg = opts.visualizerBg && colorRe.test(opts.visualizerBg) ? opts.visualizerBg : undefined;

  const isFastConvert =
    AUDIO_FORMATS.has(outputFormat) ||
    IMAGE_FORMATS.has(outputFormat) ||
    ((preset === 'auto' || preset === 'high') && !opts.visualizerStyle && !opts.companionInput && outputFormat !== 'gif');

  const job = createAndRunJob(
    {
      tool: 'convert',
      lane: isFastConvert ? 'fast' : 'heavy',
      session: opts.session,
      mcpSession: opts.mcpSession,
      siteUrl: opts.siteUrl,
      metadata: { outputFormat, preset, visualizerStyle: opts.visualizerStyle },
    },
    async ({ jobId, jobDir, signal, job: activeJob }) => {
      const outputNames: string[] = [];

      let resolvedCompanion: { localPath: string; duration: number } | null = null;
      if (opts.companionInput) {
        const comp = await resolveAgentMediaInput(opts.companionInput, jobId, opts.session, {
          downloadRemoteToDisk: true,
          workload: 'videoEncode',
        });
        const compInfo = await probeMediaStreams(comp.localPath!);
        if (!compInfo.hasVideo) {
          throw new AgentInputError('companionInput contains no video stream.', 400, 'invalid_parameter');
        }
        resolvedCompanion = { localPath: comp.localPath!, duration: compInfo.duration };
      }

      for (let i = 0; i < opts.inputs.length; i++) {
        const resolved = await resolveAgentMediaInput(opts.inputs.at(i)!, jobId, opts.session, {
          downloadRemoteToDisk: Boolean(opts.companionInput || (opts.visualizerStyle && opts.visualizerStyle !== 'none')),
          workload: AUDIO_FORMATS.has(outputFormat) ? 'audio' : IMAGE_FORMATS.has(outputFormat) ? 'photo' : 'videoEncode',
        });
        const inputSrc = resolved.isRemote && resolved.streamUrl ? resolved.streamUrl : resolved.localPath!;
        const parsed = path.parse(resolved.filename);
        const suffix = opts.inputs.length > 1 ? `_${i + 1}` : '';
        const outName = `converted_${parsed.name}${suffix}.${outputFormat}`;
        const outPath = path.join(jobDir, outName);

        // PDF rasterization path
        if (!resolved.isRemote && isPdfFile(resolved.filename) && IMAGE_FORMATS.has(outputFormat)) {
          const pdfOut = await convertPdfToImage(inputSrc, outPath, outputFormat);
          for (const p of pdfOut) outputNames.push(path.basename(p));
          updateJobProgress(activeJob, ((i + 1) / opts.inputs.length) * 100, `rasterized ${resolved.filename}`, 'processing');
          continue;
        }

        const info = await probeMediaStreams(inputSrc, resolved.remoteHeaders);
        const isVideoOutput = VIDEO_FORMATS.has(outputFormat);
        const isAudioInput = !info.hasVideo && info.hasAudio;

        // Audio-to-Video Companion Video Overlay synthesis
        if (isVideoOutput && isAudioInput && resolvedCompanion) {
          assertCloudMediaCapability({ kind: 'videoEncode', durationSec: info.duration });
          const synth = buildAudioVideoSynthesisArgs({
            audioPath: inputSrc,
            videoPath: resolvedCompanion.localPath,
            outputPath: outPath,
            outputFormat,
            videoStartTime: opts.videoStartTime,
            videoEndTime: opts.videoEndTime,
            audioDuration: info.duration,
            videoDuration: resolvedCompanion.duration,
            audioSyncMode: opts.audioSyncMode ?? 'fit-audio',
            resolution: opts.resolution ?? '720p',
            preset,
            speed: opts.speed ?? 1.0,
          });
          await consumeMediaSseStream(executeFfmpeg(inputSrc, synth.args, synth.targetDuration), (evt) => {
            if (typeof evt.progress === 'number') {
              updateJobProgress(activeJob, ((i + evt.progress / 100) / opts.inputs.length) * 100, `synthesizing A2V overlay`, 'processing');
            }
          }, signal);
          outputNames.push(outName);
          continue;
        }

        // Audio-to-Video Visualizer synthesis
        if (isVideoOutput && isAudioInput) {
          assertCloudMediaCapability({ kind: 'videoEncode', durationSec: info.duration });
          const synth = buildVisualizerSynthesisArgs({
            audioPath: inputSrc,
            outputPath: outPath,
            outputFormat,
            audioDuration: info.duration,
            visualizerStyle: opts.visualizerStyle && opts.visualizerStyle !== 'none' ? opts.visualizerStyle : 'obsidian_pulse',
            visualizerColor,
            visualizerBg,
            resolution: opts.resolution ?? '720p',
            preset,
            speed: opts.speed ?? 1.0,
          });
          await consumeMediaSseStream(executeFfmpeg(inputSrc, synth.args, synth.targetDuration), (evt) => {
            if (typeof evt.progress === 'number') {
              updateJobProgress(activeJob, ((i + evt.progress / 100) / opts.inputs.length) * 100, `synthesizing visualizer`, 'processing');
            }
          }, signal);
          outputNames.push(outName);
          continue;
        }

        if (outputFormat === 'gif') {
          const clipDur = (opts.endTime && opts.startTime !== undefined)
            ? Math.max(0.1, opts.endTime - opts.startTime)
            : info.duration;
          assertCloudMediaCapability({ kind: 'gif', durationSec: clipDur });
        }

        const args: string[] = [
          ...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders),
          '-threads',
          getOptimalFfmpegThreads(),
        ];

        if (typeof opts.startTime === 'number' && opts.startTime > 0) {
          args.push('-ss', String(opts.startTime));
        }
        if (typeof opts.endTime === 'number' && opts.endTime > (opts.startTime ?? 0)) {
          args.push('-to', String(opts.endTime));
        }

        const canUseSmartStrategy =
          isVideoOutput &&
          outputFormat !== 'gif' &&
          (preset === 'auto' || preset === 'high') &&
          !opts.speed;

        if (canUseSmartStrategy) {
          const convOpts = {
            speed: 1,
            resolution: opts.resolution || 'original',
            stripAudio: Boolean(opts.stripAudio),
            stripMetadata: Boolean(opts.stripMetadata),
            outputFormat,
            isGif: false,
            isImage: false,
          };
          const strategy = decideStrategy(info, convOpts);
          const stratArgs = buildStrategyArgs(strategy.strategy, convOpts);
          args.push(...stratArgs);
        } else if (outputFormat === 'gif') {
          args.push(
            '-vf',
            'fps=15,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
            '-loop',
            '0'
          );
        } else if (AUDIO_FORMATS.has(outputFormat)) {
          if (opts.speed && opts.speed !== 1.0) {
            args.push('-af', buildAtempoFilter(opts.speed));
          }
          if (outputFormat === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '192k');
          else if (outputFormat === 'flac') args.push('-c:a', 'flac');
          else if (outputFormat === 'wav') args.push('-c:a', 'pcm_s16le');
          else if (outputFormat === 'ogg' || outputFormat === 'opus') args.push('-c:a', 'libopus', '-b:a', '128k');
          else args.push('-c:a', 'aac', '-b:a', '192k');
        } else if (IMAGE_FORMATS.has(outputFormat)) {
          if (outputFormat === 'webp') args.push('-c:v', 'libwebp', '-quality', '85');
          else if (outputFormat === 'avif') args.push('-c:v', 'libaom-av1', '-crf', '30', '-still-picture', '1');
        } else if (outputFormat === 'webm') {
          args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-c:a', 'libopus');
        } else {
          const hwH264 = await resolveBestHardwareEncoder('h264');
          if (preset === 'instagram' || preset === 'tiktok') {
            args.push('-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2');
          } else if (preset === 'discord') {
            args.push('-vf', 'scale=-2:720');
          } else if (preset === 'whatsapp') {
            args.push('-vf', 'scale=-2:480');
          } else if (preset === 'email') {
            args.push('-vf', 'scale=-2:360');
          }
          if (hwH264) {
            args.push(...buildHardwareQualityArgs(hwH264, 24));
          } else {
            args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p');
          }
          if (!opts.stripAudio) args.push('-c:a', 'aac', '-b:a', '128k');
          args.push('-movflags', '+faststart');
        }

        if (opts.stripAudio && !args.includes('-an') && !AUDIO_FORMATS.has(outputFormat)) args.push('-an');
        if (opts.stripMetadata && !args.includes('-map_metadata')) args.push('-map_metadata', '-1');
        args.push('-y', outPath);

        const targetDur = typeof opts.endTime === 'number' && opts.endTime > (opts.startTime ?? 0)
          ? opts.endTime - (opts.startTime ?? 0)
          : info.duration;

        await consumeMediaSseStream(executeFfmpeg(inputSrc, args, targetDur), (evt) => {
          if (typeof evt.progress === 'number') {
            updateJobProgress(activeJob, ((i + evt.progress / 100) / opts.inputs.length) * 100, `converting ${resolved.filename}`, 'processing');
          }
        }, signal);
        outputNames.push(outName);
      }

      return { outputNames };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 6. Tool 05: YouTube & Instagram Downloader ────────────────────────────────

export async function runOrStartSocialMediaTool(opts: {
  action: 'info' | 'playlist_info' | 'download';
  url?: string;
  urls?: string[];
  format?: 'mp4' | 'mp3' | 'm4a' | 'wav';
  quality?: 'best' | '1080p' | '720p' | '480p' | '128' | '192' | '256' | '320';
  isPlaylist?: boolean;
  selectedIndices?: number[];
  session?: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<Record<string, unknown> | AgentJobSnapshot> {
  const urlList = opts.urls && opts.urls.length > 0 ? opts.urls : (opts.url ? [opts.url] : []);
  if (urlList.length === 0) {
    throw new AgentInputError('Provide url or urls for YouTube/Instagram.', 400, 'invalid_parameter');
  }
  for (const u of urlList) {
    if (!isValidMediaUrl(u)) {
      throw new AgentInputError(
        'Only valid YouTube and Instagram URLs are allowed.',
        400,
        'forbidden',
        'Pass https://www.youtube.com/..., https://youtu.be/..., or https://www.instagram.com/...'
      );
    }
  }

  if (opts.action === 'info') {
    const info = await getVideoInfo(urlList[0]);
    return { action: 'info', url: urlList[0], info };
  }

  if (opts.action === 'playlist_info') {
    const tracks = await getPlaylistInfo(urlList[0]);
    return { action: 'playlist_info', url: urlList[0], count: tracks.length, tracks };
  }

  if (!opts.session) {
    throw new AgentInputError('Authentication required to download media.', 401, 'unauthorized');
  }

  const format = opts.format ?? 'mp4';
  const quality = opts.quality ?? (format === 'mp4' ? '720p' : '192');
  const isPlaylist = Boolean(opts.isPlaylist);

  assertCloudMediaCapability({
    kind: 'youtube',
    batchCount: isPlaylist && urlList.length === 1 && opts.selectedIndices?.length
      ? opts.selectedIndices.length
      : urlList.length,
    format,
    quality,
  });

  const job = createAndRunJob(
    {
      tool: 'youtube',
      session: opts.session,
      mcpSession: opts.mcpSession,
      siteUrl: opts.siteUrl,
      metadata: { count: urlList.length, format, quality, isPlaylist },
    },
    async ({ jobDir, signal, job: activeJob }) => {
      const outputTemplate = urlList.length > 1 ? '%(title).120s [%(id)s].%(ext)s' : '%(title)s.%(ext)s';
      const baseArgs = ['-P', jobDir, '-o', outputTemplate];

      if (format === 'mp3' || format === 'm4a' || format === 'wav') {
        baseArgs.push('-x', '--audio-format', format);
        if (/^\d+$/.test(quality)) {
          baseArgs.push('--audio-quality', `${quality}K`);
        }
      } else {
        if (quality === '1080p') baseArgs.push('-f', 'bestvideo[height<=1080]+bestaudio/best');
        else if (quality === '720p') baseArgs.push('-f', 'bestvideo[height<=720]+bestaudio/best');
        else if (quality === '480p') baseArgs.push('-f', 'bestvideo[height<=480]+bestaudio/best');
        else baseArgs.push('-f', 'bestvideo+bestaudio/best');
        baseArgs.push('--merge-output-format', 'mp4');
      }

      if (!isPlaylist) {
        baseArgs.push('--no-playlist');
      } else {
        baseArgs.push('--yes-playlist', '-i');
        if (urlList.length === 1 && opts.selectedIndices?.length) {
          baseArgs.push('--playlist-items', opts.selectedIndices.map((idx) => idx + 1).join(','));
        }
      }

      for (let i = 0; i < urlList.length; i++) {
        const stream = executeYtdlp(jobDir, urlList.at(i)!, baseArgs);
        await consumeMediaSseStream(stream, (evt) => {
          const pct = typeof evt.progress === 'number'
            ? ((i + evt.progress / 100) / urlList.length) * 100
            : activeJob.progress;
          const status = evt.stage === 'postprocess' ? 'postprocess' : 'processing';
          updateJobProgress(activeJob, pct, evt.stage || `downloading ${i + 1}/${urlList.length}`, status);
        }, signal);
      }

      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const files = fs.readdirSync(jobDir).filter((name) => {
        if (name.endsWith('.part') || name.endsWith('.ytdl') || name.endsWith('.tmp')) return false;
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        return fs.statSync(path.join(jobDir, name)).isFile();
      });

      return { outputNames: files };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 7. Tool 06: Audio Trimmer & Merger ────────────────────────────────────────

export async function startAudioTrimMergeJob(opts: {
  inputs: AgentMediaInput[];
  mode: 'trim' | 'merge';
  outputFormat?: 'mp3' | 'wav' | 'flac' | 'm4a' | 'aac' | 'ogg';
  startTime?: number;
  endTime?: number;
  fadeIn?: number;
  fadeOut?: number;
  crossfade?: number;
  session: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<AgentJobSnapshot> {
  if (!opts.inputs.length || opts.inputs.length > 20) {
    throw new AgentInputError('inputs must contain between 1 and 20 audio items.', 400, 'invalid_parameter');
  }
  if (opts.mode === 'merge' && opts.inputs.length < 2) {
    throw new AgentInputError('merge mode requires at least 2 input audio files.', 400, 'invalid_parameter');
  }

  const outputFormat = opts.outputFormat ?? 'mp3';
  const getCodecArgs = (fmt: string): string[] => {
    if (fmt === 'flac') return ['-c:a', 'flac'];
    if (fmt === 'wav') return ['-c:a', 'pcm_s16le'];
    if (fmt === 'ogg') return ['-c:a', 'libopus', '-b:a', '128k'];
    if (fmt === 'm4a' || fmt === 'aac') return ['-c:a', 'aac', '-b:a', '192k'];
    return ['-c:a', 'libmp3lame', '-b:a', '192k'];
  };

  const job = createAndRunJob(
    {
      tool: 'trim',
      lane: 'fast',
      session: opts.session,
      mcpSession: opts.mcpSession,
      siteUrl: opts.siteUrl,
      metadata: { mode: opts.mode, outputFormat },
    },
    async ({ jobId, jobDir, signal, job: activeJob }) => {
      if (opts.mode === 'trim') {
        const resolved = await resolveAgentMediaInput(opts.inputs[0], jobId, opts.session, { workload: 'audio' });
        const inputSrc = resolved.isRemote && resolved.streamUrl ? resolved.streamUrl : resolved.localPath!;
        const info = await probeMediaStreams(inputSrc, resolved.remoteHeaders);
        const start = typeof opts.startTime === 'number' && opts.startTime >= 0 ? opts.startTime : 0;
        const end = typeof opts.endTime === 'number' && opts.endTime > start ? opts.endTime : info.duration;
        const clipDuration = Math.max(0.1, end - start);

        const parsed = path.parse(resolved.filename);
        const outName = `trimmed_${parsed.name}.${outputFormat}`;
        const outPath = path.join(jobDir, outName);

        const args = [...buildFfmpegInputArgs(inputSrc, resolved.isRemote, resolved.remoteHeaders), '-threads', getOptimalFfmpegThreads()];
        if (start > 0) args.push('-ss', String(start));
        if (opts.endTime !== undefined && opts.endTime > start) args.push('-to', String(opts.endTime));

        const af: string[] = [];
        if (typeof opts.fadeIn === 'number' && opts.fadeIn > 0) af.push(`afade=t=in:st=0:d=${opts.fadeIn}`);
        if (typeof opts.fadeOut === 'number' && opts.fadeOut > 0) {
          af.push(`afade=t=out:st=${Math.max(0, clipDuration - opts.fadeOut)}:d=${opts.fadeOut}`);
        }
        if (af.length > 0) args.push('-af', af.join(','));
        args.push(...getCodecArgs(outputFormat), '-y', outPath);

        await consumeMediaSseStream(executeFfmpeg(inputSrc, args, clipDuration), (evt) => {
          if (typeof evt.progress === 'number') updateJobProgress(activeJob, evt.progress, 'trimming audio', 'processing');
        }, signal);
        return { outputNames: [outName] };
      }

      // Merge mode with normalized PCM filter_complex concat (handles mixed formats/sample rates)
      const resolvedList = [];
      let totalDuration = 0;
      for (const item of opts.inputs) {
        const res = await resolveAgentMediaInput(item, jobId, opts.session, { downloadRemoteToDisk: true, workload: 'audio' });
        const info = await probeMediaStreams(res.localPath!);
        totalDuration += Math.max(0, info.duration);
        resolvedList.push(res);
      }

      const outName = `merged_audio.${outputFormat}`;
      const outPath = path.join(jobDir, outName);
      const args: string[] = ['-threads', getOptimalFfmpegThreads()];
      for (const res of resolvedList) {
        args.push('-i', res.localPath!);
      }

      const crossfade = typeof opts.crossfade === 'number' && opts.crossfade > 0 ? opts.crossfade : 0;
      const filters: string[] = [];
      for (let i = 0; i < resolvedList.length; i++) {
        filters.push(`[${i}:a]aformat=sample_rates=44100:channel_layouts=stereo[a${i}]`);
      }
      if (crossfade > 0 && resolvedList.length >= 2) {
        let prev = '[a0]';
        for (let i = 1; i < resolvedList.length; i++) {
          const outLabel = i === resolvedList.length - 1 ? '[outa]' : `[cf${i}]`;
          filters.push(`${prev}[a${i}]acrossfade=d=${crossfade}:c1=tri:c2=tri${outLabel}`);
          prev = outLabel;
        }
      } else {
        const inputsLabel = resolvedList.map((_, i) => `[a${i}]`).join('');
        filters.push(`${inputsLabel}concat=n=${resolvedList.length}:v=0:a=1[outa]`);
      }

      args.push('-filter_complex', filters.join(';'), '-map', '[outa]', ...getCodecArgs(outputFormat), '-y', outPath);

      await consumeMediaSseStream(executeFfmpeg(resolvedList[0].localPath!, args, totalDuration), (evt) => {
        if (typeof evt.progress === 'number') updateJobProgress(activeJob, evt.progress, 'merging audio', 'processing');
      }, signal);
      return { outputNames: [outName] };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 8. Tool 07: Spotify Converter ─────────────────────────────────────────────

export async function runOrStartSpotifyTool(opts: {
  action: 'inspect' | 'download';
  url: string;
  format?: 'mp3' | 'm4a' | 'wav';
  quality?: '128' | '192' | '256' | '320';
  selectedTrackIndices?: number[];
  maxTracks?: number;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
  session?: AuthSession;
  mcpSession?: McpSessionRecord | null;
  siteUrl: string;
  waitForCompletion?: boolean;
  waitTimeoutMs?: number;
}): Promise<Record<string, unknown> | AgentJobSnapshot> {
  const credsResult = parseCustomSpotifyCredentials(opts.spotifyClientId, opts.spotifyClientSecret);
  if (!credsResult.ok) {
    throw new AgentInputError(credsResult.error, 400, 'invalid_parameter');
  }
  const collection = await resolveSpotifyTracks(opts.url, credsResult.credentials);

  if (opts.action === 'inspect') {
    return {
      action: 'inspect',
      title: collection.title,
      type: collection.type,
      count: collection.tracks.length,
      tracks: collection.tracks,
    };
  }

  if (!opts.session) {
    throw new AgentInputError('Authentication required to convert Spotify tracks.', 401, 'unauthorized');
  }

  let selectedTracks = collection.tracks;
  if (opts.selectedTrackIndices && opts.selectedTrackIndices.length > 0) {
    selectedTracks = opts.selectedTrackIndices
      .filter((idx) => idx >= 0 && idx < collection.tracks.length)
      .map((idx) => collection.tracks.at(idx)!);
  }
  if (typeof opts.maxTracks === 'number' && opts.maxTracks > 0) {
    selectedTracks = selectedTracks.slice(0, opts.maxTracks);
  }
  if (selectedTracks.length === 0) {
    throw new AgentInputError('No matching tracks found to convert.', 400, 'invalid_parameter');
  }

  assertCloudMediaCapability({ kind: 'spotify', batchCount: selectedTracks.length });

  const format = opts.format ?? 'mp3';
  const quality = opts.quality ?? '320';

  const job = createAndRunJob(
    {
      tool: 'spotify',
      session: opts.session,
      mcpSession: opts.mcpSession,
      siteUrl: opts.siteUrl,
      metadata: { title: collection.title, trackCount: selectedTracks.length, format, quality },
    },
    async ({ jobDir, signal, job: activeJob }) => {
      for (let i = 0; i < selectedTracks.length; i++) {
        const track = selectedTracks.at(i)!;
        const safeTrackName = sanitizeFilename(track.name).slice(0, 100);
        const args = ['-P', jobDir, '-o', `${safeTrackName}.%(ext)s`, '-x', '--audio-format', format];
        if (format !== 'wav') {
          args.push('--audio-quality', `${quality}K`);
        }
        const stream = executeYtdlp(jobDir, `ytsearch1:${track.name}`, args);
        await consumeMediaSseStream(stream, (evt) => {
          const pct = typeof evt.progress === 'number'
            ? ((i + evt.progress / 100) / selectedTracks.length) * 100
            : activeJob.progress;
          updateJobProgress(activeJob, pct, `track ${i + 1}/${selectedTracks.length}: ${track.name}`, evt.stage === 'postprocess' ? 'postprocess' : 'processing');
        }, signal);
      }

      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const files = fs.readdirSync(jobDir).filter((name) => {
        if (name.endsWith('.part') || name.endsWith('.ytdl') || name.endsWith('.tmp')) return false;
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        return fs.statSync(path.join(jobDir, name)).isFile();
      });

      return { outputNames: files };
    }
  );

  return awaitJobWithOptionalTimeout(job, opts.waitForCompletion, opts.waitTimeoutMs);
}

// ── 9. Job Management & Cancellation ──────────────────────────────────────────

export function getAgentJobSnapshot(jobId: string, session: AuthSession): AgentJobSnapshot | null {
  const job = getJobStore().get(jobId);
  if (!job) return null;
  if (!verifyJobOwnership(jobId, session) && job.userId !== session.userId && session.role !== 'admin') {
    throw new AgentInputError('Forbidden: you do not own this job.', 403, 'forbidden');
  }
  return snapshotJob(job);
}

export function listAgentJobSnapshots(userId: string, isAdmin: boolean = false): AgentJobSnapshot[] {
  sweepOldJobs();
  const results: AgentJobSnapshot[] = [];
  getJobStore().forEach((job) => {
    if (isAdmin || job.userId === userId) {
      results.push(snapshotJob(job));
    }
  });
  results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return results;
}

export function cancelAgentJob(jobId: string, session: AuthSession): AgentJobSnapshot | null {
  const job = getJobStore().get(jobId);
  if (!job) return null;
  if (!verifyJobOwnership(jobId, session) && job.userId !== session.userId && session.role !== 'admin') {
    throw new AgentInputError('Forbidden: you do not own this job.', 403, 'forbidden');
  }
  if (!job.abortController.signal.aborted && !['done', 'error', 'cancelled'].includes(job.status)) {
    job.abortController.abort();
    job.status = 'cancelled';
    job.stage = 'cancelled';
    job.updatedAt = Date.now();
  }
  return snapshotJob(job);
}

export function cancelAgentJobBySystem(jobId: string, userId: string): void {
  const job = getJobStore().get(jobId);
  if (!job || job.userId !== userId) return;
  if (!job.abortController.signal.aborted && !['done', 'error', 'cancelled'].includes(job.status)) {
    job.abortController.abort();
    job.status = 'cancelled';
    job.stage = 'cancelled';
    job.updatedAt = Date.now();
  }
}

export { env };
