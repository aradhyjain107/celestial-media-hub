import cp, { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../system/env';
import * as ffmpegLib from './ffmpeg';

const execFileAsync = typeof cp.execFile === 'function' ? promisify(cp.execFile) : null;

/**
 * Linear-time parser for yt-dlp `[download]  42.5%` progress lines.
 * Avoids any backtracking regex so ESLint security/detect-unsafe-regex stays clean.
 */
export function parseDownloadPercent(line: string): number | null {
  const markerIdx = line.indexOf('[download]');
  if (markerIdx === -1) return null;
  let i = markerIdx + '[download]'.length;
  while (i < line.length && line.charCodeAt(i) <= 32) i++;
  const numStart = i;
  let seenDot = false;
  while (i < line.length) {
    const ch = line.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      i++;
    } else if (ch === 46 && !seenDot) {
      seenDot = true;
      i++;
    } else {
      break;
    }
  }
  if (i === numStart || i >= line.length || line.charCodeAt(i) !== 37) return null;
  const pct = Number.parseFloat(line.slice(numStart, i));
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
}

function isYoutubeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'youtube.com' ||
      host === 'www.youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtu.be' ||
      host.endsWith('.youtube.com')
    );
  } catch {
    return false;
  }
}

function appendFfmpegLocationIfExplicit(args: string[]): void {
  const ffmpegLoc = env.FFMPEG_PATH?.trim();
  if (!ffmpegLoc || args.includes('--ffmpeg-location')) return;
  args.push('--ffmpeg-location', ffmpegLoc);
}

function isLowMemoryContainer(): boolean {
  if (process.env.RENDER === 'true') return true;
  if (os.platform() !== 'linux') return false;
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (raw && raw !== 'max') {
      const bytes = Number.parseInt(raw, 10);
      if (Number.isFinite(bytes) && bytes > 0 && bytes <= 768 * 1024 * 1024) {
        return true;
      }
    }
  } catch {
    // Ignore cgroup read errors
  }
  return false;
}

function appendOptionalRuntimeArgs(args: string[]): void {
  if (!args.includes('--ignore-config')) {
    args.push('--ignore-config');
  }
  // Prefer lightweight QuickJS (~100 MB less RSS than Deno V8) inside 512 MB cloud containers.
  if (
    isLowMemoryContainer() &&
    !args.includes('--js-runtimes') &&
    fs.existsSync('/usr/local/bin/qjs')
  ) {
    args.push('--no-js-runtimes', '--js-runtimes', 'quickjs:/usr/local/bin/qjs');
  }
  const cookiesPath = process.env.YTDLP_COOKIES_PATH?.trim();
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (cookiesPath && fs.existsSync(cookiesPath) && !args.includes('--cookies')) {
    args.push('--cookies', cookiesPath);
  }
  const proxyUrl = process.env.YTDLP_PROXY?.trim();
  if (proxyUrl && !args.includes('--proxy')) {
    args.push('--proxy', proxyUrl);
  }
}

function classifyYtdlpFailureCode(stderrLog: string, exitCode?: number | null, signal?: string | null): string | null {
  if (signal === 'SIGKILL' || exitCode === 137) {
    return 'MEMORY_LIMIT_EXCEEDED';
  }
  const lower = stderrLog.toLowerCase();
  if (
    lower.includes('sign in to confirm') ||
    lower.includes('not a bot') ||
    lower.includes('bot verification') ||
    lower.includes('please sign in') ||
    lower.includes('login_required')
  ) {
    return 'YOUTUBE_BOT_CHECK';
  }
  if (
    lower.includes('sign in to confirm your age') ||
    lower.includes('age-restricted') ||
    lower.includes('members-only')
  ) {
    return 'AGE_RESTRICTED';
  }
  if (
    lower.includes('video unavailable') ||
    lower.includes('private video') ||
    lower.includes('this video has been removed') ||
    lower.includes('not available in your country') ||
    lower.includes('copyright')
  ) {
    return 'MEDIA_UNAVAILABLE';
  }
  if (lower.includes('http error 429') || lower.includes('too many requests')) {
    return 'YOUTUBE_RATE_LIMIT';
  }
  if (lower.includes('requested format is not available') || lower.includes('only images are available')) {
    return 'FORMAT_UNAVAILABLE';
  }
  if (lower.includes('postprocessing:') || lower.includes('conversion failed') || lower.includes('ffprobe and ffmpeg not found')) {
    return 'POSTPROCESS_FAILED';
  }
  if (lower.includes('timed out')) {
    return 'UPSTREAM_TIMEOUT';
  }
  if (
    lower.includes('failed to extract') ||
    lower.includes('player response') ||
    lower.includes('js challenge') ||
    lower.includes('no supported javascript runtime') ||
    lower.includes('nsig') ||
    lower.includes('unable to extract')
  ) {
    return 'YOUTUBE_EXTRACTOR_FAILED';
  }
  if (lower.includes('larger than max-filesize') || lower.includes('file is larger than')) {
    return 'WORKLOAD_EXCEEDS_CLOUD_LIMIT';
  }
  if (lower.includes('file name too long')) {
    return 'FILENAME_TOO_LONG';
  }
  if (lower.includes('live event') || lower.includes('is_live')) {
    return 'LIVESTREAM_UNSUPPORTED';
  }
  if (lower.includes('http error 403') || lower.includes('unable to download') || lower.includes('connection reset') || lower.includes('urlopen')) {
    return 'NETWORK_ERROR';
  }
  if (lower.includes('out of memory') || lower.includes('cannot allocate memory')) {
    return 'MEMORY_LIMIT_EXCEEDED';
  }
  return null;
}

function isRetryableYoutubeClientError(stderrLog: string): boolean {
  const lower = stderrLog.toLowerCase();
  return (
    lower.includes('sign in to confirm') ||
    lower.includes('not a bot') ||
    lower.includes('http error 403') ||
    lower.includes('http error 416') ||
    lower.includes('requested format is not available') ||
    lower.includes('failed to extract any player response') ||
    lower.includes('no supported javascript runtime') ||
    lower.includes('sabr') ||
    lower.includes('premature') ||
    lower.includes('unable to download video data') ||
    lower.includes('eof occurred') ||
    lower.includes('fragment')
  );
}

async function fetchYoutubeOembedFallback(url: string): Promise<YtdlpVideoInfo | null> {
  if (!isYoutubeUrl(url)) return null;
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
    const res = await fetch(endpoint, {
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && typeof data.title === 'string' && data.title.trim()) {
      return {
        title: data.title.trim(),
        thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined,
      };
    }
  } catch {
    // Ignore oEmbed network errors cleanly
  }
  return null;
}

function isTemporaryArtifact(filename: string): boolean {
  if (filename === 'output.zip' || filename.startsWith('.')) return true;
  if (
    filename.endsWith('.part') ||
    filename.endsWith('.ytdl') ||
    filename.endsWith('.tmp') ||
    filename.endsWith('.temp.mp4')
  ) {
    return true;
  }
  // Unmerged yt-dlp intermediate stream files like "video.f137.mp4" or "video.fdash-123v.mp4"
  if (/\.f[0-9A-Za-z_-]+\.(mp4|m4a|webm|mkv)$/i.test(filename)) {
    return true;
  }
  return false;
}

export function listCompletedMediaFiles(dir: string): string[] {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(dir)) return [];
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return fs.readdirSync(dir).filter((f) => {
      if (isTemporaryArtifact(f)) return false;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const st = fs.statSync(path.join(dir, f));
        return st.isFile() && st.size > 0;
      } catch {
        return true;
      }
    });
  } catch {
    return [];
  }
}

async function ensurePlayableMp4Files(dir: string): Promise<void> {
  const ffmpegBin = env.FFMPEG_PATH || 'ffmpeg';
  const ffprobeBin = env.FFPROBE_PATH || (ffmpegBin.endsWith('/ffmpeg') ? ffmpegBin.replace(/\/ffmpeg$/, '/ffprobe') : 'ffprobe');
  const files = listCompletedMediaFiles(dir).filter((f) => f.toLowerCase().endsWith('.mp4'));
  const maxReencodeBytes = isLowMemoryContainer() ? 40 * 1024 * 1024 : 350 * 1024 * 1024;

  const runExec = async (
    bin: string,
    execArgs: string[],
    timeout: number
  ): Promise<{ stdout: string; stderr: string }> => {
    if (execFileAsync) {
      const res = await execFileAsync(bin, execArgs, {
        encoding: 'utf8',
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
    }
    const out = await new Promise<string>((resolve, reject) => {
      const proc = cp.spawn(bin, execArgs);
      let stdout = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error('timeout'));
      }, timeout);
      proc.stdout?.on('data', (c) => { stdout += c.toString(); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(`exit ${code}`));
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return { stdout: out, stderr: '' };
  };

  for (const file of files) {
    const fullPath = path.join(dir, file);
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const fileSize = fs.statSync(fullPath).size;
      if (fileSize > maxReencodeBytes) continue;
    } catch {
      continue;
    }
    let videoCodec = '';
    let pixFmt = '';
    try {
      const { stdout: probeOut } = await runExec(
        ffprobeBin,
        [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=codec_name,pix_fmt',
          '-of', 'default=noprint_wrappers=1:nokey=0',
          fullPath,
        ],
        10000
      );
      const codecMatch = probeOut.match(/codec_name=([^\r\n]+)/);
      const pixMatch = probeOut.match(/pix_fmt=([^\r\n]+)/);
      videoCodec = codecMatch ? codecMatch[1].trim() : '';
      pixFmt = pixMatch ? pixMatch[1].trim() : '';
    } catch {
      continue;
    }

    // QuickTime / Finder / iOS require h264 (yuv420p) inside .mp4; VP9/AV1 in .mp4 appears broken/corrupted
    if (videoCodec && (videoCodec !== 'h264' || (pixFmt && pixFmt !== 'yuv420p'))) {
      const tempOut = path.join(dir, `.reencode_${Date.now()}.temp.mp4`);
      try {
        let hwEncoder: string | null = null;
        if (!isLowMemoryContainer() && typeof (ffmpegLib as any).resolveBestHardwareEncoder === 'function') {
          hwEncoder = await (ffmpegLib as any).resolveBestHardwareEncoder('h264').catch(() => null);
        }

        const encodeArgs = ['-y', '-i', fullPath];
        if (hwEncoder && typeof (ffmpegLib as any).buildHardwareQualityArgs === 'function') {
          encodeArgs.push(...(ffmpegLib as any).buildHardwareQualityArgs(hwEncoder, 20));
          if (hwEncoder.includes('vaapi')) {
            encodeArgs.push('-vf', 'format=nv12,hwupload');
          } else {
            encodeArgs.push('-pix_fmt', 'yuv420p');
          }
        } else {
          encodeArgs.push(
            '-threads', isLowMemoryContainer() ? '1' : '0',
            '-c:v', 'libx264',
            '-preset', 'superfast',
            '-crf', '20',
            '-pix_fmt', 'yuv420p'
          );
        }
        encodeArgs.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempOut);

        await runExec(ffmpegBin, encodeArgs, 300000);
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        if (fs.existsSync(tempOut) && fs.statSync(tempOut).size > 0) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          fs.renameSync(tempOut, fullPath);
        }
      } catch {
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
        } catch {}
      }
    }
  }
}

export interface YtdlpPlaylistInfo {
  id: string;
  title: string;
  duration?: number;
}

export interface YtdlpVideoInfo {
  title: string;
  thumbnail?: string;
  duration?: number;
  isLive?: boolean;
  filesizeApprox?: number;
}

async function fetchVideoInfoAttempt(url: string, extraArgs: string[]): Promise<YtdlpVideoInfo> {
  const MAX_INFO_OUTPUT_CHARS = 2 * 1024 * 1024;
  return new Promise<YtdlpVideoInfo>((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-check-formats',
      '--socket-timeout', '15',
      '-O', '%(.{title,thumbnail,duration,filesize_approx,is_live,live_status,description,thumbnails})j',
      ...extraArgs,
    ];
    appendOptionalRuntimeArgs(args);
    appendFfmpegLocationIfExplicit(args);
    args.push('--', url);

    const ytdlp = cp.spawn(env.YTDLP_PATH, args);
    const timeout = setTimeout(() => {
      try {
        ytdlp.kill('SIGKILL');
      } catch {}
      reject(new Error('yt-dlp timed out fetching video info'));
    }, 35000);

    let output = '';
    let stderr = '';
    ytdlp.stdout.on('data', chunk => {
      if (output.length < MAX_INFO_OUTPUT_CHARS) {
        output += chunk.toString().slice(0, MAX_INFO_OUTPUT_CHARS - output.length);
      }
    });
    ytdlp.stderr?.on('data', chunk => stderr += chunk.toString());
    ytdlp.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) {
        return reject(
          Object.assign(
            new Error(`yt-dlp failed to fetch video info${stderr ? `: ${stderr.slice(0, 180)}` : ''}`),
            { stderrLog: stderr }
          )
        );
      }
      try {
        const line = output.trim().split(/\r?\n/).filter(Boolean).pop() || output.trim();
        const t = JSON.parse(line);
        const isIg = url.includes('instagram.com') || url.includes('instagr.am');
        const isLive = Boolean(t.is_live === true || t.live_status === 'is_live');
        resolve({
          title: t.title || (typeof t.description === 'string' && t.description.trim() ? t.description.trim().slice(0, 80) : isIg ? 'Instagram Media' : t.title),
          thumbnail: t.thumbnail || t.thumbnails?.[0]?.url,
          duration: typeof t.duration === 'number' && Number.isFinite(t.duration) ? t.duration : t.duration,
          isLive,
          filesizeApprox: typeof t.filesize_approx === 'number' && Number.isFinite(t.filesize_approx) ? t.filesize_approx : undefined,
        });
      } catch {
        reject(new Error('Failed to parse yt-dlp JSON'));
      }
    });
    ytdlp.on('error', err => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

export async function getVideoInfo(url: string): Promise<YtdlpVideoInfo> {
  try {
    return await fetchVideoInfoAttempt(url, []);
  } catch (err: unknown) {
    const stderr = (err && typeof err === 'object' ? (err as { stderrLog?: string }).stderrLog : '') || '';
    if (!process.env.VITEST && isYoutubeUrl(url) && isRetryableYoutubeClientError(stderr)) {
      try {
        return await fetchVideoInfoAttempt(url, ['--extractor-args', 'youtube:player_client=ios,mweb,tv_simply']);
      } catch {
        // Fall through to oEmbed fallback
      }
    }
    const oembedFallback = await fetchYoutubeOembedFallback(url);
    if (oembedFallback) {
      return oembedFallback;
    }
    throw err;
  }
}

export async function getPlaylistInfo(url: string): Promise<YtdlpPlaylistInfo[]> {
  return new Promise((resolve, reject) => {
    const args = ['--dump-json', '--flat-playlist', '--no-warnings', '--socket-timeout', '10'];
    appendOptionalRuntimeArgs(args);
    appendFfmpegLocationIfExplicit(args);
    args.push('--', url);

    const ytdlp = cp.spawn(env.YTDLP_PATH, args);
    const timeout = setTimeout(() => {
      try {
        ytdlp.kill('SIGKILL');
      } catch {}
      reject(new Error('yt-dlp timed out fetching playlist info'));
    }, 25000);

    let output = '';
    let stderr = '';
    ytdlp.stdout.on('data', chunk => output += chunk.toString());
    ytdlp.stderr?.on('data', chunk => stderr += chunk.toString());
    ytdlp.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) {
        return reject(new Error(`yt-dlp failed to fetch playlist info${stderr ? `: ${stderr.slice(0, 180)}` : ''}`));
      }
      try {
        const lines = output.trim().split('\n');
        const tracks = lines.filter(l => l.trim().length > 0).map(line => JSON.parse(line));
        const isIg = url.includes('instagram.com') || url.includes('instagr.am');
        resolve(tracks.map((t, idx) => ({
          id: t.id || String(idx + 1),
          title: t.title || (typeof t.description === 'string' && t.description.trim() ? t.description.trim().slice(0, 80) : isIg ? `Instagram Item #${idx + 1}` : t.title),
          duration: t.duration
        })));
      } catch (e) {
        reject(new Error('Failed to parse yt-dlp JSON'));
      }
    });
    ytdlp.on('error', err => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

export function executeYtdlp(jobDir: string, url: string, args: string[]): ReadableStream {
  let ytdlpProc: ChildProcess | null = null;
  let hasExited = false;
  let isCancelled = false;
  let killTimer: NodeJS.Timeout | null = null;
  let exitPromiseResolve: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve;
  });

  const markExited = () => {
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
    if (!ytdlpProc) {
      return Promise.resolve();
    }
    if (!terminatePromise) {
      terminatePromise = (async () => {
        if (hasExited) return;
        if (ytdlpProc && typeof ytdlpProc.kill === 'function') {
          try {
            ytdlpProc.kill('SIGTERM');
          } catch {}

          killTimer = setTimeout(() => {
            if (!hasExited && ytdlpProc && typeof ytdlpProc.kill === 'function') {
              try {
                ytdlpProc.kill('SIGKILL');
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
        if (isCancelled) {
          markExited();
          return;
        }

        const filesBefore = new Set(listCompletedMediaFiles(jobDir));
        const isInstagram = url.includes('instagram.com') || url.includes('instagr.am');
        const baseArgs = [...args];

        if (isInstagram) {
          if (!baseArgs.includes('-i') && !baseArgs.includes('--ignore-errors')) {
            baseArgs.push('-i');
          }
          const outIdx = baseArgs.indexOf('-o');
          if (outIdx !== -1 && outIdx + 1 < baseArgs.length) {
            baseArgs.splice(outIdx + 1, 1, '%(title).120s [%(id)s].%(ext)s');
          }
          const fmtIdx = baseArgs.indexOf('-f');
          if (fmtIdx !== -1 && fmtIdx + 1 < baseArgs.length && !baseArgs.includes('-x')) {
            baseArgs.splice(
              fmtIdx + 1,
              1,
              'best[format_id!*=dash][acodec!=none]/best[format_id!*=dash]+bestaudio/best[format_id!*=dash]/bestvideo[vcodec^=avc1]+bestaudio/bestvideo+bestaudio/best'
            );
          }
        }

        appendOptionalRuntimeArgs(baseArgs);
        appendFfmpegLocationIfExplicit(baseArgs);
        // Prevent ENAMETOOLONG on long Unicode podcast/lecture titles when .f137.mp4.part suffixes are appended
        if (!baseArgs.includes('--trim-filenames')) {
          baseArgs.push('--trim-filenames', '160');
        }
        // Explicitly select audio-only streams for -x extraction so multi-GB video tracks are never downloaded
        if (baseArgs.includes('-x') && !baseArgs.includes('-f') && !baseArgs.includes('--format')) {
          const afIdx = baseArgs.indexOf('--audio-format');
          const audioFmt = afIdx !== -1 && afIdx + 1 < baseArgs.length ? String(baseArgs[afIdx + 1]).toLowerCase() : '';
          if (audioFmt === 'm4a') {
            baseArgs.push('-f', 'bestaudio[ext=m4a]/bestaudio/best');
          } else {
            baseArgs.push('-f', 'bestaudio/best');
          }
        }
        // Guard Spotify ytsearch lookups against accidentally grabbing 3-hour loop mixes or live streams
        if (url.startsWith('ytsearch') && !baseArgs.includes('--match-filter')) {
          baseArgs.push('--match-filter', 'duration < 1200 & !is_live');
        }
        if (!baseArgs.includes('--buffer-size')) {
          baseArgs.push('--buffer-size', '16K');
        }
        if (!baseArgs.includes('--continue') && !baseArgs.includes('--no-continue')) {
          baseArgs.push('--continue');
        }
        if (isYoutubeUrl(url) && !baseArgs.includes('--http-chunk-size')) {
          baseArgs.push('--http-chunk-size', '10M');
        }
        // On local/high-spec hosts, download HLS/DASH fragments across 8 concurrent connections for 4x–8x faster throughput.
        // On constrained 512 MB cloud containers, cap concurrency and max file size to prevent OOM kills.
        if (isLowMemoryContainer()) {
          if (!process.env.VITEST) {
            if (!baseArgs.includes('-N') && !baseArgs.includes('--concurrent-fragments')) {
              baseArgs.push('--concurrent-fragments', '1');
            }
            if (!baseArgs.includes('--max-filesize')) {
              baseArgs.push('--max-filesize', '220M');
            }
          }
        } else if (
          !baseArgs.includes('-N') &&
          !baseArgs.includes('--concurrent-fragments')
        ) {
          baseArgs.push('--concurrent-fragments', '8');
        }
        // Prefer native H.264 + M4A when merging to MP4 so FFmpeg remuxes losslessly in seconds without re-encoding VP9/Opus.
        const mergeIdx = baseArgs.indexOf('--merge-output-format');
        if (
          mergeIdx !== -1 &&
          baseArgs[mergeIdx + 1] === 'mp4' &&
          !baseArgs.includes('-S') &&
          !baseArgs.includes('--format-sort')
        ) {
          baseArgs.push('-S', 'vcodec:h264,res,acodec:m4a');
        }
        if (!baseArgs.includes('--socket-timeout')) {
          baseArgs.push('--socket-timeout', '30');
        }
        if (!baseArgs.includes('--retries')) {
          baseArgs.push('--retries', '10');
        }
        if (!baseArgs.includes('--fragment-retries')) {
          baseArgs.push('--fragment-retries', '10');
        }
        if (!baseArgs.includes('--extractor-retries')) {
          baseArgs.push('--extractor-retries', '3');
        }
        baseArgs.push('--no-warnings', '--newline', '--progress');

        const DOWNLOAD_STALL_TIMEOUT_MS = 5 * 60 * 1000; // 5 min network stall guard
        const POSTPROCESS_TIMEOUT_MS = 60 * 60 * 1000;   // 60 min for FFmpeg mux/audio extraction on multi-hour files

        const runAttempt = async (extraArgs: string[]): Promise<{ stderrLog: string; timedOut: boolean }> => {
          if (isCancelled) {
            markExited();
            return { stderrLog: '', timedOut: false };
          }
          hasExited = false;
          terminatePromise = null;
          const attemptArgs = [...baseArgs, ...extraArgs, '--', url];
          const ytdlp = cp.spawn(env.YTDLP_PATH, attemptArgs, { cwd: jobDir });
          ytdlpProc = ytdlp;

          let timedOut = false;
          let inPostProcess = false;
          let emittedPostProcess = false;
          const emitPostProcess = () => {
            inPostProcess = true;
            if (!emittedPostProcess && !isCancelled) {
              emittedPostProcess = true;
              try {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ progress: 99, stage: 'postprocess' })}\n\n`));
              } catch {}
            }
          };
          let activityTimer: NodeJS.Timeout | null = null;
          const resetActivityTimer = (ms = inPostProcess ? POSTPROCESS_TIMEOUT_MS : DOWNLOAD_STALL_TIMEOUT_MS) => {
            if (activityTimer) clearTimeout(activityTimer);
            activityTimer = setTimeout(() => {
              if (!hasExited && ytdlp) {
                timedOut = true;
                try {
                  ytdlp.kill('SIGKILL');
                } catch {}
              }
            }, ms);
          };
          resetActivityTimer(DOWNLOAD_STALL_TIMEOUT_MS);

          let stderrLog = '';

          ytdlp.stdin?.on('error', () => {});
          ytdlp.stdout?.on('data', (chunk) => {
            const textChunk = chunk.toString();
            if (
              /\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|Fixup|Metadata)/i.test(textChunk) ||
              textChunk.includes('Deleting original file')
            ) {
              emitPostProcess();
            }
            const lines = textChunk.split(/[\r\n]+/);
            for (const line of lines) {
              const pct = parseDownloadPercent(line);
              if (pct !== null) {
                if (pct >= 99.5) {
                  emitPostProcess();
                }
                if (!isCancelled) {
                  try {
                    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ progress: pct })}\n\n`));
                  } catch {}
                }
              }
            }
            resetActivityTimer(inPostProcess ? POSTPROCESS_TIMEOUT_MS : DOWNLOAD_STALL_TIMEOUT_MS);
          });
          ytdlp.stderr?.on('data', (chunk) => {
            const errChunk = chunk.toString();
            stderrLog += errChunk;
            if (/\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|Fixup)/i.test(errChunk)) {
              emitPostProcess();
            }
            resetActivityTimer(inPostProcess ? POSTPROCESS_TIMEOUT_MS : DOWNLOAD_STALL_TIMEOUT_MS);
          });
          ytdlp.stdout?.on('error', () => {});
          ytdlp.stderr?.on('error', () => {});

          ytdlp.on('exit', () => {
            if (activityTimer) clearTimeout(activityTimer);
            markExited();
          });

          if (isCancelled) {
            await terminateProcess();
            return { stderrLog, timedOut };
          }

          await new Promise<void>((resolve, reject) => {
            ytdlp.on('close', (code, signal) => {
              if (activityTimer) clearTimeout(activityTimer);
              markExited();
              if (isCancelled) {
                resolve();
                return;
              }
              const filesAfter = listCompletedMediaFiles(jobDir);
              const downloadedNewFile = filesAfter.some((f) => !filesBefore.has(f));
              if (code !== 0 && !downloadedNewFile) {
                const detail = timedOut
                  ? 'yt-dlp timed out waiting for upstream media'
                  : signal
                    ? `yt-dlp killed by signal ${signal}`
                    : stderrLog.substring(0, 220) || 'process terminated';
                reject(
                  Object.assign(new Error(`yt-dlp error: ${detail}`), {
                    stderrLog: timedOut ? `${stderrLog}\ntimed out` : stderrLog,
                    exitCode: code,
                    signal,
                    timedOut,
                  })
                );
              } else {
                resolve();
              }
            });
            ytdlp.on('error', (err) => {
              if (activityTimer) clearTimeout(activityTimer);
              markExited();
              if (isCancelled) {
                resolve();
                return;
              }
              reject(err);
            });
          });

          return { stderrLog, timedOut };
        };

        try {
          await runAttempt([]);
        } catch (firstErr: unknown) {
          const errMeta = (firstErr && typeof firstErr === 'object' ? firstErr : {}) as {
            stderrLog?: string;
            exitCode?: number | null;
            signal?: string | null;
            timedOut?: boolean;
          };
          const firstStderr =
            errMeta.stderrLog ||
            (firstErr instanceof Error ? firstErr.message : '');

          const canRetry =
            !isCancelled &&
            !errMeta.timedOut &&
            errMeta.signal !== 'SIGKILL' &&
            errMeta.exitCode !== 137 &&
            isYoutubeUrl(url) &&
            isRetryableYoutubeClientError(firstStderr);

          if (canRetry) {
            try {
              await runAttempt(['--extractor-args', 'youtube:player_client=ios,mweb,tv_simply']);
            } catch (retryErr: unknown) {
              const retryMeta = (retryErr && typeof retryErr === 'object' ? retryErr : {}) as {
                stderrLog?: string;
                exitCode?: number | null;
                signal?: string | null;
              };
              const retryStderr = retryMeta.stderrLog || firstStderr;
              const code = classifyYtdlpFailureCode(
                `${firstStderr}\n${retryStderr}`,
                retryMeta.exitCode ?? errMeta.exitCode,
                retryMeta.signal ?? errMeta.signal
              );
              if (code) {
                throw new Error(`[SAFE:${code}] ${retryErr instanceof Error ? retryErr.message : 'yt-dlp failed'}`);
              }
              throw retryErr;
            }
          } else {
            const code = classifyYtdlpFailureCode(
              firstStderr,
              errMeta.exitCode,
              errMeta.signal
            );
            if (code) {
              throw new Error(`[SAFE:${code}] ${firstErr instanceof Error ? firstErr.message : 'yt-dlp failed'}`);
            }
            throw firstErr;
          }
        }

        if (!isCancelled) {
          await ensurePlayableMp4Files(jobDir);
          try {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ status: 'done' })}\n\n`));
          } catch {}
        }
      } catch (err: any) {
        if (!isCancelled) {
          try {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: err.message })}\n\n`));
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

