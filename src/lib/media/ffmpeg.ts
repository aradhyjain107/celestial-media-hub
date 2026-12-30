import cp, { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../system/env';
import { readMemoryTelemetry } from '../system/workloadGovernor';

export interface MediaStreamInfo {
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  duration: number;
  formatName?: string;
}

export interface AudioVideoSynthesisOptions {
  audioPath: string;
  videoPath: string;
  outputPath?: string;
  outputFormat?: string;
  videoStartTime?: number;
  videoEndTime?: number;
  audioDuration?: number;
  videoDuration?: number;
  audioSyncMode?: 'fit-audio' | 'fit-video' | 'loop-video' | 'trim-audio';
  videoLoop?: boolean;
  resolution?: 'original' | '1080p' | '720p' | '480p' | '360p' | string;
  preset?: string;
  speed?: number;
}

export interface VisualizerSynthesisOptions {
  audioPath: string;
  outputPath?: string;
  outputFormat?: string;
  audioDuration?: number;
  visualizerStyle?: 'none' | 'waveform' | 'frequency' | 'circular' | 'minimal' | 'obsidian_pulse' | 'cyber_bars' | 'nebula_spectrum' | 'minimal_wave';
  visualizerColor?: string;
  visualizerBg?: string;
  resolution?: 'original' | '1080p' | '720p' | '480p' | '360p' | string;
  preset?: string;
  speed?: number;
}

export interface SynthesisResult extends Array<string> {
  args: string[];
  targetDuration: number;
  strategy: string;
  reason: string;
}

export function hexToFfmpegColor(hex?: string, defaultHex: string = '0xFF5A00'): string {
  if (!hex || typeof hex !== 'string') return defaultHex;
  const cleaned = hex.trim();
  if (/^0x[0-9a-fA-F]{6}$/i.test(cleaned)) return cleaned;
  if (/^#[0-9a-fA-F]{6}$/i.test(cleaned)) return `0x${cleaned.slice(1)}`;
  if (/^[0-9a-fA-F]{6}$/i.test(cleaned)) return `0x${cleaned}`;
  return defaultHex;
}

export function buildAtempoFilter(speed: number): string {
  const filters: string[] = [];
  let remaining = speed;
  while (remaining > 2.0) {
    filters.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  filters.push(`atempo=${remaining}`);
  return filters.join(',');
}

export function buildAudioVideoSynthesisArgs(opts: AudioVideoSynthesisOptions): SynthesisResult {
  const {
    audioPath,
    videoPath,
    outputPath,
    outputFormat = 'mp4',
    videoStartTime,
    videoEndTime,
    audioDuration = 0,
    videoDuration = 0,
    audioSyncMode = 'fit-audio',
    resolution = 'original',
    speed = 1.0,
    preset = 'auto',
    videoLoop,
  } = opts;

  const rawVideoDur = videoDuration && videoDuration > 0 ? videoDuration : 0;
  let vStart = typeof videoStartTime === 'number' && isFinite(videoStartTime) ? Math.max(0, videoStartTime) : 0;
  let vEnd = typeof videoEndTime === 'number' && isFinite(videoEndTime) ? videoEndTime : undefined;

  // Boundary condition handling: inverted timestamps
  if (vEnd !== undefined && vEnd <= vStart) {
    vEnd = vStart + 0.1;
  }
  // Boundary condition handling: videoEndTime exceeds raw video duration
  if (rawVideoDur > 0 && vEnd !== undefined && vEnd > rawVideoDur) {
    vEnd = rawVideoDur;
  }
  if (rawVideoDur > 0 && vStart >= rawVideoDur) {
    vStart = Math.max(0, rawVideoDur - 0.1);
  }

  const clipDuration = vEnd !== undefined
    ? Math.max(0.1, vEnd - vStart)
    : (rawVideoDur > 0 ? Math.max(0.1, rawVideoDur - vStart) : (audioDuration > 0 ? audioDuration : 10));

  const shouldLoopVideo = videoLoop === true ||
    audioSyncMode === 'loop-video' ||
    (audioSyncMode === 'fit-audio' && clipDuration < audioDuration);

  let targetDuration: number;
  if (audioSyncMode === 'fit-video' || audioSyncMode === 'trim-audio') {
    targetDuration = clipDuration;
  } else {
    targetDuration = audioDuration > 0 ? audioDuration : clipDuration;
  }

  if (speed > 0 && speed !== 1.0) {
    targetDuration = targetDuration / speed;
  }

  const synthesisThreads = getOptimalFfmpegThreads() === '1' && os.platform() === 'linux' ? '1' : '0';
  const args: string[] = ['-threads', synthesisThreads];

  // Input 0: Primary Audio
  if ((audioSyncMode === 'fit-video' || audioSyncMode === 'trim-audio') && audioDuration > 0 && audioDuration < clipDuration) {
    args.push('-stream_loop', '-1');
  }
  args.push('-i', audioPath);

  // Input 1: Attached Video
  if (vStart > 0) {
    args.push('-ss', vStart.toString());
  }
  if (vEnd !== undefined && (rawVideoDur === 0 || vEnd < rawVideoDur || vStart > 0)) {
    args.push('-to', vEnd.toString());
  }
  if (shouldLoopVideo) {
    args.push('-stream_loop', '-1');
  }
  args.push('-i', videoPath);

  const fmt = (outputFormat || (outputPath ? path.extname(outputPath).replace('.', '') : 'mp4')).toLowerCase();

  // Stream Isolation Mapping
  if (fmt !== 'gif') {
    args.push('-map', '1:v:0', '-map', '0:a:0');
  } else {
    args.push('-map', '1:v:0');
  }

  // Zero-Drift Video Filters
  const vfFilters: string[] = ['setpts=PTS-STARTPTS', 'fps=30'];

  if (speed > 0 && speed !== 1.0) {
    vfFilters.push(`setpts=(1/${speed})*PTS`);
  }

  if (resolution === '1080p' || preset === 'instagram' || preset === 'tiktok') {
    if (preset === 'instagram' || preset === 'tiktok') {
      vfFilters.push('scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1');
    } else {
      vfFilters.push('scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1');
    }
  } else if (resolution === '720p' || preset === 'discord') {
    vfFilters.push('scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1');
  } else if (resolution === '480p' || preset === 'whatsapp') {
    vfFilters.push('scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2,setsar=1');
  } else if (resolution === '360p' || preset === 'email') {
    vfFilters.push('scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1');
  }

  if (fmt === 'gif') {
    const gifSpeedPrefix = speed > 0 && speed !== 1.0 ? `setpts=PTS-STARTPTS,setpts=(1/${speed})*PTS,` : '';
    const gifFilter = `${gifSpeedPrefix}fps=15,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`;
    args.push('-vf', gifFilter, '-loop', '0');
  } else {
    args.push('-vf', vfFilters.join(','));

    // Zero-Drift Audio Filters
    const afFilters: string[] = ['asetpts=PTS-STARTPTS'];
    if (speed > 0 && speed !== 1.0) {
      afFilters.push(buildAtempoFilter(speed));
    }
    afFilters.push('aresample=async=1000');
    args.push('-af', afFilters.join(','));
  }

  // Codecs & Flags
  if (fmt === 'mp4' || fmt === 'mov' || fmt === 'mkv') {
    if (preset === 'high') {
      args.push('-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '256k', '-ar', '48000');
    } else if (preset === 'whatsapp') {
      args.push('-c:v', 'libx264', '-crf', '28', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '96k', '-ar', '48000');
    } else if (preset === 'discord') {
      args.push('-c:v', 'libx264', '-crf', '26', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000');
    } else if (preset === 'email') {
      args.push('-c:v', 'libx264', '-crf', '32', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '64k', '-ar', '48000');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
    }

    if (fmt === 'mp4' || fmt === 'mov') {
      args.push('-movflags', 'faststart');
    }
  } else if (fmt === 'webm') {
    args.push('-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '30');
    args.push('-c:a', 'libopus', '-b:a', '128k', '-ar', '48000');
  } else if (fmt === 'gif') {
    args.push('-an');
  }

  // Duration cutoff
  if (audioSyncMode === 'trim-audio' || audioSyncMode === 'fit-video') {
    args.push('-t', targetDuration.toString());
  } else {
    args.push('-shortest');
  }

  if (outputPath) {
    args.push('-y', outputPath);
  }

  const result: any = [...args];
  result.args = args;
  result.targetDuration = targetDuration;
  result.strategy = 'AUDIO+VIDEO-SYNTHESIS';
  result.reason = `Synthesized primary audio with companion video clip (${audioSyncMode}, ${shouldLoopVideo ? 'looped' : 'trimmed'})`;
  return result as SynthesisResult;
}

export function buildVisualizerSynthesisArgs(opts: VisualizerSynthesisOptions): SynthesisResult {
  const {
    audioPath,
    outputPath,
    outputFormat = 'mp4',
    audioDuration = 0,
    visualizerStyle = 'waveform',
    visualizerColor = '#FF5A00',
    visualizerBg = '#0a0a0c',
    resolution = '1080p',
    speed = 1.0,
    preset = 'auto',
  } = opts;

  let width = 1920;
  let height = 1080;
  if (resolution === '720p' || preset === 'discord') {
    width = 1280;
    height = 720;
  } else if (resolution === '480p' || preset === 'whatsapp') {
    width = 854;
    height = 480;
  } else if (resolution === '360p' || preset === 'email') {
    width = 640;
    height = 360;
  } else if (preset === 'instagram' || preset === 'tiktok') {
    width = 1080;
    height = 1920;
  }

  const duration = audioDuration > 0 ? audioDuration : 10;
  let targetDuration = duration;
  if (speed > 0 && speed !== 1.0) {
    targetDuration = targetDuration / speed;
  }

  const fgColor = hexToFfmpegColor(visualizerColor, '0xFF5A00');
  const bgColor = hexToFfmpegColor(visualizerBg, '0x0a0a0c');

  const videoSpeedFilter = speed > 0 && speed !== 1.0 ? `,setpts=(1/${speed})*PTS` : '';

  let filterComplex = '';
  if (visualizerStyle === 'frequency' || visualizerStyle === 'cyber_bars') {
    filterComplex = `[0:a]showfreqs=s=${width}x${height}:mode=bar:ascale=log:fscale=log:colors=${fgColor}|0xFFA500:rate=30,format=yuv420p${videoSpeedFilter}[freqs];color=c=${bgColor}:s=${width}x${height}:r=30:d=${targetDuration}[bg];[bg][freqs]overlay=(W-w)/2:(H-h)/2:shortest=1[v]`;
  } else if (visualizerStyle === 'circular' || visualizerStyle === 'nebula_spectrum') {
    const hexClean = fgColor.replace(/^0x/i, '');
    const r = parseInt(hexClean.slice(0, 2) || 'FF', 16);
    const g = parseInt(hexClean.slice(2, 4) || '5A', 16);
    const b = parseInt(hexClean.slice(4, 6) || '00', 16);
    filterComplex = `[0:a]aformat=channel_layouts=stereo,avectorscope=s=${width}x${height}:m=lissajous:draw=line:rc=${r}:gc=${g}:bc=${b}:rf=25:gf=25:bf=25:rate=30,format=yuv420p${videoSpeedFilter}[scope];color=c=${bgColor}:s=${width}x${height}:r=30:d=${targetDuration}[bg];[bg][scope]overlay=(W-w)/2:(H-h)/2:shortest=1[v]`;
  } else if (visualizerStyle === 'minimal' || visualizerStyle === 'minimal_wave') {
    const halfHeight = Math.round(height * 0.5);
    filterComplex = `color=c=${bgColor}:s=${width}x${height}:r=30:d=${targetDuration},drawgrid=w=64:h=64:t=1:c=0x222228@0.3[bggrid];[0:a]showwaves=s=${width}x${halfHeight}:mode=p2p:colors=${fgColor}@0.85:rate=30,format=yuv420p${videoSpeedFilter}[waves];[bggrid][waves]overlay=0:(H-h)/2:shortest=1[v]`;
  } else if (visualizerStyle === 'none') {
    filterComplex = `color=c=${bgColor}:s=${width}x${height}:r=30:d=${targetDuration},format=yuv420p[v]`;
  } else {
    // Default waveform (including obsidian_pulse)
    filterComplex = `[0:a]showwaves=s=${width}x${height}:mode=line:colors=${fgColor}@0.9:scale=cbrt:rate=30,format=yuv420p${videoSpeedFilter}[waves];color=c=${bgColor}:s=${width}x${height}:r=30:d=${targetDuration}[bg];[bg][waves]overlay=(W-w)/2:(H-h)/2:shortest=1[v]`;
  }

  const synthesisThreads = getOptimalFfmpegThreads() === '1' && os.platform() === 'linux' ? '1' : '0';
  const args: string[] = [
    '-threads', synthesisThreads,
    '-i', audioPath,
  ];

  const fmt = (outputFormat || (outputPath ? path.extname(outputPath).replace('.', '') : 'mp4')).toLowerCase();

  if (fmt === 'gif') {
    filterComplex += ';[v]split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse[gifv]';
    args.push('-filter_complex', filterComplex, '-map', '[gifv]', '-loop', '0', '-an', '-shortest');
  } else {
    args.push('-filter_complex', filterComplex, '-map', '[v]', '-map', '0:a:0');

    if (speed > 0 && speed !== 1.0) {
      args.push('-af', buildAtempoFilter(speed));
    }

    if (fmt === 'mp4' || fmt === 'mov' || fmt === 'mkv') {
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
      if (fmt === 'mp4' || fmt === 'mov') {
        args.push('-movflags', 'faststart');
      }
    } else if (fmt === 'webm') {
      args.push('-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '30');
      args.push('-c:a', 'libopus', '-b:a', '128k', '-ar', '48000');
    }
    args.push('-shortest');
  }

  if (outputPath) {
    args.push('-y', outputPath);
  }

  const result: any = [...args];
  result.args = args;
  result.targetDuration = targetDuration;
  result.strategy = 'AUDIO-VISUALIZER-SYNTHESIS';
  result.reason = `Procedural ${visualizerStyle} visualizer synthesized on Celestial Obsidian backdrop`;
  return result as SynthesisResult;
}

export function getFfprobePath(): string {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  if (env.FFPROBE_PATH && env.FFPROBE_PATH !== 'ffprobe') return env.FFPROBE_PATH;
  if (!env.FFMPEG_PATH || env.FFMPEG_PATH === 'ffmpeg') return 'ffprobe';
  const dir = path.dirname(env.FFMPEG_PATH);
  const ext = path.extname(env.FFMPEG_PATH);
  return path.join(dir, `ffprobe${ext}`);
}

export function buildFfmpegInputArgs(
  source: string,
  isRemote: boolean,
  remoteHeaders?: string,
  constrainDecoderThreads?: boolean
): string[] {
  const shouldConstrain =
    typeof constrainDecoderThreads === 'boolean'
      ? constrainDecoderThreads
      : !process.env.VITEST && getOptimalFfmpegThreads() === '1';
  const threadArgs = shouldConstrain ? ['-threads', '1'] : [];
  if (!isRemote) {
    return [...threadArgs, '-i', source];
  }
  return [
    ...threadArgs,
    ...(remoteHeaders ? ['-headers', remoteHeaders] : []),
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-i', source,
  ];
}

const probeCache = new Map<string, MediaStreamInfo>();
const MAX_PROBE_CACHE = 256;
let activeProbes = 0;
const probeWaiters: Array<() => void> = [];

function acquireProbeSlot(): Promise<() => void> {
  const maxProbes = getOptimalFfmpegThreads() === '1' ? 1 : 8;
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeProbes = Math.max(0, activeProbes - 1);
      const next = probeWaiters.shift();
      if (next) next();
    };
  };

  if (activeProbes < maxProbes) {
    activeProbes += 1;
    return Promise.resolve(makeRelease());
  }

  return new Promise((resolve) => {
    probeWaiters.push(() => {
      activeProbes += 1;
      resolve(makeRelease());
    });
  });
}

function setProbeCache(key: string, info: MediaStreamInfo): void {
  if (probeCache.size >= MAX_PROBE_CACHE) {
    const firstKey = probeCache.keys().next().value;
    if (firstKey !== undefined) probeCache.delete(firstKey);
  }
  probeCache.set(key, info);
}

async function tryFastProbeWav(filePath: string, fileSize: number): Promise<MediaStreamInfo | null> {
  if (fileSize < 44 || path.extname(filePath).toLowerCase() !== '.wav') return null;
  let handle: fs.promises.FileHandle | null = null;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    handle = await fs.promises.open(filePath, 'r');
    const headerLen = Math.min(256, fileSize);
    const buf = Buffer.alloc(headerLen);
    const { bytesRead } = await handle.read(buf, 0, headerLen, 0);
    if (bytesRead < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }

    let offset = 12;
    let audioFormat = 0;
    let byteRate = 0;
    let bitsPerSample = 16;
    let dataBytes = -1;

    while (offset + 8 <= bytesRead) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const dataStart = offset + 8;

      if (chunkId === 'fmt ' && dataStart + 16 <= bytesRead) {
        audioFormat = buf.readUInt16LE(dataStart);
        byteRate = buf.readUInt32LE(dataStart + 8);
        bitsPerSample = buf.readUInt16LE(dataStart + 14);
      } else if (chunkId === 'data') {
        dataBytes = chunkSize;
        break;
      }

      if (chunkSize === 0 && chunkId !== 'data') break;
      offset = dataStart + chunkSize + (chunkSize % 2);
    }

    if (audioFormat !== 1 || byteRate <= 0) return null;
    const effectiveBytes = dataBytes >= 0 ? dataBytes : Math.max(0, fileSize - 44);
    const duration = effectiveBytes / byteRate;
    const audioCodec =
      bitsPerSample === 24 ? 'pcm_s24le' : bitsPerSample === 32 ? 'pcm_s32le' : 'pcm_s16le';

    return {
      hasVideo: false,
      hasAudio: true,
      audioCodec,
      duration: isFinite(duration) && duration > 0 ? duration : 0,
      formatName: 'wav',
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function probeMediaStreams(inputPath: string, extraHeaders?: string): Promise<MediaStreamInfo> {
  const isRemote = inputPath.startsWith('https://') || inputPath.startsWith('http://');
  const useFastPath = !process.env.VITEST && !isRemote && !extraHeaders;
  let cacheKey: string | null = null;

  if (useFastPath) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const st = await fs.promises.stat(inputPath);
      if (st.isFile()) {
        cacheKey = `${inputPath}:${st.size}:${st.mtimeMs}`;
        const cached = probeCache.get(cacheKey);
        if (cached) return cached;

        const fastWav = await tryFastProbeWav(inputPath, st.size);
        if (fastWav) {
          setProbeCache(cacheKey, fastWav);
          return fastWav;
        }
      }
    } catch {
      // Fall through to ffprobe
    }
  }

  const releaseProbe = !process.env.VITEST ? await acquireProbeSlot() : () => {};
  try {
    const result = await new Promise<MediaStreamInfo>((resolve) => {
      const ffprobePath = getFfprobePath();
      const probeArgs = [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        ...(extraHeaders ? ['-headers', extraHeaders] : []),
        inputPath,
      ];
      const ffprobe = cp.spawn(ffprobePath, probeArgs);

      const timeoutTimer = isRemote
        ? setTimeout(() => {
            try { ffprobe.kill('SIGKILL'); } catch {}
            resolve({ hasVideo: false, hasAudio: false, duration: 0 });
          }, 15_000)
        : null;
      if (timeoutTimer && typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }

      let output = '';
      ffprobe.stdout.on('data', chunk => output += chunk.toString());

      ffprobe.on('close', code => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (code !== 0) {
          return resolve({ hasVideo: false, hasAudio: false, duration: 0 });
        }
        try {
          const data = JSON.parse(output);
          const streams = data.streams || [];
          const format = data.format || {};

          const videoStream = streams.find((s: any) => s.codec_type === 'video');
          const audioStream = streams.find((s: any) => s.codec_type === 'audio');

          let duration = parseFloat(format.duration);
          if (!isFinite(duration) || duration <= 0) {
            const streamWithDur = streams.find((s: any) => isFinite(parseFloat(s.duration)) && parseFloat(s.duration) > 0);
            duration = streamWithDur ? parseFloat(streamWithDur.duration) : 0;
          }

          resolve({
            hasVideo: !!videoStream,
            hasAudio: !!audioStream,
            videoCodec: videoStream?.codec_name,
            audioCodec: audioStream?.codec_name,
            duration: isFinite(duration) && duration > 0 ? duration : 0,
            formatName: format.format_name,
          });
        } catch {
          resolve({ hasVideo: false, hasAudio: false, duration: 0 });
        }
      });

      ffprobe.on('error', () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        resolve({ hasVideo: false, hasAudio: false, duration: 0 });
      });
    });

    if (cacheKey && (result.hasVideo || result.hasAudio || result.duration > 0)) {
      setProbeCache(cacheKey, result);
    }
    return result;
  } finally {
    releaseProbe();
  }
}

const HW_ENCODER_RE = /_(nvenc|vaapi|qsv|amf|videotoolbox|mf)$/i;
const encoderProbeCache = new Map<string, boolean>();
const encoderProbeInFlight = new Map<string, Promise<boolean>>();
const compiledEncodersCache = new Map<string, Promise<Set<string>>>();
const sharedTextEncoder = new TextEncoder();
const MAX_STDERR_TAIL_BYTES = 16_384;

function getCompiledEncoders(): Promise<Set<string>> {
  const ffmpegPath = env.FFMPEG_PATH;
  const cached = compiledEncodersCache.get(ffmpegPath);
  if (cached) return cached;

  const probe = new Promise<Set<string>>((resolve) => {
    const ffmpeg = cp.spawn(ffmpegPath, ['-encoders']);
    let output = '';
    ffmpeg.stdout?.on('data', chunk => { output += chunk.toString(); });
    ffmpeg.stderr?.on('data', chunk => { output += chunk.toString(); });

    ffmpeg.on('close', code => {
      if (code !== 0) {
        // Don't permanently cache transient failure
        compiledEncodersCache.delete(ffmpegPath);
        return resolve(new Set());
      }
      resolve(new Set(output.split(/\W+/).filter(Boolean)));
    });

    ffmpeg.on('error', () => {
      compiledEncodersCache.delete(ffmpegPath);
      resolve(new Set());
    });
  });

  compiledEncodersCache.set(ffmpegPath, probe);
  return probe;
}

async function hasCompiledEncoder(encoderName: string): Promise<boolean> {
  const encoders = await getCompiledEncoders();
  return encoders.has(encoderName);
}

function canInitializeHardwareEncoder(encoderName: string): Promise<boolean> {
  return new Promise((resolve) => {
    const isVaapi = encoderName.toLowerCase().endsWith('_vaapi');
    // 1-frame null-sink dry run verifies GPU driver/device availability (e.g. avoids false positives for nvenc on CPU-only Linux)
    const probeArgs = [
      '-v', 'error',
      ...(isVaapi ? ['-vaapi_device', '/dev/dri/renderD128'] : []),
      '-f', 'lavfi',
      '-i', 'color=c=black:s=128x128:d=0.1',
      ...(isVaapi ? ['-vf', 'format=nv12,hwupload'] : ['-pix_fmt', 'yuv420p']),
      '-frames:v', '1',
      '-c:v', encoderName,
      '-f', 'null',
      '-',
    ];
    const ffmpeg = cp.spawn(env.FFMPEG_PATH, probeArgs);

    const timer = setTimeout(() => {
      try { ffmpeg.kill('SIGKILL'); } catch {}
      resolve(false);
    }, 5000);

    ffmpeg.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0);
    });

    ffmpeg.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export async function isEncoderAvailable(encoderName: string): Promise<boolean> {
  const cacheKey = `${env.FFMPEG_PATH}:${encoderName}`;
  const cached = encoderProbeCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const inFlight = encoderProbeInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const probePromise = (async () => {
    const compiled = await hasCompiledEncoder(encoderName);
    if (!compiled) {
      encoderProbeCache.set(cacheKey, false);
      return false;
    }

    const available = HW_ENCODER_RE.test(encoderName)
      ? await canInitializeHardwareEncoder(encoderName)
      : true;

    encoderProbeCache.set(cacheKey, available);
    return available;
  })();

  encoderProbeInFlight.set(cacheKey, probePromise);
  try {
    return await probePromise;
  } finally {
    encoderProbeInFlight.delete(cacheKey);
  }
}

const HW_ENCODER_CANDIDATES: Record<'hevc' | 'h264' | 'av1' | 'vp9', readonly string[]> = {
  hevc: ['hevc_videotoolbox', 'hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'hevc_vaapi', 'hevc_mf'],
  h264: ['h264_videotoolbox', 'h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_vaapi', 'h264_mf'],
  av1: ['av1_videotoolbox', 'av1_nvenc', 'av1_amf', 'av1_qsv', 'av1_vaapi'],
  vp9: ['vp9_qsv', 'vp9_vaapi'],
};

/**
 * Resolves the best working hardware video encoder across macOS (VideoToolbox),
 * Windows (NVENC, AMF, QSV, MediaFoundation), and Linux (NVENC, QSV, VAAPI, AMF).
 */
export async function resolveBestHardwareEncoder(
  codec: 'hevc' | 'h264' | 'av1' | 'vp9'
): Promise<string | null> {
  // eslint-disable-next-line security/detect-object-injection
  const candidates = HW_ENCODER_CANDIDATES[codec] || [];
  for (const encoder of candidates) {
    if (await isEncoderAvailable(encoder)) {
      return encoder;
    }
  }
  return null;
}

/**
 * Maps a CRF-style target (18–35) to the native quality flags for each OS GPU encoder.
 */
export function buildHardwareQualityArgs(hwEncoder: string, crf: number): string[] {
  const lower = hwEncoder.toLowerCase();
  if (lower.includes('videotoolbox')) {
    // VideoToolbox uses 1-100 quality scale (100 = best quality, 1 = max compression)
    // Invert CRF (18-35) so CRF 18 -> 85, CRF 28 -> 50, CRF 35 -> 25
    const vtQuality = Math.max(15, Math.min(95, Math.round(85 - ((crf - 18) * (60 / 17)))));
    return ['-c:v', hwEncoder, '-q:v', String(vtQuality)];
  }
  if (lower.includes('nvenc')) {
    return ['-c:v', hwEncoder, '-cq:v', String(crf)];
  }
  if (lower.includes('amf')) {
    return ['-c:v', hwEncoder, '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf)];
  }
  if (lower.includes('qsv')) {
    return ['-c:v', hwEncoder, '-global_quality', String(crf)];
  }
  if (lower.includes('vaapi')) {
    return ['-vaapi_device', '/dev/dri/renderD128', '-c:v', hwEncoder, '-qp', String(crf)];
  }
  if (lower.includes('_mf')) {
    const mfQuality = Math.max(20, Math.min(95, 100 - (crf - 18) * 4));
    return ['-c:v', hwEncoder, '-quality', String(mfQuality)];
  }
  return ['-c:v', hwEncoder, '-q:v', String(crf)];
}

export async function getMediaDuration(inputPath: string): Promise<number> {
  const info = await probeMediaStreams(inputPath);
  return info.duration;
}

import os from 'node:os';

let cachedLinuxCgroupSingleThread: boolean | null = null;

function isLinuxCgroupConstrained(): boolean {
  if (cachedLinuxCgroupSingleThread !== null) return cachedLinuxCgroupSingleThread;
  if (os.platform() !== 'linux') {
    cachedLinuxCgroupSingleThread = false;
    return false;
  }
  let constrained = false;
  try {
    const hostMem = os.totalmem();
    const memMaxRaw = (() => {
      for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          const v = fs.readFileSync(p, 'utf8').trim();
          if (v && v !== 'max') return Number.parseInt(v, 10);
        } catch {}
      }
      return null;
    })();
    if (memMaxRaw !== null && Number.isFinite(memMaxRaw) && memMaxRaw > 0 && memMaxRaw < hostMem && memMaxRaw <= 1.5 * 1024 * 1024 * 1024) {
      constrained = true;
    } else {
      try {
        const cpuMax = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
        const [q, p] = cpuMax.split(/\s+/);
        if (q && p && q !== 'max') {
          const cores = Number.parseInt(q, 10) / Number.parseInt(p, 10);
          if (Number.isFinite(cores) && cores < 2) constrained = true;
        }
      } catch {}
    }
  } catch {}
  cachedLinuxCgroupSingleThread = constrained;
  return constrained;
}

export function getOptimalFfmpegThreads(): string {
  if (process.env.RENDER === 'true') {
    return '1';
  }
  // Respect Linux cgroup RAM/CPU quotas (e.g. Render 512 MB / 0.15 vCPU) so FFmpeg stays single-threaded and avoids OOM.
  if (isLinuxCgroupConstrained()) {
    return '1';
  }

  // On unconstrained local macOS/Windows/Linux workstations, let FFmpeg auto-thread across all CPU cores
  return '0';
}

export function executeFfmpeg(inputPath: string, args: string[], customDuration?: number): ReadableStream {
  let ffmpegProc: ChildProcess | null = null;
  let hasExited = false;
  let isCancelled = false;
  let abortedByMemGuard = false;
  let killTimer: NodeJS.Timeout | null = null;
  let memWatchTimer: NodeJS.Timeout | null = null;
  let exitPromiseResolve: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve;
  });

  const stopMemWatch = () => {
    if (memWatchTimer) {
      clearInterval(memWatchTimer);
      memWatchTimer = null;
    }
  };

  const markExited = () => {
    stopMemWatch();
    if (!hasExited) {
      hasExited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (exitPromiseResolve) {
        exitPromiseResolve();
      }
    }
  };

  let terminatePromise: Promise<void> | null = null;
  const terminateProcess = (): Promise<void> => {
    if (hasExited) return Promise.resolve();
    if (!ffmpegProc) {
      return Promise.resolve();
    }
    if (!terminatePromise) {
      terminatePromise = (async () => {
        if (hasExited) return;
        if (ffmpegProc && typeof ffmpegProc.kill === 'function') {
          try {
            ffmpegProc.kill('SIGTERM');
          } catch {}

          killTimer = setTimeout(() => {
            if (!hasExited && ffmpegProc && typeof ffmpegProc.kill === 'function') {
              try {
                ffmpegProc.kill('SIGKILL');
              } catch {}
            }
          }, 500);

          if (killTimer && typeof killTimer.unref === 'function') {
            killTimer.unref();
          }
        } else {
          markExited();
        }

        await exitPromise;
      })();
    }
    return terminatePromise;
  };

  return new ReadableStream({
    async start(controller) {
      try {
        const duration = customDuration !== undefined ? customDuration : await getMediaDuration(inputPath);
        if (isCancelled) {
          markExited();
          return;
        }

        const hasThreads = args.includes('-threads');
        const ffmpegArgs = hasThreads 
          ? [...args, '-progress', 'pipe:1']
          : ['-threads', getOptimalFfmpegThreads(), ...args, '-progress', 'pipe:1'];

        if (isCancelled) {
          markExited();
          return;
        }

        // Reclaim V8 upload buffers immediately before spawning FFmpeg in constrained containers
        if (!process.env.VITEST && getOptimalFfmpegThreads() === '1') {
          const gcFn = (globalThis as { gc?: () => void }).gc;
          if (typeof gcFn === 'function') {
            try { gcFn(); } catch {}
          }
        }

        const ffmpeg = cp.spawn(env.FFMPEG_PATH, ffmpegArgs);
        ffmpegProc = ffmpeg;

        // Pre-OOM circuit breaker: stop only the ffmpeg subprocess at 90% cgroup RAM so
        // the Node.js web service never gets OOM-killed (Exit 137) by Render.
        const enableMemGuard =
          (!process.env.VITEST && readMemoryTelemetry().constrained) ||
          Boolean((globalThis as Record<string, unknown>).__FORCE_FFMPEG_MEM_GUARD_IN_TEST);
        if (enableMemGuard) {
          memWatchTimer = setInterval(() => {
            if (hasExited || isCancelled || abortedByMemGuard) {
              stopMemWatch();
              return;
            }
            const mem = readMemoryTelemetry(true);
            if (mem.constrained && mem.usageRatio >= 0.9) {
              abortedByMemGuard = true;
              stopMemWatch();
              try { ffmpeg.kill('SIGKILL'); } catch {}
            }
          }, 400);
          if (typeof memWatchTimer.unref === 'function') {
            memWatchTimer.unref();
          }
        }

        ffmpeg.on('error', (err) => {
          markExited();
          if (isCancelled) return;
        });
        ffmpeg.stdin?.on('error', () => {});
        ffmpeg.stdout?.on('error', () => {});
        ffmpeg.stderr?.on('error', () => {});

        if (isCancelled) {
          await terminateProcess();
          return;
        }

        // Only lower CPU priority inside constrained cloud containers; on local workstations
        // let Apple Silicon schedule Performance (P) cores and Windows 11 avoid EcoQoS E-core throttling.
        if (ffmpeg.pid && getOptimalFfmpegThreads() === '1') {
          try {
            os.setPriority(ffmpeg.pid, os.constants.priority.PRIORITY_LOW);
          } catch {}
        }
        
        let stderrLog = '';
        let lastEmittedProgress = -1;
        let progressBuffer = '';

        const emitProgressFromText = (text: string) => {
          if (!isFinite(duration) || duration <= 0) return;
          let lastTimeMs = -1;
          const re = /out_time_ms=(\d+)/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(text)) !== null) {
            lastTimeMs = parseInt(m[1], 10);
          }
          if (lastTimeMs >= 0) {
            const progress = Math.round(Math.min(100, Math.max(0, (lastTimeMs / 1000000 / duration) * 100)));
            if (progress !== lastEmittedProgress) {
              lastEmittedProgress = progress;
              try {
                controller.enqueue(sharedTextEncoder.encode(`data: ${JSON.stringify({ progress })}\n\n`));
              } catch {}
            }
          }
        };

        ffmpeg.stdout?.on('data', (chunk) => {
          if (isCancelled) return;
          progressBuffer += chunk.toString();
          const lastNewline = progressBuffer.lastIndexOf('\n');
          if (lastNewline !== -1) {
            const complete = progressBuffer.slice(0, lastNewline);
            progressBuffer = progressBuffer.slice(lastNewline + 1);
            emitProgressFromText(complete);
          }
        });

        ffmpeg.stderr?.on('data', chunk => {
          stderrLog += chunk.toString();
          if (stderrLog.length > MAX_STDERR_TAIL_BYTES) {
            stderrLog = stderrLog.slice(-MAX_STDERR_TAIL_BYTES);
          }
        });

        ffmpeg.stdout?.on('error', () => {});
        ffmpeg.stderr?.on('error', () => {});

        ffmpeg.on('exit', () => {
          markExited();
        });

        await new Promise((resolve, reject) => {
          ffmpeg.on('close', code => {
            markExited();
            if (isCancelled) {
              resolve(null);
              return;
            }
            if (progressBuffer) {
              emitProgressFromText(progressBuffer);
              progressBuffer = '';
            }
            if (abortedByMemGuard) {
              reject(new Error('[SAFE:ENCODE_MEMORY_GUARD] Stopped FFmpeg subprocess before container OOM limit'));
              return;
            }
            if (code !== 0) {
              console.error('executeFfmpeg failed code:', code, 'stderr:', stderrLog);
              const errorSnippet = stderrLog.length > 200 ? stderrLog.slice(-200).trim() : stderrLog;
              reject(new Error(`FFmpeg error: ${errorSnippet}`));
            } else {
              resolve(null);
            }
          });
          ffmpeg.on('error', err => {
            markExited();
            if (isCancelled) {
              resolve(null);
              return;
            }
            reject(err);
          });
        });

        if (!isCancelled) {
          try {
            controller.enqueue(sharedTextEncoder.encode(`data: ${JSON.stringify({ status: 'done' })}\n\n`));
          } catch {}
        }
      } catch (err: any) {
        if (!isCancelled) {
          try {
            controller.enqueue(sharedTextEncoder.encode(`data: ${JSON.stringify({ error: err.message })}\n\n`));
          } catch {}
        }
      } finally {
        markExited();
        try {
          controller.close();
        } catch {}
      }
    },
    async cancel(reason) {
      isCancelled = true;
      await terminateProcess();
    }
  });
}

