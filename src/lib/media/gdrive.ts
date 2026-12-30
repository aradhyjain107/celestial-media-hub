import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import type { ProblemCode } from '../agent/problemDetails';
import { createJobDir, sanitizeFilename } from '../system/temp';
import { isConstrainedContainer, type DeviceHardwareProfile } from '../system/serverHardwareProfiler';
import { readMemoryTelemetry } from '../system/workloadGovernor';

function safeSanitizeFilename(name: string): string {
  if (typeof sanitizeFilename === 'function') {
    return sanitizeFilename(name);
  }
  return path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

export type GDriveWorkload = 'videoEncode' | 'videoRemux' | 'audio' | 'photo';

export interface GDriveHardwareLimits {
  isConstrained: boolean;
  tierLabel: string;
  limitsMB: Record<GDriveWorkload, number>;
  maxOutputBytes: number | null;
}

export interface ResolvedGDriveStream {
  fileId: string;
  sourceUrl: string;
  streamUrl: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  ffmpegHeaders?: string;
}

export interface GDriveFormEntry {
  url: string;
  filename?: string;
  size?: number;
  mimetype?: string;
}

export class GDriveValidationError extends Error {
  status: number;
  code: ProblemCode;
  resolution: string;

  constructor(
    message: string,
    opts?: { status?: number; code?: ProblemCode; resolution?: string }
  ) {
    super(message);
    this.name = 'GDriveValidationError';
    this.status = opts?.status ?? 400;
    this.code = opts?.code ?? 'invalid_parameter';
    this.resolution =
      opts?.resolution ??
      'Verify the Google Drive link points to a public file ("Anyone with the link") and try again.';
  }
}

const FILE_ID_RE = /^[A-Za-z0-9_-]{10,80}$/;
const ALLOWED_GDRIVE_HOST_RE = /^[a-z0-9-]+\.googleusercontent\.com$/i;

export function isAllowedGoogleStreamHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'drive.google.com' ||
    host === 'drive.usercontent.google.com' ||
    ALLOWED_GDRIVE_HOST_RE.test(host)
  );
}

export function isPrivateIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return true;

  const v4Mapped = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const ipv4Parts = v4Mapped.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d{1,3}$/.test(p))) {
    const nums = ipv4Parts.map((p) => Number.parseInt(p, 10));
    if (nums.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (ip === '::1' || ip === '::') return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return true;
  }
  return false;
}

export function extractGoogleDriveFileId(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new GDriveValidationError('A Google Drive URL is required.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GDriveValidationError('Invalid Google Drive URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new GDriveValidationError('Google Drive URLs must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new GDriveValidationError('Embedded URL credentials are not permitted.');
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'drive.google.com' && host !== 'drive.usercontent.google.com') {
    throw new GDriveValidationError(
      'Only Google Drive file URLs (drive.google.com or drive.usercontent.google.com) are supported.'
    );
  }

  if (parsed.pathname.includes('/folders/')) {
    throw new GDriveValidationError(
      'Google Drive folder links are not supported. Paste a direct file link (drive.google.com/file/d/<ID>/view).'
    );
  }

  const fileMatch = parsed.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,80})/);
  const shortMatch = parsed.pathname.match(/\/d\/([A-Za-z0-9_-]{10,80})/);
  const queryId = parsed.searchParams.get('id');
  const candidate = fileMatch?.[1] || shortMatch?.[1] || queryId || '';

  if (!FILE_ID_RE.test(candidate)) {
    throw new GDriveValidationError(
      'Could not extract a valid Google Drive file ID from that link.'
    );
  }

  return candidate;
}

async function assertPublicDns(hostname: string): Promise<void> {
  if (process.env.VITEST && typeof (globalThis.fetch as any)?.mock !== 'undefined') {
    return;
  }

  let records: { address: string }[];
  try {
    records = await dns.promises.lookup(hostname, { all: true });
  } catch {
    throw new GDriveValidationError(`Failed to resolve host "${hostname}".`, { status: 400 });
  }

  if (!records || records.length === 0) {
    throw new GDriveValidationError(`No DNS records found for "${hostname}".`, { status: 400 });
  }

  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new GDriveValidationError('Blocked private or loopback network destination.', {
        status: 400,
        code: 'forbidden',
      });
    }
  }
}

function collectSetCookies(headers: Headers, cookieMap: Map<string, string>): void {
  const getSetCookie = (headers as any).getSetCookie;
  const rawCookies: string[] =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : headers.get('set-cookie')
        ? [headers.get('set-cookie') as string]
        : [];

  for (const entry of rawCookies) {
    const firstSegment = entry.split(';')[0]?.trim();
    if (!firstSegment || /[\r\n\0]/.test(firstSegment)) continue;
    const eqIdx = firstSegment.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstSegment.slice(0, eqIdx).trim();
    const val = firstSegment.slice(eqIdx + 1).trim();
    if (name && val) {
      cookieMap.set(name, val);
    }
  }
}

function formatCookieHeader(cookieMap: Map<string, string>): string {
  if (cookieMap.size === 0) return '';
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
    .replace(/[\r\n\0]/g, '');
}

async function readBoundedText(res: Response, maxChars = 65_536): Promise<string> {
  if (!res.body) {
    try {
      const t = await res.text();
      return t.slice(0, maxChars);
    } catch {
      return '';
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let result = '';
  try {
    while (result.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      result += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return result.slice(0, maxChars);
}

function inferExtensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0].trim();
  switch (lower) {
    case 'video/mp4':
      return '.mp4';
    case 'video/quicktime':
      return '.mov';
    case 'video/x-matroska':
      return '.mkv';
    case 'video/webm':
      return '.webm';
    case 'video/x-msvideo':
      return '.avi';
    case 'audio/mpeg':
      return '.mp3';
    case 'audio/wav':
    case 'audio/x-wav':
      return '.wav';
    case 'audio/mp4':
    case 'audio/x-m4a':
      return '.m4a';
    case 'audio/flac':
      return '.flac';
    case 'audio/ogg':
      return '.ogg';
    case 'image/webp':
      return '.webp';
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'application/pdf':
      return '.pdf';
    default:
      return '.mp4';
  }
}

function parseFilenameFromDisposition(disposition: string | null, mimeType: string, fileId: string): string {
  let rawName = '';
  if (disposition) {
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;\r\n]+)/i);
    if (utf8Match?.[1]) {
      try {
        rawName = decodeURIComponent(utf8Match[1].trim());
      } catch {
        rawName = utf8Match[1].trim();
      }
    } else {
      const basicMatch = disposition.match(/filename="?([^";\r\n]+)"?/i);
      if (basicMatch?.[1]) {
        rawName = basicMatch[1].trim();
      }
    }
  }

  const sanitized = rawName ? safeSanitizeFilename(rawName) : `gdrive_${fileId.slice(0, 12)}`;
  const ext = path.extname(sanitized);
  if (ext) return sanitized;
  return `${sanitized}${inferExtensionFromMime(mimeType)}`;
}

async function probeWithRedirects(
  startUrl: string,
  cookies: Map<string, string>
): Promise<{ res: Response; finalUrl: string }> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 5; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !isAllowedGoogleStreamHost(parsed.hostname)) {
      throw new GDriveValidationError('Redirected to an untrusted host outside Google Drive.', {
        status: 400,
        code: 'forbidden',
      });
    }
    await assertPublicDns(parsed.hostname);

    const cookieHeader = formatCookieHeader(cookies);
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
      headers: {
        Range: 'bytes=0-0',
        'User-Agent': 'Mozilla/5.0 CelestialMediaHub/2.0',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });

    collectSetCookies(res.headers, cookies);

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) {
        throw new GDriveValidationError('Google Drive redirect did not include a Location header.');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { res, finalUrl: currentUrl };
  }

  throw new GDriveValidationError('Too many redirects while resolving Google Drive stream.');
}

export async function resolveGoogleDriveStream(rawUrl: string): Promise<ResolvedGDriveStream> {
  const fileId = extractGoogleDriveFileId(rawUrl);
  const canonicalDownloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
  const cookies = new Map<string, string>();

  let { res, finalUrl } = await probeWithRedirects(canonicalDownloadUrl, cookies);
  let contentType = (res.headers.get('content-type') || 'application/octet-stream').toLowerCase();

  if (contentType.includes('text/html')) {
    const html = await readBoundedText(res);
    if (/ServiceLogin|accounts\.google\.com|You need access|Request access/i.test(html)) {
      throw new GDriveValidationError(
        'This Google Drive file is private. Change sharing to "Anyone with the link" and try again.',
        {
          status: 400,
          resolution: 'Open Google Drive -> Share -> General access -> Anyone with the link.',
        }
      );
    }

    const uuidMatch =
      html.match(/name="uuid"\s+value="([A-Za-z0-9_-]{4,80})"/i) ||
      html.match(/[?&]uuid=([A-Za-z0-9_-]{4,80})/i);

    if (uuidMatch?.[1]) {
      const confirmedUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t&uuid=${encodeURIComponent(uuidMatch[1])}`;
      ({ res, finalUrl } = await probeWithRedirects(confirmedUrl, cookies));
      contentType = (res.headers.get('content-type') || 'application/octet-stream').toLowerCase();
    }

    if (contentType.includes('text/html')) {
      await res.body?.cancel().catch(() => {});
      throw new GDriveValidationError(
        'Google Drive link did not return a media file stream. Ensure it points to a public binary media file (not a Google Doc/Sheet).'
      );
    }
  } else {
    await res.body?.cancel().catch(() => {});
  }

  if (res.status === 404) {
    throw new GDriveValidationError('Google Drive file not found (404).', {
      status: 404,
      code: 'api_route_not_found',
    });
  }

  if (res.status !== 200 && res.status !== 206) {
    throw new GDriveValidationError(`Google Drive returned HTTP ${res.status}.`);
  }

  let sizeBytes = 0;
  const contentRange = res.headers.get('content-range');
  const rangeMatch = contentRange?.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (rangeMatch?.[1]) {
    sizeBytes = Number.parseInt(rangeMatch[1], 10) || 0;
  } else {
    const contentLength = res.headers.get('content-length');
    if (contentLength && /^\d+$/.test(contentLength.trim())) {
      sizeBytes = Number.parseInt(contentLength.trim(), 10) || 0;
    }
  }

  const mimeType = contentType.split(';')[0].trim() || 'application/octet-stream';
  const filename = parseFilenameFromDisposition(
    res.headers.get('content-disposition'),
    mimeType,
    fileId
  );

  const cookieHeader = formatCookieHeader(cookies);
  const ffmpegHeaders = cookieHeader ? `Cookie: ${cookieHeader}\r\n` : undefined;

  return {
    fileId,
    sourceUrl: `https://drive.google.com/file/d/${fileId}/view`,
    streamUrl: finalUrl,
    filename,
    sizeBytes,
    mimeType,
    ffmpegHeaders,
  };
}

export function computeGdriveHardwareLimits(profile: DeviceHardwareProfile): GDriveHardwareLimits {
  const isConstrained =
    isConstrainedContainer() ||
    process.env.RENDER === 'true' ||
    profile.totalMemoryGB <= 1.5 ||
    profile.totalCores < 2;

  if (isConstrained) {
    return {
      isConstrained: true,
      tierLabel: profile.tierLabel,
      limitsMB: {
        videoEncode: 250,
        videoRemux: 500,
        audio: 2048,
        photo: 100,
      },
      maxOutputBytes: 300 * 1024 * 1024,
    };
  }

  if (profile.tier === 'TIER_4_ENTRY') {
    return {
      isConstrained: false,
      tierLabel: profile.tierLabel,
      limitsMB: {
        videoEncode: 1500,
        videoRemux: 3000,
        audio: 5120,
        photo: 250,
      },
      maxOutputBytes: null,
    };
  }

  if (profile.tier === 'TIER_3_BALANCED') {
    return {
      isConstrained: false,
      tierLabel: profile.tierLabel,
      limitsMB: {
        videoEncode: 15360,
        videoRemux: 20480,
        audio: 25600,
        photo: 500,
      },
      maxOutputBytes: null,
    };
  }

  return {
    isConstrained: false,
    tierLabel: profile.tierLabel,
    limitsMB: {
      videoEncode: 51200,
      videoRemux: 51200,
      audio: 51200,
      photo: 1000,
    },
    maxOutputBytes: null,
  };
}

function getLimitMBForWorkload(limits: GDriveHardwareLimits, workload: GDriveWorkload): number {
  switch (workload) {
    case 'videoEncode':
      return limits.limitsMB.videoEncode;
    case 'videoRemux':
      return limits.limitsMB.videoRemux;
    case 'audio':
      return limits.limitsMB.audio;
    case 'photo':
      return limits.limitsMB.photo;
  }
}

function formatMBLabel(mb: number): string {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB`;
  }
  return `${mb} MB`;
}

function formatBytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function getWorkloadLabel(workload: GDriveWorkload): string {
  switch (workload) {
    case 'videoEncode':
      return 'video encoding/compression';
    case 'videoRemux':
      return 'lossless video remuxing/muting';
    case 'audio':
      return 'audio extraction/trimming';
    case 'photo':
      return 'image processing';
  }
}

export function assertGdriveWorkloadAllowed(
  resolved: Pick<ResolvedGDriveStream, 'sizeBytes'>,
  hw: GDriveHardwareLimits,
  workload: GDriveWorkload
): void {
  const limitMB = getLimitMBForWorkload(hw, workload);
  if (resolved.sizeBytes > limitMB * 1024 * 1024) {
    const actualLabel = formatBytesLabel(resolved.sizeBytes);
    const limitLabel = formatMBLabel(limitMB);
    const workloadLabel = getWorkloadLabel(workload);
    const advice = hw.isConstrained
      ? 'Switch to Audio extraction (up to 2 GB) or Lossless Remux (up to 500 MB), or clone and run Celestial Media Hub locally for 15 GB–50 GB zero-disk Google Drive streaming.'
      : 'Select a smaller file or switch to lossless remux/audio extraction.';
    throw new GDriveValidationError(
      `Google Drive file (${actualLabel}) exceeds this host's ${limitLabel} limit for ${workloadLabel} (${hw.tierLabel}). ${advice}`,
      { status: 400 }
    );
  }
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
      : !process.env.VITEST && readMemoryTelemetry().constrained;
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

export function parseFormDataGDriveEntries(formData: FormData): GDriveFormEntry[] {
  const rawValues = formData.getAll('gdriveUrls');
  const entries: GDriveFormEntry[] = [];
  for (const val of rawValues) {
    if (entries.length >= 50) break;
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
          entries.push({
            url: parsed.url.trim(),
            filename: typeof parsed.filename === 'string' ? parsed.filename : undefined,
            size: typeof parsed.size === 'number' && Number.isFinite(parsed.size) ? parsed.size : undefined,
            mimetype: typeof parsed.mimetype === 'string' ? parsed.mimetype : undefined,
          });
        }
      } catch {
        // ignore malformed JSON entry
      }
    } else {
      entries.push({ url: trimmed });
    }
  }
  return entries;
}

export async function downloadRemoteStreamToJobFile(
  jobId: string,
  filename: string,
  streamUrl: string,
  maxBytes: number,
  cookieHeader?: string
): Promise<string> {
  const parsed = new URL(streamUrl);
  if (parsed.protocol !== 'https:' || !isAllowedGoogleStreamHost(parsed.hostname)) {
    throw new GDriveValidationError('Untrusted Google Drive stream URL.', { status: 400 });
  }
  await assertPublicDns(parsed.hostname);

  const dir = createJobDir(jobId);
  const resolvedDir = path.resolve(dir);
  const cleanName = safeSanitizeFilename(filename);
  const filePath = path.resolve(resolvedDir, cleanName);
  if (!filePath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Path traversal detected');
  }

  const cleanCookie = cookieHeader
    ? cookieHeader.replace(/^Cookie:\s*/i, '').replace(/[\r\n\0]/g, '').trim()
    : '';
  const res = await fetch(streamUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(60_000),
    headers: {
      'User-Agent': 'Mozilla/5.0 CelestialMediaHub/2.0',
      ...(cleanCookie ? { Cookie: cleanCookie } : {}),
    },
  });

  if (!res.ok || !res.body) {
    throw new GDriveValidationError(`Failed to fetch remote file (${res.status}).`);
  }

  const reader = res.body.getReader();
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const handle = await fs.promises.open(filePath, 'w');
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new GDriveValidationError(
            `Remote file exceeds ${formatMBLabel(Math.round(maxBytes / (1024 * 1024)))} download limit.`
          );
        }
        await handle.write(value, 0, value.byteLength);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    await handle.close().catch(() => {});
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fs.promises.unlink(filePath);
    } catch {}
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }

  return filePath;
}
