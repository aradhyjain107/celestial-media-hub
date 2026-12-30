import { NextRequest, NextResponse } from 'next/server';
import { TrimInputSchema } from '../../../schemas/trim';
import { executeFfmpeg, getMediaDuration, probeMediaStreams } from '../../../lib/media/ffmpeg';
import { writeInputFile, createJobDir, cleanupJobDir } from '../../../lib/system/temp';
import { randomUUID } from 'crypto';
import path from 'node:path';
import fs from 'node:fs';
import { verifyAuth, registerJobOwner } from '../../../lib/security/auth';
import { enforceUploadRouteSecurity, handleUploadRouteOptions } from '../../../lib/security/uploadRouteSecurity';
import { sanitizeError, sanitizeSseError } from '../../../lib/security/errors';
import { getServerHardwareProfile } from '../../../lib/system/serverHardwareProfiler';
import {
  acquirePreBodyWorkloadSlot,
  acquireWorkloadSlot,
  assertRequestSizeAllowed,
  WorkloadLimitError,
} from '../../../lib/system/workloadGovernor';
import {
  parseFormDataGDriveEntries,
  resolveGoogleDriveStream,
  computeGdriveHardwareLimits,
  assertGdriveWorkloadAllowed,
  buildFfmpegInputArgs,
  GDriveValidationError,
} from '../../../lib/media/gdrive';

export const dynamic = 'force-dynamic';
export { handleUploadRouteOptions as OPTIONS };

export async function POST(req: NextRequest) {
  const secBlock = enforceUploadRouteSecurity(req, '/api/audio-trim');
  if (secBlock) return secBlock;

  const session = verifyAuth(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const masterJobId = randomUUID();
  registerJobOwner(masterJobId, session.userId);
  let preReleaseSlot: (() => void) | null = null;
  let slotTransferredToStream = false;
  try {
    assertRequestSizeAllowed(req);
    preReleaseSlot = await acquirePreBodyWorkloadSlot({
      req,
      userId: session.userId,
      lane: 'fast',
    });
    const contentType = req.headers?.get?.('content-type') || '';
    const isOctetStream =
      Boolean(req.headers?.get?.('x-file-name')) || contentType.includes('application/octet-stream');

    let mode: 'trim' | 'merge' = 'trim';
    let outputFormat = 'mp3';
    let startTime: number | undefined;
    let endTime: number | undefined;
    let fadeIn: number | undefined;
    let fadeOut: number | undefined;
    let crossfade: number | undefined;
    let rawFiles: File[] = [];
    let rawGDrive: ReturnType<typeof parseFormDataGDriveEntries> = [];
    let streamFilename = '';

    if (isOctetStream) {
      streamFilename = decodeURIComponent(req.headers.get('x-file-name') || 'audio.mp3');
      mode = (req.headers.get('x-trim-mode') === 'merge' ? 'merge' : 'trim');
      outputFormat = req.headers.get('x-output-format') || 'mp3';
      const sRaw = req.headers.get('x-start-time');
      const eRaw = req.headers.get('x-end-time');
      const fiRaw = req.headers.get('x-fade-in');
      const foRaw = req.headers.get('x-fade-out');
      if (sRaw) startTime = parseFloat(sRaw);
      if (eRaw) endTime = parseFloat(eRaw);
      if (fiRaw) fadeIn = parseFloat(fiRaw);
      if (foRaw) fadeOut = parseFloat(foRaw);
      if (!req.body) return NextResponse.json({ error: 'No file stream provided' }, { status: 400 });
    } else {
      const formData = await req.formData();
      mode = formData.get('mode') as 'trim' | 'merge';
      outputFormat = (formData.get('outputFormat') as string) || 'mp3';

      const startTimeRaw = formData.get('startTime') as string;
      const endTimeRaw = formData.get('endTime') as string;
      startTime = startTimeRaw !== null && startTimeRaw !== undefined && startTimeRaw !== '' ? parseFloat(startTimeRaw) : undefined;
      endTime = endTimeRaw !== null && endTimeRaw !== undefined && endTimeRaw !== '' ? parseFloat(endTimeRaw) : undefined;

      const fadeInRaw = formData.get('fadeIn') as string;
      const fadeOutRaw = formData.get('fadeOut') as string;
      fadeIn = fadeInRaw !== null && fadeInRaw !== undefined && fadeInRaw !== '' ? parseFloat(fadeInRaw) : undefined;
      fadeOut = fadeOutRaw !== null && fadeOutRaw !== undefined && fadeOutRaw !== '' ? parseFloat(fadeOutRaw) : undefined;
      const crossfadeRaw = formData.get('crossfade') as string;
      crossfade = crossfadeRaw !== null && crossfadeRaw !== undefined && crossfadeRaw !== '' ? parseFloat(crossfadeRaw) : undefined;

      rawFiles = formData.getAll('files') as File[];
      rawGDrive = parseFormDataGDriveEntries(formData);
      if (rawFiles.length === 0 && rawGDrive.length === 0) return NextResponse.json({ error: 'No files provided' }, { status: 400 });
    }

    const payload = {
      mode,
      outputFormat,
      startTime,
      endTime,
      fadeIn,
      fadeOut,
      crossfade,
      files: isOctetStream
        ? [{ filename: streamFilename, size: 1024, mimetype: 'application/octet-stream', order: 0 }]
        : rawFiles.map((f, i) => ({ filename: f.name, size: f.size, mimetype: f.type, order: i })),
      ...(rawGDrive.length > 0 ? { gdriveUrls: rawGDrive } : {}),
    };

    const validation = TrimInputSchema.safeParse(payload);
    if (!validation.success) return NextResponse.json({ error: validation.error.format() }, { status: 400 });

    const masterDir = createJobDir(masterJobId);
    ((globalThis as any)[Symbol.for('celestial.activeJobDirs')] ??= new Set<string>()).add(masterJobId);
    interface TrimInputEntry {
      source: string;
      displayName: string;
      isRemote: boolean;
      remoteHeaders?: string;
      maxOutputBytes?: number | null;
    }
    const inputEntries: TrimInputEntry[] = [];
    const seenInputNames = new Set<string>();
    for (let idx = 0; idx < rawFiles.length; idx++) {
      // eslint-disable-next-line security/detect-object-injection
      const f = rawFiles[idx];
      let safeName = f.name;
      if (seenInputNames.has(safeName)) {
        const parsedName = path.parse(safeName);
        safeName = `${parsedName.name}_${idx + 1}${parsedName.ext}`;
      }
      seenInputNames.add(safeName);
      inputEntries.push({
        source: await writeInputFile(masterJobId, safeName, f),
        displayName: safeName,
        isRemote: false,
      });
    }

    if (rawGDrive.length > 0) {
      const profile = await getServerHardwareProfile();
      const hw = computeGdriveHardwareLimits(profile);
      for (let gIdx = 0; gIdx < rawGDrive.length; gIdx++) {
        // eslint-disable-next-line security/detect-object-injection
        const entry = rawGDrive[gIdx];
        const resolved = await resolveGoogleDriveStream(entry.url);
        assertGdriveWorkloadAllowed(resolved, hw, 'audio');
        let safeName = resolved.filename;
        if (seenInputNames.has(safeName)) {
          const parsedName = path.parse(safeName);
          safeName = `${parsedName.name}_drive_${gIdx + 1}${parsedName.ext}`;
        }
        seenInputNames.add(safeName);
        inputEntries.push({
          source: resolved.streamUrl,
          displayName: safeName,
          isRemote: true,
          remoteHeaders: resolved.ffmpegHeaders,
          maxOutputBytes: hw.maxOutputBytes,
        });
      }
    }

    let activeReader: ReadableStreamDefaultReader | null = null;
    let activeStream: ReadableStream | null = null;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let cleanedUp = false;
    const stopHeartbeat = () => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    };
    const handleAbort = async (reason?: any) => {
      if (cleanedUp) return;
      cleanedUp = true;
      stopHeartbeat();
      if (activeReader) {
        try {
          await activeReader.cancel(reason);
        } catch {}
      } else if (activeStream) {
        try {
          await activeStream.cancel(reason);
        } catch {}
      }
      cleanupJobDir(masterJobId);
    };

    const onAbort = () => {
      void handleAbort('Request aborted by client');
    };

    if (req.signal) {
      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const stream = new ReadableStream({
      async start(controller) {
        let releaseSlot: (() => void) | null = null;
        try {
          if (!process.env.VITEST) {
            try { controller.enqueue(new TextEncoder().encode(': connected\n\n')); } catch {}
            heartbeatTimer = setInterval(() => {
              if (cleanedUp || req.signal?.aborted) { stopHeartbeat(); return; }
              try { controller.enqueue(new TextEncoder().encode(': keepalive\n\n')); } catch { stopHeartbeat(); }
            }, 5000);
            if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
          }
          releaseSlot = preReleaseSlot ?? await acquireWorkloadSlot(
            req.signal,
            180_000,
            'fast',
            0,
            (q) => {
              try {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ stage: 'queued', queuePosition: q.position, estimatedWaitSec: q.estimatedWaitSec })}\n\n`));
              } catch {}
            }
          );
          preReleaseSlot = null;
          if (req.signal?.aborted || cleanedUp) return;
          if (isOctetStream && req.body) {
            try { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ stage: 'uploading', progress: 1 })}\n\n`)); } catch {}
            const streamedPath = await writeInputFile(masterJobId, streamFilename, req.body);
            if (req.signal?.aborted || cleanedUp) return;
            inputEntries.push({ source: streamedPath, displayName: streamFilename, isRemote: false });
          }
          const outputFileName = `output.${outputFormat}`;
          const outputPath = path.join(masterDir, outputFileName);
          let args: string[] = [];
          let executionTargetFile = inputEntries[0].source;
          let totalDuration = 0;
          let hasFilters = false;
          let inputCodec = '';
          const hasRemoteInput = inputEntries.some((e) => e.isRemote);
          const remoteMaxOutputBytes = inputEntries.find((e) => e.isRemote && e.maxOutputBytes)?.maxOutputBytes;

          if (mode === 'trim') {
            const firstEntry = inputEntries[0];
            const [inputDur, inputInfo] = await Promise.all([
              getMediaDuration(firstEntry.source),
              typeof probeMediaStreams === 'function'
                ? (firstEntry.remoteHeaders
                    ? probeMediaStreams(firstEntry.source, firstEntry.remoteHeaders)
                    : probeMediaStreams(firstEntry.source)
                  ).catch(() => ({ hasVideo: false, hasAudio: true, audioCodec: '' }))
                : Promise.resolve({ hasVideo: false, hasAudio: true, audioCodec: '' }),
            ]);
            inputCodec = inputInfo?.audioCodec?.toLowerCase() || '';
            const startSec = startTime ?? 0;
            const endSec = endTime ?? (inputDur > 0 ? inputDur : 0);
            const clipDuration = Math.max(0, endSec - startSec);
            totalDuration = clipDuration;

            args = buildFfmpegInputArgs(executionTargetFile, firstEntry.isRemote, firstEntry.remoteHeaders);
            if (startTime !== undefined) args.push('-ss', String(startTime));
            if (endTime !== undefined) args.push('-to', String(endTime));
            
            const effectiveFadeIn = fadeIn ? Math.min(fadeIn, clipDuration / 2) : 0;
            const effectiveFadeOut = fadeOut ? Math.min(fadeOut, clipDuration / 2) : 0;

            const filters = [];
            if (effectiveFadeIn > 0) {
              filters.push(`afade=t=in:st=0:d=${effectiveFadeIn}`);
            }
            if (effectiveFadeOut > 0) {
              const fadeOutStart = Math.max(0, clipDuration - effectiveFadeOut);
              filters.push(`afade=t=out:st=${fadeOutStart}:d=${effectiveFadeOut}`);
            }
            
            if (filters.length > 0) {
              hasFilters = true;
              args.push('-af', `asetpts=PTS-STARTPTS,${filters.join(',')}`);
            }
          } else if (mode === 'merge') {
            const durations = await Promise.all(inputEntries.map(e => getMediaDuration(e.source)));
            const sumDuration = durations.reduce((a, b) => a + b, 0);

            if (crossfade !== undefined && crossfade > 0 && inputEntries.length >= 2) {
              hasFilters = true;
              executionTargetFile = inputEntries[0].source;
              args = [];
              for (const e of inputEntries) {
                args.push(...buildFfmpegInputArgs(e.source, e.isRemote, e.remoteHeaders));
              }
              const filterSteps: string[] = [];
              let currentMergedDur = durations[0] || 0;
              for (let i = 1; i < inputEntries.length; i++) {
                // eslint-disable-next-line security/detect-object-injection
                const rightDur = durations[i] || 0;
                const stepCrossfade = (currentMergedDur > 0 && rightDur > 0 && crossfade >= Math.min(currentMergedDur, rightDur))
                  ? Math.max(0.05, Number((Math.min(currentMergedDur, rightDur) * 0.5).toFixed(2)))
                  : crossfade;
                if (currentMergedDur > 0 && rightDur > 0) {
                  currentMergedDur = Math.max(0.1, currentMergedDur + rightDur - stepCrossfade);
                }
                const leftLabel = i === 1 ? '[0:a]' : `[a${i - 1}]`;
                const outLabel = i === inputEntries.length - 1 ? '[aout]' : `[a${i}]`;
                filterSteps.push(`${leftLabel}[${i}:a]acrossfade=d=${stepCrossfade}:c1=tri:c2=tri${outLabel}`);
              }
              totalDuration = currentMergedDur > 0
                ? currentMergedDur
                : Math.max(0.1, sumDuration - crossfade * (inputEntries.length - 1));
              args.push('-filter_complex', filterSteps.join(';'), '-map', '[aout]');
            } else {
              const uniqueExts = new Set(inputEntries.map((e) => path.extname(e.displayName).toLowerCase()));
              if (uniqueExts.size > 1 && inputEntries.length >= 2) {
                // Mixed-format merge: normalize sample rate / format / channel layout before concat filter
                hasFilters = true;
                executionTargetFile = inputEntries[0].source;
                args = [];
                for (const e of inputEntries) {
                  args.push(...buildFfmpegInputArgs(e.source, e.isRemote, e.remoteHeaders));
                }
                const normSteps = inputEntries.map(
                  (_e, i) => `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`
                );
                const concatInputs = inputEntries.map((_e, i) => `[a${i}]`).join('');
                args.push(
                  '-filter_complex',
                  `${normSteps.join(';')};${concatInputs}concat=n=${inputEntries.length}:v=0:a=1[aout]`,
                  '-map', '[aout]'
                );
                totalDuration = sumDuration;
              } else {
                const listPath = path.join(masterDir, 'files.txt');
                const fileList = inputEntries.map(e => `file '${e.source.replace(/\\/g, '\\\\').replace(/'/g, "'\\''")}'`).join('\n');
                // eslint-disable-next-line security/detect-non-literal-fs-filename
                fs.writeFileSync(listPath, fileList);
                
                totalDuration = sumDuration;
                executionTargetFile = listPath;
                args = hasRemoteInput
                  ? ['-protocol_whitelist', 'file,http,https,tcp,tls,crypto', '-f', 'concat', '-safe', '0', '-i', listPath]
                  : ['-f', 'concat', '-safe', '0', '-i', listPath];
              }
            }
          }

          if (outputFormat === 'mp3') {
            args.push('-c:a', 'libmp3lame');
          } else if (outputFormat === 'flac') {
            args.push('-c:a', 'flac');
          } else if (outputFormat === 'wav') {
            if (hasFilters || !inputCodec.startsWith('pcm')) {
              args.push('-c:a', 'pcm_s16le');
            } else {
              args.push('-c:a', 'copy');
            }
          } else if (outputFormat === 'm4a' || outputFormat === 'aac') {
            if (hasFilters || (inputCodec !== 'aac' && inputCodec !== 'alac')) {
              args.push('-c:a', 'aac', '-b:a', '256k');
            } else {
              args.push('-c:a', 'copy');
            }
          } else if (hasFilters) {
            args.push('-c:a', 'aac');
          } else {
            args.push('-c:a', 'copy'); // defaults fallback
          }

          if (outputFormat === 'm4a' || outputFormat === 'mp4') {
            args.push('-movflags', '+faststart');
          }

          if (hasRemoteInput && remoteMaxOutputBytes) {
            args.push('-fs', String(remoteMaxOutputBytes));
          }
          
          args.push('-y', outputPath);

          if (req.signal?.aborted || cleanedUp) return;
          const ffmpegStream = executeFfmpeg(executionTargetFile, args, totalDuration);
          activeStream = ffmpegStream;
          if (req.signal?.aborted || cleanedUp) {
            void ffmpegStream.cancel();
            return;
          }
          const reader = ffmpegStream.getReader();
          activeReader = reader;
          if (req.signal?.aborted || cleanedUp) {
            void reader.cancel();
            return;
          }
          const decoder = new TextDecoder();
          
          while (true) {
            if (req.signal?.aborted || cleanedUp) break;
            const { done, value } = await reader.read();
            if (done) break;
            if (req.signal?.aborted || cleanedUp) break;
            
            const text = decoder.decode(value);
            const messages = text.split('\n\n').filter(Boolean);
            
            for (const msg of messages) {
              if (msg.includes('"status":"done"')) continue; 
              if (msg.includes('"error"')) throw new Error(msg);
              
              const match = msg.match(/"progress":(\d+)/);
              if (match) {
                controller.enqueue(new TextEncoder().encode(`data: {"progress":${parseInt(match[1], 10)}}\n\n`));
              }
            }
          }
          
          if (!req.signal?.aborted && !cleanedUp) {
            controller.enqueue(new TextEncoder().encode(`data: {"status":"complete", "downloadUrl":"/api/download?jobId=${masterJobId}&file=${outputFileName}"}\n\n`));
          }
          
        } catch (err: unknown) {
          if (activeReader) {
            try {
              await activeReader.cancel(err);
            } catch {}
          }
          if (!cleanedUp) {
            try {
              controller.enqueue(new TextEncoder().encode(sanitizeSseError(err, 'SSE /api/audio-trim')));
            } catch {}
            cleanupJobDir(masterJobId);
            cleanedUp = true;
          }
        } finally {
          stopHeartbeat();
          releaseSlot?.();
          (globalThis as any)[Symbol.for('celestial.activeJobDirs')]?.delete?.(masterJobId);
          if (!cleanedUp) {
            try {
              const now = new Date();
              // eslint-disable-next-line security/detect-non-literal-fs-filename
              fs.utimesSync(masterDir, now, now);
            } catch {}
          }
          if (req.signal) {
            req.signal.removeEventListener('abort', onAbort);
          }
          try {
            controller.close();
          } catch {}
        }
      },
      async cancel(reason) {
        if (req.signal) {
          req.signal.removeEventListener('abort', onAbort);
        }
        preReleaseSlot?.();
        preReleaseSlot = null;
        await handleAbort(reason);
      }
    });

    slotTransferredToStream = true;
    return new NextResponse(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      },
    });
  } catch (error: unknown) {
    if (masterJobId) cleanupJobDir(masterJobId);
    if (error instanceof WorkloadLimitError) {
      return NextResponse.json({ error: error.userMessage }, { status: error.status });
    }
    if (error instanceof GDriveValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const { error: msg, status } = sanitizeError(error, 'POST /api/audio-trim');
    return NextResponse.json({ error: msg }, { status });
  } finally {
    if (!slotTransferredToStream) {
      preReleaseSlot?.();
      preReleaseSlot = null;
    }
  }
}

