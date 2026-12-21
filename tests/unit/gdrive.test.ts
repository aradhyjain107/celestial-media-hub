import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import {
  extractGoogleDriveFileId,
  isPrivateIpAddress,
  isAllowedGoogleStreamHost,
  resolveGoogleDriveStream,
  computeGdriveHardwareLimits,
  assertGdriveWorkloadAllowed,
  GDriveValidationError,
} from '../../src/lib/media/gdrive';
import {
  createGDriveVirtualFile,
  isGDriveVirtualFile,
  appendFilesAndGDriveToFormData,
  checkClientGDriveLimits,
  type GDriveResolvedMeta,
} from '../../src/lib/utils/gdriveClient';
import { POST as resolvePOST } from '../../src/app/api/gdrive/resolve/route';
import { POST as compressPOST } from '../../src/app/api/compress/route';
import * as ffmpegExt from '../../src/lib/media/ffmpeg';
import * as tempExt from '../../src/lib/system/temp';
import * as profilerExt from '../../src/lib/system/serverHardwareProfiler';
import type { DeviceHardwareProfile } from '../../src/lib/system/serverHardwareProfiler';

vi.mock('../../src/lib/system/temp', () => ({
  writeInputFile: vi.fn().mockResolvedValue('/mock/gdrive/local.mp4'),
  cleanupJobDir: vi.fn(),
  createJobDir: vi.fn().mockReturnValue('/mock/gdrive'),
  sanitizeFilename: (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_'),
}));

vi.mock('../../src/lib/media/ffmpeg', () => ({
  executeFfmpeg: vi.fn(),
  probeMediaStreams: vi.fn().mockResolvedValue({ hasVideo: true, hasAudio: true, duration: 42 }),
  isEncoderAvailable: vi.fn().mockResolvedValue(false),
}));

const PRO_PROFILE: DeviceHardwareProfile = {
  cpuModel: 'Apple M2',
  totalCores: 8,
  totalMemoryBytes: 16 * 1024 * 1024 * 1024,
  totalMemoryGB: 16,
  freeMemoryGB: 12,
  architecture: 'arm64',
  platform: 'darwin',
  hardwareAccelerators: {
    videoToolbox: true,
    nvenc: false,
    vaapi: false,
    qsv: false,
  },
  tier: 'TIER_2_PRO',
  tierLabel: 'Pro Workstation',
  limits: {
    maxBatchFiles: {
      photo: 200,
      audio: 100,
      videoRemux: 50,
      videoEncode: 20,
    },
    maxFileSizeMB: 51200,
    maxParallelWorkers: {
      photo: 4,
      audio: 4,
      video: 2,
    },
    optimalFfmpegThreads: 4,
  },
};

const CONSTRAINED_PROFILE: DeviceHardwareProfile = {
  ...PRO_PROFILE,
  tier: 'TIER_4_ENTRY',
  tierLabel: 'Constrained Container',
  totalMemoryBytes: 512 * 1024 * 1024,
  totalMemoryGB: 0.5,
  freeMemoryGB: 0.3,
  totalCores: 1,
  hardwareAccelerators: {
    videoToolbox: false,
    nvenc: false,
    vaapi: false,
    qsv: false,
  },
};

describe('Google Drive Zero-Disk Streaming Suite', () => {
  const originalRender = process.env.RENDER;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.RENDER;
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'statSync').mockReturnValue({ size: 2048 } as any);
    vi.spyOn(fs, 'readdirSync').mockReturnValue(['compressed_raw_8gb_footage.mp4'] as any);
    vi.spyOn(profilerExt, 'isConstrainedContainer').mockReturnValue(false);
    vi.spyOn(profilerExt, 'getServerHardwareProfile').mockResolvedValue(PRO_PROFILE);
    vi.mocked(ffmpegExt.probeMediaStreams).mockResolvedValue({ hasVideo: true, hasAudio: true, duration: 42 });
    vi.mocked(ffmpegExt.isEncoderAvailable).mockResolvedValue(false);
  });

  afterEach(() => {
    if (originalRender === undefined) {
      delete process.env.RENDER;
    } else {
      process.env.RENDER = originalRender;
    }
    vi.unstubAllGlobals();
  });

  describe('1. URL Extraction & SSRF Protection', () => {
    test('extracts valid file IDs from supported Google Drive URL formats', () => {
      expect(extractGoogleDriveFileId('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view?usp=sharing')).toBe(
        '1AbCdEfGhIjKlMnOpQrStUvWx'
      );
      expect(extractGoogleDriveFileId('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUvWx')).toBe(
        '1AbCdEfGhIjKlMnOpQrStUvWx'
      );
      expect(extractGoogleDriveFileId('https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOpQrStUvWx&export=download')).toBe(
        '1AbCdEfGhIjKlMnOpQrStUvWx'
      );
    });

    test('rejects http, embedded credentials, folders, and spoofed/non-Google hosts', () => {
      expect(() => extractGoogleDriveFileId('http://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')).toThrow(
        GDriveValidationError
      );
      expect(() => extractGoogleDriveFileId('https://user:pass@drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')).toThrow(
        GDriveValidationError
      );
      expect(() => extractGoogleDriveFileId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWx')).toThrow(
        GDriveValidationError
      );
      expect(() => extractGoogleDriveFileId('https://evil.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')).toThrow(
        GDriveValidationError
      );
      expect(() => extractGoogleDriveFileId('https://drive.google.com.attacker.net/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')).toThrow(
        GDriveValidationError
      );
    });

    test('blocks private, loopback, link-local, CGNAT, and IPv6 internal addresses', () => {
      for (const ip of [
        '127.0.0.1',
        '10.0.0.1',
        '169.254.169.254',
        '192.168.1.1',
        '172.16.5.4',
        '100.64.0.1',
        '::1',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
      ]) {
        expect(isPrivateIpAddress(ip)).toBe(true);
      }
      expect(isPrivateIpAddress('142.250.190.46')).toBe(false);
    });

    test('allows only trusted Google Drive stream hosts', () => {
      expect(isAllowedGoogleStreamHost('drive.google.com')).toBe(true);
      expect(isAllowedGoogleStreamHost('drive.usercontent.google.com')).toBe(true);
      expect(isAllowedGoogleStreamHost('doc-0c-4g-docs.googleusercontent.com')).toBe(true);
      expect(isAllowedGoogleStreamHost('attacker.example.com')).toBe(false);
      expect(isAllowedGoogleStreamHost('googleusercontent.com.evil.net')).toBe(false);
    });
  });

  describe('2. Stream Resolution (resolveGoogleDriveStream)', () => {
    test('resolves direct 206 Partial Content response with 8 GB size and filename', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([0]), {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': 'bytes 0-0/8589934592',
            'content-disposition': 'attachment; filename="raw_8gb_footage.mp4"',
          },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      const resolved = await resolveGoogleDriveStream('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view');
      expect(resolved.fileId).toBe('1AbCdEfGhIjKlMnOpQrStUvWx');
      expect(resolved.filename).toBe('raw_8gb_footage.mp4');
      expect(resolved.sizeBytes).toBe(8589934592);
      expect(resolved.mimeType).toBe('video/mp4');
      expect(resolved.streamUrl).toContain('drive.usercontent.google.com');
    });

    test('bypasses large-file virus-scan HTML interstitial using uuid and forwards cookies', async () => {
      const htmlInterstitial = '<form><input type="hidden" name="uuid" value="virus-bypass-uuid-99"></form>';
      const firstHeaders = new Headers({
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'NID=abc123; Path=/; HttpOnly',
      });
      const secondHeaders = new Headers({
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-0/8589934592',
        'content-disposition': 'attachment; filename="large_movie.mp4"',
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(htmlInterstitial, { status: 200, headers: firstHeaders }))
        .mockResolvedValueOnce(new Response(new Uint8Array([0]), { status: 206, headers: secondHeaders }));
      vi.stubGlobal('fetch', fetchMock);

      const resolved = await resolveGoogleDriveStream('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toContain('uuid=virus-bypass-uuid-99');
      expect(resolved.filename).toBe('large_movie.mp4');
      expect(resolved.sizeBytes).toBe(8589934592);
      expect(resolved.ffmpegHeaders).toBe('Cookie: NID=abc123\r\n');
    });

    test('rejects private Google Drive files requiring access', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response('<html><body>You need access - accounts.google.com/ServiceLogin</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        resolveGoogleDriveStream('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')
      ).rejects.toThrow(/Anyone with the link/i);
    });

    test('blocks malicious redirect outside trusted Google hosts (SSRF)', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example.com/file.mp4' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        resolveGoogleDriveStream('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view')
      ).rejects.toMatchObject({ code: 'forbidden' });
    });
  });

  describe('3. Hardware-Calibrated Tier Limits', () => {
    test('enforces strict limits on constrained 512 MB Docker container', () => {
      const hw = computeGdriveHardwareLimits(CONSTRAINED_PROFILE);
      expect(hw.isConstrained).toBe(true);
      expect(hw.limitsMB).toEqual({
        videoEncode: 250,
        videoRemux: 500,
        audio: 2048,
        photo: 100,
      });
      expect(hw.maxOutputBytes).toBe(300 * 1024 * 1024);

      expect(() =>
        assertGdriveWorkloadAllowed({ sizeBytes: 8 * 1024 * 1024 * 1024 }, hw, 'videoEncode')
      ).toThrow(GDriveValidationError);
      expect(() =>
        assertGdriveWorkloadAllowed({ sizeBytes: 1.5 * 1024 * 1024 * 1024 }, hw, 'audio')
      ).not.toThrow();
      expect(() =>
        assertGdriveWorkloadAllowed({ sizeBytes: 400 * 1024 * 1024 }, hw, 'videoRemux')
      ).not.toThrow();
    });

    test('unlocks 50 GB zero-disk limits on local TIER_2_PRO workstation', () => {
      const hw = computeGdriveHardwareLimits(PRO_PROFILE);
      expect(hw.isConstrained).toBe(false);
      expect(hw.limitsMB.videoEncode).toBe(51200);
      expect(hw.maxOutputBytes).toBeNull();

      expect(() =>
        assertGdriveWorkloadAllowed({ sizeBytes: 8 * 1024 * 1024 * 1024 }, hw, 'videoEncode')
      ).not.toThrow();
    });
  });

  describe('4. Client Virtual File & FormData Helpers', () => {
    const sampleMeta: GDriveResolvedMeta = {
      fileId: '1AbCdEfGhIjKlMnOpQrStUvWx',
      filename: 'raw_8gb_footage.mp4',
      sizeBytes: 8589934592,
      mimeType: 'video/mp4',
      sourceUrl: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view',
      duration: 120,
      hasVideo: true,
      hasAudio: true,
      isConstrainedContainer: true,
      tierLabel: 'Constrained Container',
      limitsMB: { videoEncode: 250, videoRemux: 500, audio: 2048, photo: 100 },
    };

    test('creates zero-byte virtual file preserving reported size and separates FormData fields', () => {
      const vFile = createGDriveVirtualFile(sampleMeta);
      expect(isGDriveVirtualFile(vFile)).toBe(true);
      expect(vFile.size).toBe(8589934592);
      expect(vFile.name).toBe('raw_8gb_footage.mp4');

      const localFile = new File(['abc'], 'local.mp4', { type: 'video/mp4' });
      const fd = new FormData();
      appendFilesAndGDriveToFormData(fd, [localFile, vFile]);

      expect(fd.getAll('files')).toHaveLength(1);
      expect(fd.getAll('gdriveUrls')).toHaveLength(1);
      expect(JSON.parse(fd.getAll('gdriveUrls')[0] as string)).toEqual({
        url: sampleMeta.sourceUrl,
        filename: sampleMeta.filename,
        size: sampleMeta.sizeBytes,
        mimetype: sampleMeta.mimeType,
      });
    });

    test('checkClientGDriveLimits rejects oversized workloads and accepts valid ones', () => {
      const vFile = createGDriveVirtualFile(sampleMeta);
      expect(checkClientGDriveLimits([vFile], 'videoEncode')).toMatch(/exceeds this host's 250 MB limit/i);

      const smallMeta: GDriveResolvedMeta = {
        ...sampleMeta,
        sizeBytes: 100 * 1024 * 1024,
      };
      expect(checkClientGDriveLimits([createGDriveVirtualFile(smallMeta)], 'videoEncode')).toBeNull();
    });
  });

  describe('5. API Route Integration', () => {
    test('POST /api/gdrive/resolve returns 401 problem+json when unauthenticated', async () => {
      const req = new NextRequest('http://localhost/api/gdrive/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view' }),
      });

      const res = await resolvePOST(req);
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('application/problem+json');
    });

    test('POST /api/gdrive/resolve returns 200 metadata and limitsMB when authenticated', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(new Uint8Array([0]), {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-range': 'bytes 0-0/8589934592',
              'content-disposition': 'attachment; filename="raw_8gb_footage.mp4"',
            },
          })
        )
      );

      const req = new NextRequest('http://localhost/api/gdrive/resolve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer user_test',
        },
        body: JSON.stringify({ url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view' }),
      });

      const res = await resolvePOST(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.fileId).toBe('1AbCdEfGhIjKlMnOpQrStUvWx');
      expect(body.sizeBytes).toBe(8589934592);
      expect(body.limitsMB.videoEncode).toBe(51200);
    });

    test('POST /api/gdrive/resolve returns 400 problem+json on private file', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response('<html>ServiceLogin</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
        )
      );

      const req = new NextRequest('http://localhost/api/gdrive/resolve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer user_test',
        },
        body: JSON.stringify({ url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view' }),
      });

      const res = await resolvePOST(req);
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toContain('application/problem+json');
    });

    test('POST /api/compress streams gdriveUrls directly into FFmpeg without calling writeInputFile', async () => {
      const expectedStreamUrl =
        'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOpQrStUvWx&export=download&confirm=t';
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(new Uint8Array([0]), {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-range': 'bytes 0-0/8589934592',
              'content-disposition': 'attachment; filename="raw_8gb_footage.mp4"',
            },
          })
        )
      );

      vi.mocked(ffmpegExt.executeFfmpeg).mockReturnValue(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"progress":100}\n\n'));
            controller.enqueue(new TextEncoder().encode('data: {"status":"done"}\n\n'));
            controller.close();
          },
        })
      );

      const formData = new FormData();
      formData.append('videoCodec', 'hevc');
      formData.append('videoCrf', '28');
      formData.append('resolution', 'original');
      formData.append('audioBitrate', '128k');
      formData.append('audioFormat', 'mp3');
      formData.append('imageQuality', '80');
      formData.append('imageFormat', 'webp');
      formData.append('maxDimension', 'original');
      formData.append('hardwareAccel', 'false');
      formData.append(
        'gdriveUrls',
        JSON.stringify({
          url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view',
          filename: 'raw_8gb_footage.mp4',
          size: 8589934592,
          mimetype: 'video/mp4',
        })
      );

      const req = {
        formData: async () => formData,
        headers: new Headers({ authorization: 'Bearer user_test' }),
      } as any as NextRequest;

      const res = await compressPOST(req);
      expect(res.status).toBe(200);

      const reader = res.body!.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }

      expect(tempExt.writeInputFile).not.toHaveBeenCalled();
      expect(ffmpegExt.executeFfmpeg).toHaveBeenCalledTimes(1);
      const [inputArg, ffmpegArgs] = vi.mocked(ffmpegExt.executeFfmpeg).mock.calls[0];
      expect(inputArg).toBe(expectedStreamUrl);
      expect(ffmpegArgs.slice(0, 8)).toEqual([
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '5',
        '-i',
        expectedStreamUrl,
      ]);
    });
  });
});
