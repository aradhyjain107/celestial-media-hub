import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import type { ProblemCode } from '../agent/problemDetails';
import type { AuthSession } from '../security/auth';
import { verifyJobOwnership } from '../security/auth';
import { env } from '../system/env';
import { getServerHardwareProfile } from '../system/serverHardwareProfiler';
import { createJobDir, sanitizeFilename, sanitizeJobId } from '../system/temp';
import { readMemoryTelemetry } from '../system/workloadGovernor';
import {
  assertGdriveWorkloadAllowed,
  computeGdriveHardwareLimits,
  downloadRemoteStreamToJobFile,
  isPrivateIpAddress,
  resolveGoogleDriveStream,
  type GDriveWorkload,
} from './gdrive';

export interface AgentMediaInput {
  inputMediaId?: string;
  sourceJobId?: string;
  sourceFile?: string;
  sourceUrl?: string;
}

export interface ResolvedAgentInput {
  localPath?: string;
  streamUrl?: string;
  remoteHeaders?: string;
  filename: string;
  sizeBytes: number;
  isRemote: boolean;
}

export class AgentInputError extends Error {
  status: number;
  code: ProblemCode;
  resolution: string;

  constructor(
    message: string,
    status: number = 400,
    code: ProblemCode = 'invalid_parameter',
    resolution: string = 'Verify the media ID, source job ownership, or public HTTPS URL and retry.'
  ) {
    super(message);
    this.name = 'AgentInputError';
    this.status = status;
    this.code = code;
    this.resolution = resolution;
  }
}

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.localhost')) {
    return true;
  }
  if (isPrivateIpAddress(lower)) return true;
  // Bracketed IPv6 literal
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return isPrivateIpAddress(lower.slice(1, -1));
  }
  return false;
}

async function assertPublicDnsForHost(hostname: string): Promise<void> {
  const cleanHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isBlockedHostname(cleanHost)) {
    throw new AgentInputError(
      'Blocked private, loopback, or internal network destination.',
      400,
      'forbidden',
      'Provide a publicly reachable HTTPS media URL or upload your file via celestial_upload_media / POST /api/v1/media/upload.'
    );
  }

  // Skip DNS lookup only when global fetch is mocked in Vitest unit tests
  if (process.env.VITEST && typeof (globalThis.fetch as unknown as { mock?: unknown })?.mock !== 'undefined') {
    return;
  }

  let records: { address: string }[];
  try {
    records = await dns.promises.lookup(cleanHost, { all: true });
  } catch {
    throw new AgentInputError(`Failed to resolve host "${cleanHost}".`, 400, 'invalid_parameter');
  }

  if (!records || records.length === 0) {
    throw new AgentInputError(`No DNS records found for "${cleanHost}".`, 400, 'invalid_parameter');
  }

  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new AgentInputError(
        'Blocked private or loopback network destination.',
        400,
        'forbidden',
        'Use a publicly accessible HTTPS URL pointing outside private/RFC1918/loopback ranges.'
      );
    }
  }
}

function validateRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AgentInputError('Invalid sourceUrl format.', 400, 'invalid_parameter');
  }

  if (parsed.protocol !== 'https:') {
    throw new AgentInputError(
      'Only https:// source URLs are permitted.',
      400,
      'forbidden',
      'Provide an HTTPS URL or upload your local file via celestial_upload_media.'
    );
  }
  if (parsed.username || parsed.password) {
    throw new AgentInputError('Embedded URL credentials are not permitted.', 400, 'forbidden');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new AgentInputError(
      'Only default HTTPS port 443 is permitted for remote media fetches.',
      400,
      'forbidden'
    );
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new AgentInputError(
      'Blocked private, loopback, or internal network destination.',
      400,
      'forbidden'
    );
  }

  return parsed;
}

function inferExtFromContentType(contentType: string): string {
  const lower = contentType.toLowerCase().split(';')[0].trim();
  switch (lower) {
    case 'video/mp4': return '.mp4';
    case 'video/quicktime': return '.mov';
    case 'video/x-matroska': return '.mkv';
    case 'video/webm': return '.webm';
    case 'video/x-msvideo': return '.avi';
    case 'audio/mpeg': return '.mp3';
    case 'audio/wav':
    case 'audio/x-wav': return '.wav';
    case 'audio/mp4':
    case 'audio/x-m4a': return '.m4a';
    case 'audio/flac': return '.flac';
    case 'audio/ogg': return '.ogg';
    case 'audio/aac': return '.aac';
    case 'audio/opus': return '.opus';
    case 'image/webp': return '.webp';
    case 'image/jpeg': return '.jpg';
    case 'image/png': return '.png';
    case 'image/gif': return '.gif';
    case 'image/avif': return '.avif';
    case 'application/pdf': return '.pdf';
    default: return '.mp4';
  }
}

function buildUniqueDestPath(targetDir: string, rawFilename: string): { fullPath: string; filename: string } {
  const safeBase = sanitizeFilename(rawFilename || 'media.mp4');
  const parsed = path.parse(safeBase);
  let candidate = safeBase;
  let counter = 1;
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  while (fs.existsSync(path.join(targetDir, candidate))) {
    candidate = `${parsed.name}_${counter}${parsed.ext}`;
    counter += 1;
  }
  const fullPath = path.resolve(targetDir, candidate);
  if (!fullPath.startsWith(path.resolve(targetDir) + path.sep)) {
    throw new AgentInputError('Path traversal detected.', 400, 'invalid_parameter');
  }
  return { fullPath, filename: candidate };
}

function isIgnoredIntermediateFile(name: string): boolean {
  return name.endsWith('.part') || name.endsWith('.ytdl') || name.endsWith('.tmp') || name === 'concat.txt';
}

function pickPrimaryFileInDir(dirPath: string): string | null {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(dirPath)) return null;
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && !isIgnoredIntermediateFile(entry.name))
    .map((entry) => entry.name);

  if (files.length === 0) return null;
  if (files.length === 1) return files[0];

  const nonZip = files.filter((f) => !f.toLowerCase().endsWith('.zip'));
  const pool = nonZip.length > 0 ? nonZip : files;
  pool.sort((a, b) => {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const sa = fs.statSync(path.join(dirPath, a));
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const sb = fs.statSync(path.join(dirPath, b));
      return sb.mtimeMs - sa.mtimeMs;
    } catch {
      return 0;
    }
  });
  return pool[0];
}

async function fetchDirectHttpsToJobFile(
  rawUrl: string,
  targetJobId: string,
  preferredFilename?: string
): Promise<ResolvedAgentInput> {
  const telemetry = readMemoryTelemetry();
  const maxBytes = telemetry.constrained ? 150 * 1024 * 1024 : 1024 * 1024 * 1024;
  const maxRedirects = 3;

  let currentUrl = rawUrl.trim();
  let finalRes: Response | null = null;
  let finalUrlObj: URL | null = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = validateRemoteUrl(currentUrl);
    await assertPublicDnsForHost(parsed.hostname);

    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'User-Agent': 'CelestialMediaHub/2.0',
      },
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      if (hop === maxRedirects) {
        throw new AgentInputError('Too many redirects while fetching sourceUrl.', 400, 'invalid_parameter');
      }
      const location = res.headers.get('location');
      if (!location) {
        throw new AgentInputError('Redirect response missing Location header.', 400, 'invalid_parameter');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new AgentInputError(
        `Failed to fetch remote media (HTTP ${res.status}).`,
        400,
        'invalid_parameter',
        'Verify the HTTPS URL is publicly accessible without authentication.'
      );
    }

    finalRes = res;
    finalUrlObj = parsed;
    break;
  }

  if (!finalRes || !finalUrlObj) {
    throw new AgentInputError('Unable to fetch remote media URL.', 400, 'invalid_parameter');
  }

  const contentType = (finalRes.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    await finalRes.body?.cancel().catch(() => {});
    throw new AgentInputError(
      'Remote URL returned an HTML page instead of a media file.',
      400,
      'invalid_parameter',
      'Pass a direct media file HTTPS URL, a Google Drive share link, or use celestial_download_social_media for YouTube/Instagram URLs.'
    );
  }

  const rawLen = finalRes.headers.get('content-length');
  if (rawLen) {
    const cl = Number.parseInt(rawLen, 10);
    if (Number.isFinite(cl) && cl > maxBytes) {
      await finalRes.body?.cancel().catch(() => {});
      throw new AgentInputError(
        `Remote media (${Math.round(cl / (1024 * 1024))} MB) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
        413,
        'invalid_parameter',
        'Use a smaller file or run Celestial Media Hub locally for larger assets.'
      );
    }
  }

  let guessedName = preferredFilename || '';
  if (!guessedName) {
    const disposition = finalRes.headers.get('content-disposition');
    if (disposition) {
      const utf8Match = disposition.match(/filename\*=UTF-8''([^;\r\n]+)/i);
      const basicMatch = disposition.match(/filename="?([^";\r\n]+)"?/i);
      if (utf8Match?.[1]) {
        try {
          guessedName = decodeURIComponent(utf8Match[1].trim());
        } catch {
          guessedName = utf8Match[1].trim();
        }
      } else if (basicMatch?.[1]) {
        guessedName = basicMatch[1].trim();
      }
    }
  }
  if (!guessedName) {
    const urlBase = path.basename(finalUrlObj.pathname || '');
    guessedName = urlBase || `remote_${Date.now()}`;
  }
  const safeBase = sanitizeFilename(guessedName);
  const finalName = path.extname(safeBase) ? safeBase : `${safeBase}${inferExtFromContentType(contentType)}`;

  const targetDir = createJobDir(targetJobId);
  const { fullPath, filename } = buildUniqueDestPath(targetDir, finalName);

  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const handle = await fs.promises.open(fullPath, 'w');
  let totalBytes = 0;
  try {
    if (finalRes.body) {
      const reader = finalRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            throw new AgentInputError(
              `Remote media exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB limit during download.`,
              413,
              'invalid_parameter'
            );
          }
          await handle.write(value, 0, value.byteLength);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } else {
      const ab = await finalRes.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new AgentInputError(
          `Remote media exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
          413,
          'invalid_parameter'
        );
      }
      totalBytes = ab.byteLength;
      await handle.write(new Uint8Array(ab), 0, ab.byteLength);
    }
  } catch (err) {
    await handle.close().catch(() => {});
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await fs.promises.unlink(fullPath).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }

  if (totalBytes === 0) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await fs.promises.unlink(fullPath).catch(() => {});
    throw new AgentInputError('Remote URL returned an empty file.', 400, 'invalid_parameter');
  }

  return {
    localPath: fullPath,
    filename,
    sizeBytes: totalBytes,
    isRemote: false,
  };
}

export async function resolveAgentMediaInput(
  input: AgentMediaInput,
  targetJobId: string,
  session: AuthSession,
  opts?: { downloadRemoteToDisk?: boolean; workload?: GDriveWorkload }
): Promise<ResolvedAgentInput> {
  const refId = input.inputMediaId?.trim() || input.sourceJobId?.trim();

  if (refId) {
    if (!verifyJobOwnership(refId, session)) {
      throw new AgentInputError(
        'Forbidden: you do not have permission to access this media resource.',
        403,
        'forbidden',
        'Use a mediaId or jobId created by your own session/JWT token.'
      );
    }

    const baseDir = path.resolve(env.TEMP_DIR);
    let cleanRefId: string;
    try {
      cleanRefId = sanitizeJobId(refId);
    } catch {
      throw new AgentInputError('Invalid mediaId or sourceJobId.', 400, 'invalid_parameter');
    }

    const sourceDir = path.resolve(baseDir, cleanRefId);
    if (!sourceDir.startsWith(baseDir + path.sep)) {
      throw new AgentInputError('Invalid mediaId or sourceJobId path.', 400, 'invalid_parameter');
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(sourceDir)) {
      throw new AgentInputError(
        `Media resource "${cleanRefId}" was not found or has expired.`,
        404,
        'tool_not_found',
        'Re-upload the file via celestial_upload_media or POST /api/v1/media/upload.'
      );
    }

    const requestedFile = input.sourceFile?.trim();
    const chosenName = requestedFile ? sanitizeFilename(requestedFile) : pickPrimaryFileInDir(sourceDir);
    if (!chosenName) {
      throw new AgentInputError(
        `No media file found inside resource "${cleanRefId}".`,
        404,
        'tool_not_found'
      );
    }

    const srcPath = path.resolve(sourceDir, chosenName);
    if (!srcPath.startsWith(sourceDir + path.sep)) {
      throw new AgentInputError('Invalid sourceFile path.', 400, 'invalid_parameter');
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(srcPath)) {
      throw new AgentInputError(
        `File "${chosenName}" not found in resource "${cleanRefId}".`,
        404,
        'tool_not_found'
      );
    }

    const targetDir = createJobDir(targetJobId);
    const { fullPath, filename } = buildUniqueDestPath(targetDir, chosenName);
    // Copy into targetJobId so upstream staged/chained artifacts stay safe until their own TTL expires
    fs.copyFileSync(srcPath, fullPath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const st = fs.statSync(fullPath);

    return {
      localPath: fullPath,
      filename,
      sizeBytes: st.size,
      isRemote: false,
    };
  }

  if (input.sourceUrl?.trim()) {
    const rawUrl = input.sourceUrl.trim();
    const parsed = validateRemoteUrl(rawUrl);
    const host = parsed.hostname.toLowerCase();

    if (host === 'drive.google.com' || host === 'drive.usercontent.google.com') {
      const resolved = await resolveGoogleDriveStream(rawUrl);
      const profile = await getServerHardwareProfile();
      const hw = computeGdriveHardwareLimits(profile);
      assertGdriveWorkloadAllowed(resolved, hw, opts?.workload ?? 'videoEncode');

      if (opts?.downloadRemoteToDisk) {
        const localPath = await downloadRemoteStreamToJobFile(
          targetJobId,
          resolved.filename,
          resolved.streamUrl,
          hw.maxOutputBytes ?? 150 * 1024 * 1024,
          resolved.ffmpegHeaders
        );
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const st = fs.statSync(localPath);
        return {
          localPath,
          filename: path.basename(localPath),
          sizeBytes: st.size,
          isRemote: false,
        };
      }

      return {
        streamUrl: resolved.streamUrl,
        remoteHeaders: resolved.ffmpegHeaders,
        filename: resolved.filename,
        sizeBytes: resolved.sizeBytes,
        isRemote: true,
      };
    }

    return await fetchDirectHttpsToJobFile(rawUrl, targetJobId, input.sourceFile);
  }

  throw new AgentInputError(
    'Provide one of inputMediaId, sourceJobId, or sourceUrl.',
    400,
    'invalid_parameter',
    'Upload a file with celestial_upload_media (or POST /api/v1/media/upload) or pass a public HTTPS/Google Drive URL.'
  );
}
