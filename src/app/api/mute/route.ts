import { NextRequest, NextResponse } from 'next/server';
import { MuteInputSchema } from '../../../schemas/mute';
import { executeFfmpeg, probeMediaStreams } from '../../../lib/media/ffmpeg';
import { writeInputFile, createJobDir, cleanupJobDir } from '../../../lib/system/temp';
import { randomUUID } from 'crypto';
import path from 'node:path';
import fs from 'node:fs';
import { verifyAuth, registerJobOwner } from '../../../lib/security/auth';
import { enforceUploadRouteSecurity, handleUploadRouteOptions } from '../../../lib/security/uploadRouteSecurity';
import { sanitizeError, sanitizeSseError } from '../../../lib/security/errors';
import { isConstrainedContainer } from '../../../lib/system/serverHardwareProfiler';
import { createZipArchive } from '../../../lib/utils/archive';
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
  const secBlock = enforceUploadRouteSecurity(req, '/api/mute');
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

    let mode: 'remove' | 'silence' = 'remove';
    let rawFiles: File[] = [];
    let rawGDrive: ReturnType<typeof parseFormDataGDriveEntries> = [];
    let streamFilename = '';

    if (isOctetStream) {
      streamFilename = decodeURIComponent(req.headers.get('x-file-name') || 'video.mp4');
      const rawMode = req.headers.get('x-mute-mode') || 'remove';
      mode = rawMode === 'silence' ? 'silence' : 'remove';
      if (!req.body) return NextResponse.json({ error: 'No file stream provided' }, { status: 400 });
    } else {
      const formData = await req.formData();
      mode = (formData.get('mode') as 'remove' | 'silence') || 'remove';
      rawFiles = formData.getAll('files') as File[];
      rawGDrive = parseFormDataGDriveEntries(formData);
      if (rawFiles.length === 0 && rawGDrive.length === 0) return NextResponse.json({ error: 'No files provided' }, { status: 400 });
    }

    const payload = {
      mode,
      files: isOctetStream
        ? [{ filename: streamFilename, size: 1024, mimetype: 'application/octet-stream' }]
        : rawFiles.map(f => ({ filename: f.name, size: f.size, mimetype: f.type })),
      ...(rawGDrive.length > 0 ? { gdriveUrls: rawGDrive } : {}),
    };

    const validation = MuteInputSchema.safeParse(payload);
    if (!validation.success) return NextResponse.json({ error: validation.error.format() }, { status: 400 });

    const masterDir = createJobDir(masterJobId);
    ((globalThis as any)[Symbol.for('celestial.activeJobDirs')] ??= new Set<string>()).add(masterJobId);
    interface MuteInputEntry {
      source: string;
      displayName: string;
      isRemote: boolean;
      remoteHeaders?: string;
      maxOutputBytes?: number | null;
      info: { hasVideo: boolean; hasAudio: boolean; videoCodec?: string; audioCodec?: string; duration: number };
    }
    const inputEntries: MuteInputEntry[] = [];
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
      const localPath = await writeInputFile(masterJobId, safeName, f);
      const info = await probeMediaStreams(localPath);
      if (!info.hasVideo) {
        cleanupJobDir(masterJobId);
        return NextResponse.json({ error: 'Input file contains no video stream.' }, { status: 400 });
      }
      inputEntries.push({ source: localPath, displayName: safeName, isRemote: false, info });
    }

    if (rawGDrive.length > 0) {
      const profile = await getServerHardwareProfile();
      const hw = computeGdriveHardwareLimits(profile);
      for (let gIdx = 0; gIdx < rawGDrive.length; gIdx++) {
        // eslint-disable-next-line security/detect-object-injection
        const entry = rawGDrive[gIdx];
        const resolved = await resolveGoogleDriveStream(entry.url);
        assertGdriveWorkloadAllowed(resolved, hw, 'videoRemux');
        let safeName = resolved.filename;
        if (seenInputNames.has(safeName)) {
          const parsedName = path.parse(safeName);
          safeName = `${parsedName.name}_drive_${gIdx + 1}${parsedName.ext}`;
        }
        seenInputNames.add(safeName);
        const info = await probeMediaStreams(resolved.streamUrl, resolved.ffmpegHeaders);
        if (!info.hasVideo) {
          cleanupJobDir(masterJobId);
          return NextResponse.json({ error: 'Input file contains no video stream.' }, { status: 400 });
        }
        inputEntries.push({
          source: resolved.streamUrl,
          displayName: safeName,
          isRemote: true,
          remoteHeaders: resolved.ffmpegHeaders,
          maxOutputBytes: hw.maxOutputBytes,
          info,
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
          if (isOctetStream && req.body) {
            try { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ stage: 'uploading', progress: 1 })}\n\n`)); } catch {}
            const localPath = await writeInputFile(masterJobId, streamFilename, req.body);
            const info = await probeMediaStreams(localPath);
            if (!info.hasVideo) {
              throw new Error('Input file contains no video stream.');
            }
            inputEntries.push({ source: localPath, displayName: streamFilename, isRemote: false, info });
          }
          for (let i = 0; i < inputEntries.length; i++) {
            if (req.signal?.aborted || cleanedUp) break;
            // eslint-disable-next-line security/detect-object-injection
            const entry = inputEntries[i];
            const inputPath = entry.source;
            const parsed = path.parse(entry.displayName);
            const outputPath = path.join(masterDir, `muted_${parsed.name}${parsed.ext}`);
            const info = entry.isRemote ? entry.info : await probeMediaStreams(inputPath);
            
            const ext = parsed.ext.toLowerCase();
            const args = buildFfmpegInputArgs(inputPath, entry.isRemote, entry.remoteHeaders);
            if (mode === 'remove') {
              args.push('-map', '0:v:0?', '-c:v', 'copy', '-an');
            } else {
              if (info.hasAudio) {
                let audioCodec = 'aac';
                if (ext === '.webm') {
                  audioCodec = 'libopus';
                } else if (ext === '.avi') {
                  audioCodec = 'pcm_s16le';
                }
                args.push('-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', audioCodec, '-ac', '2', '-af', 'volume=0');
              } else {
                args.push('-map', '0:v:0?', '-c:v', 'copy', '-an');
              }
            }

            if ((ext === '.mp4' || ext === '.mov') && (info.videoCodec?.toLowerCase() === 'hevc' || info.videoCodec?.toLowerCase() === 'h265')) {
              args.push('-tag:v', 'hvc1');
            }

            if (ext === '.mp4' || ext === '.m4a' || ext === '.mov') {
              args.push('-movflags', '+faststart');
            }

            if (entry.isRemote && entry.maxOutputBytes) {
              args.push('-fs', String(entry.maxOutputBytes));
            }

            args.push('-y', outputPath);

            if (req.signal?.aborted || cleanedUp) break;
            const ffmpegStream = entry.isRemote && info.duration > 0 ? executeFfmpeg(inputPath, args, info.duration) : executeFfmpeg(inputPath, args);
            activeStream = ffmpegStream;
            if (req.signal?.aborted || cleanedUp) {
              void ffmpegStream.cancel();
              break;
            }
            const reader = ffmpegStream.getReader();
            activeReader = reader;
            if (req.signal?.aborted || cleanedUp) {
              void reader.cancel();
              break;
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
                  const localProg = parseInt(match[1], 10);
                  const globalProg = Math.round(((i * 100) + localProg) / inputEntries.length);
                  controller.enqueue(new TextEncoder().encode(`data: {"progress":${globalProg}}\n\n`));
                }
              }
            }
            if (!process.env.VITEST && isConstrainedContainer() && !entry.isRemote && inputPath !== outputPath) {
              try {
                // eslint-disable-next-line security/detect-non-literal-fs-filename
                fs.unlinkSync(inputPath);
              } catch {}
            }
          }
          
          let files: string[] = [];
          try {
            // eslint-disable-next-line security/detect-non-literal-fs-filename
            if (fs.existsSync(masterDir)) {
              // eslint-disable-next-line security/detect-non-literal-fs-filename
              files = fs.readdirSync(masterDir).filter(f => f.startsWith('muted_') && f !== 'output.zip');
            }
          } catch {
            files = [];
          }
          if (files.length === 0) {
            throw new Error('No muted video files were generated');
          }

          try {
            createZipArchive(masterDir, files, 'output.zip');
          } catch (zipErr) {
            console.warn('zip archive creation failed:', zipErr);
          }
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          const zipCreated = fs.existsSync(path.join(masterDir, 'output.zip'));
          const finalDownloadUrl = zipCreated
            ? `/api/download?jobId=${masterJobId}&file=output.zip`
            : `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(files[0])}`;
          const finalFilename = zipCreated ? 'muted_videos.zip' : files[0];

          const generatedFilesMeta = files.map((name) => {
            let size = 0;
            try {
              // eslint-disable-next-line security/detect-non-literal-fs-filename
              size = fs.statSync(path.join(masterDir, name)).size;
            } catch {}
            return {
              name,
              size,
              downloadUrl: `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(name)}`,
            };
          });

          if (!req.signal?.aborted) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
              status: 'complete',
              downloadUrl: finalDownloadUrl,
              filename: finalFilename,
              files: generatedFilesMeta,
            })}\n\n`));
          }
          
        } catch (err: unknown) {
          if (activeReader) {
            try {
              await activeReader.cancel(err);
            } catch {}
          }
          if (!cleanedUp) {
            try {
              controller.enqueue(new TextEncoder().encode(sanitizeSseError(err, 'SSE /api/mute')));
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
    const { error: msg, status } = sanitizeError(error, 'POST /api/mute');
    return NextResponse.json({ error: msg }, { status });
  } finally {
    if (!slotTransferredToStream) {
      preReleaseSlot?.();
      preReleaseSlot = null;
    }
  }
}

