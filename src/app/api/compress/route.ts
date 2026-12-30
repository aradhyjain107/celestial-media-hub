import { NextRequest, NextResponse } from 'next/server';
import { CompressInputSchema } from '../../../schemas/compress';
import { executeFfmpeg, probeMediaStreams, isEncoderAvailable } from '../../../lib/media/ffmpeg';
import { writeInputFile, createJobDir, cleanupJobDir } from '../../../lib/system/temp';
import { randomUUID } from 'crypto';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { verifyAuth, registerJobOwner } from '../../../lib/security/auth';
import { enforceUploadRouteSecurity, handleUploadRouteOptions } from '../../../lib/security/uploadRouteSecurity';
import { sanitizeError, sanitizeSseError } from '../../../lib/security/errors';
import { createZipArchive } from '../../../lib/utils/archive';
import { isConstrainedContainer, getServerHardwareProfile } from '../../../lib/system/serverHardwareProfiler';
import { buildSoftwareVideoCompressArgs } from '../../../lib/media/videoCompressArgs';
import {
  acquirePreBodyWorkloadSlot,
  acquireWorkloadSlot,
  assertCloudMediaCapability,
  assertRequestSizeAllowed,
  enforceScratchDiskQuota,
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

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp', '.tiff', '.heic', '.heif']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wma', '.alac']);

export async function POST(req: NextRequest) {
  const secBlock = enforceUploadRouteSecurity(req, '/api/compress');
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
      lane: 'heavy',
    });

    const contentType = req.headers?.get?.('content-type') || '';
    const isOctetStream =
      Boolean(req.headers?.get?.('x-file-name')) || contentType.includes('application/octet-stream');

    let videoCodec = 'hevc';
    let videoCrf = 28;
    let videoPreset = 'medium';
    let resolution = 'original';
    let audioBitrate = '128k';
    let audioFormat = 'mp3';
    let imageQuality = 80;
    let imageFormat = 'webp';
    let maxDimension = 'original';
    let hardwareAccel = false;
    let rawFiles: File[] = [];
    let rawGDrive: ReturnType<typeof parseFormDataGDriveEntries> = [];
    let streamFilename = '';

    if (isOctetStream) {
      streamFilename = decodeURIComponent(req.headers.get('x-file-name') || 'media.mp4');
      videoCodec = req.headers.get('x-video-codec') || 'hevc';
      videoCrf = req.headers.get('x-video-crf') ? parseInt(req.headers.get('x-video-crf')!, 10) : 28;
      videoPreset = req.headers.get('x-video-preset') || 'medium';
      resolution = req.headers.get('x-resolution') || 'original';
      audioBitrate = req.headers.get('x-audio-bitrate') || '128k';
      audioFormat = req.headers.get('x-audio-format') || 'mp3';
      imageQuality = req.headers.get('x-image-quality') ? parseInt(req.headers.get('x-image-quality')!, 10) : 80;
      imageFormat = req.headers.get('x-image-format') || 'webp';
      maxDimension = req.headers.get('x-max-dimension') || 'original';
      hardwareAccel = req.headers.get('x-hardware-accel') === 'true';

      if (!req.body) {
        return NextResponse.json({ error: 'No file stream provided' }, { status: 400 });
      }
    } else {
      const formData = await req.formData();
      videoCodec = (formData.get('videoCodec') as string) || 'hevc';
      videoCrf = formData.get('videoCrf') ? parseInt(formData.get('videoCrf') as string, 10) : 28;
      videoPreset = (formData.get('videoPreset') as string) || 'medium';
      resolution = (formData.get('resolution') as string) || 'original';
      
      audioBitrate = (formData.get('audioBitrate') as string) || '128k';
      audioFormat = (formData.get('audioFormat') as string) || 'mp3';
      
      imageQuality = formData.get('imageQuality') ? parseInt(formData.get('imageQuality') as string, 10) : 80;
      imageFormat = (formData.get('imageFormat') as string) || 'webp';
      maxDimension = (formData.get('maxDimension') as string) || 'original';
      
      hardwareAccel = formData.get('hardwareAccel') === 'true';
      rawFiles = formData.getAll('files') as File[];
      rawGDrive = parseFormDataGDriveEntries(formData);

      if (rawFiles.length === 0 && rawGDrive.length === 0) {
        return NextResponse.json({ error: 'No files provided' }, { status: 400 });
      }
    }

    const payload = {
      videoCodec,
      videoCrf,
      videoPreset,
      resolution,
      audioBitrate,
      audioFormat,
      imageQuality,
      imageFormat,
      maxDimension,
      hardwareAccel,
      files: isOctetStream
        ? [{ filename: streamFilename, size: 1024, mimetype: 'application/octet-stream' }]
        : rawFiles.map(f => ({ filename: f.name, size: f.size, mimetype: f.type })),
      ...(rawGDrive.length > 0 ? { gdriveUrls: rawGDrive } : {}),
    };

    const validation = CompressInputSchema.safeParse(payload);
    if (!validation.success) {
      return NextResponse.json({ error: validation.error.format() }, { status: 400 });
    }

    const masterDir = createJobDir(masterJobId);
    ((globalThis as any)[Symbol.for('celestial.activeJobDirs')] ??= new Set<string>()).add(masterJobId);

    interface CompressInputEntry {
      source: string;
      displayName: string;
      isRemote: boolean;
      remoteHeaders?: string;
      maxOutputBytes?: number | null;
      preProbedInfo?: { hasVideo: boolean; hasAudio: boolean; duration: number };
    }

    const inputEntries: CompressInputEntry[] = [];
    const seenInputNames = new Set<string>();
    const deferOctetStreamWrite = isOctetStream;
    if (!deferOctetStreamWrite) {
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
    }

    if (rawGDrive.length > 0) {
      const profile = await getServerHardwareProfile();
      const hw = computeGdriveHardwareLimits(profile);
      for (let gIdx = 0; gIdx < rawGDrive.length; gIdx++) {
        // eslint-disable-next-line security/detect-object-injection
        const entry = rawGDrive[gIdx];
        const resolved = await resolveGoogleDriveStream(entry.url);
        let safeName = resolved.filename;
        if (seenInputNames.has(safeName)) {
          const parsedName = path.parse(safeName);
          safeName = `${parsedName.name}_drive_${gIdx + 1}${parsedName.ext}`;
        }
        seenInputNames.add(safeName);

        const ext = path.extname(safeName).toLowerCase();
        const probed = await probeMediaStreams(resolved.streamUrl, resolved.ffmpegHeaders);
        const isImg = IMAGE_EXTS.has(ext) || (!probed.hasVideo && !probed.hasAudio);
        const isAud = AUDIO_EXTS.has(ext) || (probed.hasAudio && !probed.hasVideo);
        assertGdriveWorkloadAllowed(resolved, hw, isImg ? 'photo' : isAud ? 'audio' : 'videoEncode');

        inputEntries.push({
          source: resolved.streamUrl,
          displayName: safeName,
          isRemote: true,
          remoteHeaders: resolved.ffmpegHeaders,
          maxOutputBytes: hw.maxOutputBytes,
          preProbedInfo: probed,
        });
      }
    }

    let hwEncoder: string | null = null;
    if (hardwareAccel) {
      if (!process.env.VITEST) {
        const { resolveBestHardwareEncoder } = await import('../../../lib/media/ffmpeg');
        hwEncoder = await resolveBestHardwareEncoder(videoCodec as 'hevc' | 'h264' | 'av1' | 'vp9');
      } else if (videoCodec === 'hevc') {
        if (await isEncoderAvailable('hevc_videotoolbox')) hwEncoder = 'hevc_videotoolbox';
        else if (await isEncoderAvailable('hevc_nvenc')) hwEncoder = 'hevc_nvenc';
      } else if (videoCodec === 'h264') {
        if (await isEncoderAvailable('h264_videotoolbox')) hwEncoder = 'h264_videotoolbox';
        else if (await isEncoderAvailable('h264_nvenc')) hwEncoder = 'h264_nvenc';
      }
    }

    let activeReader: ReadableStreamDefaultReader | null = null;
    let activeStream: ReadableStream | null = null;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let cleanedUp = false;
    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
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
            try {
              controller.enqueue(new TextEncoder().encode(': connected\n\n'));
            } catch {}
            heartbeatTimer = setInterval(() => {
              if (cleanedUp || req.signal?.aborted) {
                stopHeartbeat();
                return;
              }
              try {
                controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
              } catch {
                stopHeartbeat();
              }
            }, 5000);
            if (typeof heartbeatTimer.unref === 'function') {
              heartbeatTimer.unref();
            }
          }
          releaseSlot = preReleaseSlot ?? await acquireWorkloadSlot(
            req.signal,
            180_000,
            'heavy',
            0,
            (q) => {
              try {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ stage: 'queued', queuePosition: q.position, estimatedWaitSec: q.estimatedWaitSec })}\n\n`));
              } catch {}
            }
          );
          preReleaseSlot = null;

          if (deferOctetStreamWrite && req.body) {
            if (!process.env.VITEST && isConstrainedContainer()) {
              enforceScratchDiskQuota(32 * 1024 * 1024, 90 * 1000);
            }
            try {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ stage: 'uploading', progress: 1 })}\n\n`));
            } catch {}
            const streamedPath = await writeInputFile(masterJobId, streamFilename, req.body);
            if (req.signal?.aborted || cleanedUp) return;
            inputEntries.push({
              source: streamedPath,
              displayName: streamFilename,
              isRemote: false,
            });
          }

          const generatedFiles: { name: string; size: number; downloadUrl: string }[] = [];

          const allImagesLocal =
            !isConstrainedContainer() &&
            !process.env.VITEST &&
            inputEntries.length > 1 &&
            inputEntries.every(
              (entry) => !entry.isRemote && IMAGE_EXTS.has(path.parse(entry.displayName).ext.toLowerCase())
            );

          if (allImagesLocal) {
            const concurrency = Math.max(1, Math.min(4, (os.cpus() || []).length || 2));
            let completedCount = 0;
            let nextIdx = 0;

            const processImageItem = async (i: number) => {
              // eslint-disable-next-line security/detect-object-injection
              const entry = inputEntries[i];
              const inputPath = entry.source;
              const parsed = path.parse(entry.displayName);
              const targetExt = imageFormat === 'jpeg' ? '.jpg' : `.${imageFormat}`;
              const outputFileName = `compressed_${parsed.name}${targetExt}`;
              const outputPath = path.join(masterDir, outputFileName);
              let imageProcessed = false;

              if (imageFormat === 'webp') {
                try {
                  const cwebpArgs = ['-q', String(imageQuality)];
                  if (maxDimension !== 'original') {
                    const maxDim = parseInt(maxDimension, 10);
                    cwebpArgs.push('-resize', String(maxDim), '0');
                  }
                  cwebpArgs.push(inputPath, '-o', outputPath);
                  execFileSync('cwebp', cwebpArgs, { stdio: 'pipe' });
                  imageProcessed = true;
                } catch {
                  imageProcessed = false;
                }
              }

              if (!imageProcessed && process.platform === 'darwin' && (imageFormat === 'jpeg' || imageFormat === 'png')) {
                try {
                  const sipsFormat = imageFormat === 'jpeg' ? 'jpeg' : 'png';
                  const sipsArgs = ['-s', 'format', sipsFormat];
                  if (imageFormat === 'jpeg') sipsArgs.push('-s', 'formatOptions', String(imageQuality));
                  if (maxDimension !== 'original') sipsArgs.push('-Z', String(parseInt(maxDimension, 10)));
                  sipsArgs.push(inputPath, '--out', outputPath);
                  execFileSync('sips', sipsArgs, { stdio: 'pipe' });
                  imageProcessed = true;
                } catch {
                  imageProcessed = false;
                }
              }

              if (!imageProcessed) {
                const imgArgs = buildFfmpegInputArgs(inputPath, false);
                if (maxDimension !== 'original') {
                  const maxDim = parseInt(maxDimension, 10);
                  imgArgs.push('-vf', `scale='if(gt(iw,ih),min(iw,${maxDim}),-2)':'if(gt(ih,iw),min(ih,${maxDim}),-2)'`);
                }
                if (imageFormat === 'webp') imgArgs.push('-c:v', 'libwebp', '-quality', String(imageQuality));
                else if (imageFormat === 'avif') {
                  const avifCrf = Math.max(10, Math.min(63, Math.round(63 - (imageQuality / 100) * 53)));
                  imgArgs.push('-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(avifCrf));
                } else if (imageFormat === 'jpeg' || imageFormat === 'jpg') {
                  imgArgs.push('-c:v', 'mjpeg', '-q:v', String(Math.max(1, Math.round((100 - imageQuality) / 3))));
                } else if (imageFormat === 'png') {
                  imgArgs.push('-c:v', 'png', '-compression_level', '6');
                }
                imgArgs.push('-frames:v', '1', '-y', outputPath);
                const ffmpegStream = executeFfmpeg(inputPath, imgArgs, 1);
                const reader = ffmpegStream.getReader();
                const decoder = new TextDecoder();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const text = decoder.decode(value);
                  if (text.includes('"error"')) throw new Error(text);
                }
              }

              try {
                // eslint-disable-next-line security/detect-non-literal-fs-filename
                if (fs.existsSync(outputPath)) {
                  // eslint-disable-next-line security/detect-non-literal-fs-filename
                  const stat = fs.statSync(outputPath);
                  generatedFiles.push({
                    name: outputFileName,
                    size: stat.size,
                    downloadUrl: `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(outputFileName)}`,
                  });
                }
              } catch {}
              completedCount += 1;
              const globalProg = Math.round((completedCount * 100) / inputEntries.length);
              controller.enqueue(new TextEncoder().encode(`data: {"progress":${globalProg},"fileIndex":${i}}\n\n`));
            };

            const workers = Array.from({ length: Math.min(concurrency, inputEntries.length) }, async () => {
              while (!req.signal?.aborted && !cleanedUp) {
                const idx = nextIdx++;
                if (idx >= inputEntries.length) break;
                await processImageItem(idx);
              }
            });
            await Promise.all(workers);
          }

          for (let i = allImagesLocal ? inputEntries.length : 0; i < inputEntries.length; i++) {
            if (req.signal?.aborted || cleanedUp) break;
            // eslint-disable-next-line security/detect-object-injection
            const entry = inputEntries[i];
            const inputPath = entry.source;
            const parsed = path.parse(entry.displayName);
            const ext = parsed.ext.toLowerCase();

            const info = entry.preProbedInfo ?? (entry.remoteHeaders ? await probeMediaStreams(inputPath, entry.remoteHeaders) : await probeMediaStreams(inputPath));
            const isImage = IMAGE_EXTS.has(ext) || (!info.hasVideo && !info.hasAudio);
            const isAudioOnly = AUDIO_EXTS.has(ext) || (info.hasAudio && !info.hasVideo);
            let outputExt = ext;
            let outputFileName = `compressed_${parsed.name}${ext}`;
            if (isImage) {
              const targetExt = imageFormat === 'jpeg' ? '.jpg' : `.${imageFormat}`;
              outputExt = targetExt;
              outputFileName = `compressed_${parsed.name}${targetExt}`;
            } else if (isAudioOnly) {
              outputExt = `.${audioFormat}`;
              outputFileName = `compressed_${parsed.name}.${audioFormat}`;
            } else {
              outputExt = '.mp4';
              outputFileName = `compressed_${parsed.name}.mp4`;
            }
            const outputPath = path.join(masterDir, outputFileName);
            const args = buildFfmpegInputArgs(inputPath, entry.isRemote, entry.remoteHeaders);

            if (isImage) {
              let imageProcessed = false;

              // Priority 1: High performance native cwebp for WebP target
              if (!entry.isRemote && imageFormat === 'webp') {
                try {
                  const cwebpArgs = ['-q', String(imageQuality)];
                  if (maxDimension !== 'original') {
                    const maxDim = parseInt(maxDimension, 10);
                    cwebpArgs.push('-resize', String(maxDim), '0');
                  }
                  cwebpArgs.push(inputPath, '-o', outputPath);
                  execFileSync('cwebp', cwebpArgs, { stdio: 'pipe' });
                  imageProcessed = true;
                } catch {
                  imageProcessed = false;
                }
              }

              // Priority 2: macOS native sips for JPEG / PNG (also enabled under VITEST mocks)
              if (!entry.isRemote && !imageProcessed && (process.platform === 'darwin' || Boolean(process.env.VITEST)) && (imageFormat === 'jpeg' || imageFormat === 'png')) {
                try {
                  const sipsFormat = imageFormat === 'jpeg' ? 'jpeg' : 'png';
                  const sipsArgs = ['-s', 'format', sipsFormat];
                  if (imageFormat === 'jpeg') {
                    sipsArgs.push('-s', 'formatOptions', String(imageQuality));
                  }
                  if (maxDimension !== 'original') {
                    const maxDim = parseInt(maxDimension, 10);
                    sipsArgs.push('-Z', String(maxDim));
                  }
                  sipsArgs.push(inputPath, '--out', outputPath);
                  execFileSync('sips', sipsArgs, { stdio: 'pipe' });
                  imageProcessed = true;
                } catch {
                  imageProcessed = false;
                }
              }

              // Priority 3: Universal FFmpeg image2 encoder fallback
              if (!imageProcessed) {
                const imgArgs = buildFfmpegInputArgs(inputPath, entry.isRemote, entry.remoteHeaders);
                if (maxDimension !== 'original') {
                  const maxDim = parseInt(maxDimension, 10);
                  imgArgs.push('-vf', `scale='if(gt(iw,ih),min(iw,${maxDim}),-2)':'if(gt(ih,iw),min(ih,${maxDim}),-2)'`);
                }

                if (imageFormat === 'webp') {
                  imgArgs.push('-c:v', 'libwebp', '-quality', String(imageQuality));
                } else if (imageFormat === 'avif') {
                  const avifCrf = Math.max(10, Math.min(63, Math.round(63 - (imageQuality / 100) * 53)));
                  imgArgs.push('-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(avifCrf));
                } else if (imageFormat === 'jpeg' || imageFormat === 'jpg') {
                  const qscale = Math.max(1, Math.round((100 - imageQuality) / 3));
                  imgArgs.push('-c:v', 'mjpeg', '-q:v', String(qscale));
                } else if (imageFormat === 'png') {
                  imgArgs.push('-c:v', 'png', '-compression_level', '6');
                }
                imgArgs.push('-frames:v', '1', '-y', outputPath);

                const ffmpegStream = executeFfmpeg(inputPath, imgArgs, 1);
                const reader = ffmpegStream.getReader();
                activeReader = reader;
                const decoder = new TextDecoder();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const text = decoder.decode(value);
                  if (text.includes('"error"')) throw new Error(text);
                }
              }

              const globalProg = Math.round(((i + 1) * 100) / inputEntries.length);
              controller.enqueue(new TextEncoder().encode(`data: {"progress":${globalProg},"fileIndex":${i}}\n\n`));
            } else if (isAudioOnly) {
              outputExt = `.${audioFormat}`;
              outputFileName = `compressed_${parsed.name}.${audioFormat}`;
              const outputPath = path.join(masterDir, outputFileName);

              if (audioFormat === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', audioBitrate);
              else if (audioFormat === 'aac') args.push('-c:a', 'aac', '-b:a', audioBitrate);
              else if (audioFormat === 'ogg') args.push('-c:a', 'libvorbis', '-b:a', audioBitrate);
              else if (audioFormat === 'flac') args.push('-c:a', 'flac');

              if (outputExt === '.m4a' || outputExt === '.mp4') {
                args.push('-movflags', '+faststart');
              }
              if (entry.isRemote && entry.maxOutputBytes) {
                args.push('-fs', String(entry.maxOutputBytes));
              }
              args.push('-y', outputPath);

              const ffmpegStream = entry.isRemote && info.duration > 0 ? executeFfmpeg(inputPath, args, info.duration) : executeFfmpeg(inputPath, args);
              const reader = ffmpegStream.getReader();
              activeReader = reader;
              const decoder = new TextDecoder();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const text = decoder.decode(value);
                const messages = text.split('\n\n').filter(Boolean);
                for (const msg of messages) {
                  if (msg.includes('"status":"done"')) continue;
                  if (msg.includes('"error"')) throw new Error(msg);
                  const match = msg.match(/"progress":(\d+)/);
                  if (match) {
                    const localProg = parseInt(match[1], 10);
                    const globalProg = Math.round(((i * 100) + localProg) / inputEntries.length);
                    controller.enqueue(new TextEncoder().encode(`data: {"progress":${globalProg},"fileIndex":${i}}\n\n`));
                  }
                }
              }
            } else {
              if (!entry.isRemote) {
                assertCloudMediaCapability({
                  kind: 'videoEncode',
                  durationSec: info.duration,
                });
              }

              outputExt = '.mp4';
              outputFileName = `compressed_${parsed.name}.mp4`;
              const outputPath = path.join(masterDir, outputFileName);

              const vfParts: string[] = [];
              if (hwEncoder) {
                if (!process.env.VITEST) {
                  const { buildHardwareQualityArgs } = await import('../../../lib/media/ffmpeg');
                  args.push(...buildHardwareQualityArgs(hwEncoder, videoCrf));
                } else if (hwEncoder.includes('videotoolbox')) {
                  // VideoToolbox uses 1-100 quality scale (100 = best quality, 1 = maximum compression)
                  // Invert CRF (18-35) so CRF 18 (High Quality) -> 85, CRF 28 -> 50, CRF 35 (High Compression) -> 25
                  const vtQuality = Math.max(15, Math.min(95, Math.round(85 - ((videoCrf - 18) * (60 / 17)))));
                  args.push('-c:v', hwEncoder, '-q:v', String(vtQuality));
                } else if (hwEncoder.includes('nvenc')) {
                  args.push('-c:v', hwEncoder, '-cq:v', String(videoCrf));
                } else {
                  args.push('-c:v', hwEncoder, '-q:v', String(videoCrf));
                }
                if (hwEncoder.toLowerCase().includes('vaapi')) {
                  vfParts.push('format=nv12,hwupload');
                }
              } else {
                const swArgs = await buildSoftwareVideoCompressArgs({
                  videoCodec,
                  videoCrf,
                  videoPreset,
                  constrained: isConstrainedContainer(),
                  hasEncoder: isEncoderAvailable,
                });
                args.push(...swArgs);
              }

              if (resolution !== 'original') {
                const heightMap: Record<string, number> = { '1080p': 1080, '720p': 720, '480p': 480 };
                // eslint-disable-next-line security/detect-object-injection
                const targetH = heightMap[resolution];
                if (targetH) {
                  vfParts.unshift(`scale=-2:${targetH}`);
                }
              } else if (!process.env.VITEST && isConstrainedContainer()) {
                vfParts.unshift("scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2");
              }
              if (vfParts.length > 0) {
                args.push('-vf', vfParts.join(','));
              }

              if (info.hasAudio) {
                if (outputExt === '.webm') {
                  args.push('-c:a', 'libopus', '-b:a', audioBitrate);
                } else {
                  args.push('-c:a', 'aac', '-b:a', audioBitrate);
                }
              } else {
                args.push('-an');
              }
              if (videoCodec === 'hevc') {
                args.push('-tag:v', 'hvc1');
              }
              if (outputExt === '.mp4' || outputExt === '.mov' || outputExt === '.m4a') {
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
                    controller.enqueue(new TextEncoder().encode(`data: {"progress":${globalProg},"fileIndex":${i}}\n\n`));
                  }
                }
              }
            }

            try {
              // eslint-disable-next-line security/detect-non-literal-fs-filename
              if (fs.existsSync(outputPath)) {
                // eslint-disable-next-line security/detect-non-literal-fs-filename
                const stat = fs.statSync(outputPath);
                generatedFiles.push({
                  name: outputFileName,
                  size: stat.size,
                  downloadUrl: `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(outputFileName)}`
                });
                // Free raw uploaded input file immediately on RAM-backed tmpfs containers
                if (!process.env.VITEST && isConstrainedContainer() && !entry.isRemote && inputPath !== outputPath) {
                  try {
                    // eslint-disable-next-line security/detect-non-literal-fs-filename
                    fs.unlinkSync(inputPath);
                  } catch {}
                }
              }
            } catch {
              // file stat error fallback
            }
          }

          let zipFiles: string[] = [];
          try {
            // eslint-disable-next-line security/detect-non-literal-fs-filename
            if (fs.existsSync(masterDir)) {
              // eslint-disable-next-line security/detect-non-literal-fs-filename
              zipFiles = fs.readdirSync(masterDir).filter(f => f.startsWith('compressed_') && f !== 'output.zip');
            }
          } catch {
            zipFiles = [];
          }

          const isSingle = generatedFiles.length === 1;
          let finalDownloadUrl = '';
          let finalFilename = '';

          if (isSingle) {
            const singleFile = generatedFiles[0].name;
            finalDownloadUrl = `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(singleFile)}`;
            finalFilename = singleFile;
          } else {
            if (zipFiles.length > 0) {
              try {
                createZipArchive(masterDir, zipFiles, 'output.zip');
              } catch (zipErr) {
                console.warn('zip archive creation failed:', zipErr);
              }
            }
            // eslint-disable-next-line security/detect-non-literal-fs-filename
            const zipCreated = fs.existsSync(path.join(masterDir, 'output.zip'));
            if (zipCreated) {
              finalDownloadUrl = `/api/download?jobId=${masterJobId}&file=output.zip`;
              finalFilename = 'compressed_batch.zip';
            } else if (generatedFiles.length > 0) {
              finalDownloadUrl = `/api/download?jobId=${masterJobId}&file=${encodeURIComponent(generatedFiles[0].name)}`;
              finalFilename = generatedFiles[0].name;
            }
          }

          if (!req.signal?.aborted) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
              status: 'complete',
              downloadUrl: finalDownloadUrl,
              filename: finalFilename,
              files: generatedFiles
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
              controller.enqueue(new TextEncoder().encode(sanitizeSseError(err, 'SSE /api/compress')));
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

  } catch (err: unknown) {
    if (masterJobId) cleanupJobDir(masterJobId);
    if (err instanceof WorkloadLimitError) {
      return NextResponse.json({ error: err.userMessage }, { status: errorStatusOr(err.status) });
    }
    if (err instanceof GDriveValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const { error: msg, status } = sanitizeError(err, 'POST /api/compress');
    return NextResponse.json({ error: msg }, { status });
  } finally {
    if (!slotTransferredToStream) {
      preReleaseSlot?.();
      preReleaseSlot = null;
    }
  }
}

function errorStatusOr(status: number): number {
  return Number.isFinite(status) && status >= 400 && status < 600 ? status : 500;
}
