import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import cp from 'node:child_process';
import { NextRequest } from 'next/server';
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import {
  readMemoryTelemetry,
  assertRequestSizeAllowed,
  assertCloudMediaCapability,
  acquireWorkloadSlot,
  WorkloadLimitError,
} from '../../src/lib/system/workloadGovernor';
import { parseDownloadPercent, executeYtdlp } from '../../src/lib/media/ytdlp';
import { buildHardwareQualityArgs } from '../../src/lib/media/ffmpeg';
import { buildSoftwareVideoCompressArgs } from '../../src/lib/media/videoCompressArgs';
import { createZipArchive, crc32 } from '../../src/lib/utils/archive';
import { GET as downloadGET } from '../../src/app/api/download/route';
import { registerJobOwner, unregisterJobOwner } from '../../src/lib/security/auth';
import { createJobDir, cleanupJobDir } from '../../src/lib/system/temp';
import { appendAuthToken } from '../../src/lib/security/clientAuth';

describe('System Overhaul Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).__FORCE_WORKLOAD_GOVERNOR_IN_TEST;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    delete (globalThis as any).__FORCE_WORKLOAD_GOVERNOR_IN_TEST;
  });

  describe('1. Workload Governor & Cloud Memory Limits', () => {
    test('readMemoryTelemetry detects constrained mode when RENDER=true', () => {
      vi.stubEnv('RENDER', 'true');
      const tel = readMemoryTelemetry();
      expect(tel.constrained).toBe(true);
      expect(tel.rssMB).toBeGreaterThan(0);
      expect(tel.limitMB).toBeGreaterThan(0);
    });

    test('assertRequestSizeAllowed rejects >150 MB uploads on constrained cloud with 413', () => {
      vi.stubEnv('RENDER', 'true');
      const bigReq = new Request('http://localhost/api/compress', {
        method: 'POST',
        headers: { 'content-length': String(180 * 1024 * 1024) },
      });
      expect(() => assertRequestSizeAllowed(bigReq, 150)).toThrow(WorkloadLimitError);
      try {
        assertRequestSizeAllowed(bigReq, 150);
      } catch (err) {
        expect((err as WorkloadLimitError).status).toBe(413);
        expect((err as WorkloadLimitError).safeCode).toBe('WORKLOAD_EXCEEDS_CLOUD_LIMIT');
      }

      const okReq = new Request('http://localhost/api/compress', {
        method: 'POST',
        headers: { 'content-length': String(40 * 1024 * 1024) },
      });
      expect(() => assertRequestSizeAllowed(okReq, 150)).not.toThrow();
    });

    test('assertCloudMediaCapability blocks 4-hour 1080p, livestreams, and >25 Spotify tracks on cloud', () => {
      vi.stubEnv('RENDER', 'true');

      expect(() =>
        assertCloudMediaCapability({
          kind: 'youtube',
          durationSec: 4 * 3600,
          format: 'mp4',
          quality: '1080p',
          forceCheck: true,
        })
      ).toThrow(WorkloadLimitError);

      expect(() =>
        assertCloudMediaCapability({
          kind: 'youtube',
          isLive: true,
          forceCheck: true,
        })
      ).toThrow(/live streams/i);

      expect(() =>
        assertCloudMediaCapability({
          kind: 'spotify',
          batchCount: 40,
          forceCheck: true,
        })
      ).toThrow(/25 tracks/i);
    });

    test('assertCloudMediaCapability allows long-form videos locally when unconstrained', () => {
      vi.stubEnv('RENDER', 'false');
      vi.spyOn(os, 'platform').mockReturnValue('darwin');
      vi.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 * 1024 * 1024);
      expect(() =>
        assertCloudMediaCapability({
          kind: 'youtube',
          durationSec: 4 * 3600,
          format: 'mp4',
          quality: '1080p',
          forceCheck: true,
        })
      ).not.toThrow();
    });

    test('acquireWorkloadSlot enforces abortable queuing', async () => {
      (globalThis as any).__FORCE_WORKLOAD_GOVERNOR_IN_TEST = true;
      vi.stubEnv('RENDER', 'true');
      const release1 = await acquireWorkloadSlot();

      const ac = new AbortController();
      const pending = acquireWorkloadSlot(ac.signal, 5000);
      ac.abort();
      await expect(pending).rejects.toThrow(/aborted/i);

      release1();
    });
  });

  describe('2. yt-dlp Long-Form & Safe Parser', () => {
    test('parseDownloadPercent parses valid percentages linearly and rejects invalid lines', () => {
      expect(parseDownloadPercent('[download]  42.5% of 100.00MiB at 5.2MiB/s')).toBe(42.5);
      expect(parseDownloadPercent('[download] 100% of 10MiB')).toBe(100);
      expect(parseDownloadPercent('[download]   0.0% of 1GiB')).toBe(0);
      expect(parseDownloadPercent('[Merger] Merging formats into "out.mp4"')).toBeNull();
      expect(parseDownloadPercent('[download] ' + '1'.repeat(5000))).toBeNull();
    });

    test('executeYtdlp injects --trim-filenames, audio-only -f selector, --http-chunk-size 10M, --match-filter, and emits postprocess stage', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readdirSync').mockReturnValue([] as any);

      let capturedArgs: string[] = [];
      vi.spyOn(cp, 'spawn').mockImplementation((_cmd, args) => {
        capturedArgs = [...(args as string[])];
        const proc = new EventEmitter() as any;
        proc.stdin = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = vi.fn();
        queueMicrotask(() => {
          proc.stdout.emit('data', '[download]  50.0% of 10MiB\n');
          proc.stdout.emit('data', '[ExtractAudio] Destination: track.m4a\n');
          proc.emit('close', 0);
          proc.emit('exit', 0);
        });
        return proc;
      });

      const stream = executeYtdlp('/tmp/yt-long', 'https://www.youtube.com/watch?v=abc123', [
        '-x',
        '--audio-format',
        'm4a',
      ]);
      const reader = stream.getReader();
      let out = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }

      expect(capturedArgs).toContain('--trim-filenames');
      expect(capturedArgs).toContain('160');
      expect(capturedArgs).toContain('-f');
      expect(capturedArgs).toContain('bestaudio[ext=m4a]/bestaudio/best');
      expect(capturedArgs).toContain('--http-chunk-size');
      expect(capturedArgs).toContain('10M');
      expect(out).toContain('"stage":"postprocess"');

      // Also verify ytsearch gets --match-filter
      vi.spyOn(cp, 'spawn').mockImplementation((_cmd, args) => {
        capturedArgs = [...(args as string[])];
        const proc = new EventEmitter() as any;
        proc.stdin = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = vi.fn();
        queueMicrotask(() => {
          proc.emit('close', 0);
          proc.emit('exit', 0);
        });
        return proc;
      });
      const s2 = executeYtdlp('/tmp/yt-search', 'ytsearch1:Rick Astley', ['-x', '--audio-format', 'mp3']);
      const r2 = s2.getReader();
      while (!(await r2.read()).done) {}
      expect(capturedArgs).toContain('bestaudio/best');
      expect(capturedArgs).toContain('--match-filter');
      expect(capturedArgs).toContain('duration < 1200 & !is_live');
    });
  });

  describe('3. Cross-OS GPU Flags & Low-Memory Software Args', () => {
    test('buildHardwareQualityArgs maps CRF accurately for VideoToolbox, NVENC, AMF, QSV, VAAPI, and MF', () => {
      expect(buildHardwareQualityArgs('hevc_videotoolbox', 28)).toEqual(['-c:v', 'hevc_videotoolbox', '-q:v', '50']);
      expect(buildHardwareQualityArgs('h264_nvenc', 24)).toEqual(['-c:v', 'h264_nvenc', '-cq:v', '24']);
      expect(buildHardwareQualityArgs('h264_amf', 26)).toEqual(['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', '26', '-qp_p', '26']);
      expect(buildHardwareQualityArgs('hevc_qsv', 25)).toEqual(['-c:v', 'hevc_qsv', '-global_quality', '25']);
      expect(buildHardwareQualityArgs('h264_vaapi', 23)).toEqual(['-vaapi_device', '/dev/dri/renderD128', '-c:v', 'h264_vaapi', '-qp', '23']);
      expect(buildHardwareQualityArgs('h264_mf', 20)).toEqual(['-c:v', 'h264_mf', '-quality', '92']);
    });

    test('buildSoftwareVideoCompressArgs bounds RAM for constrained containers', async () => {
      const args = await buildSoftwareVideoCompressArgs({
        videoCodec: 'hevc',
        videoCrf: 28,
        videoPreset: 'medium',
        constrained: true,
        hasEncoder: async () => false,
      });
      expect(args).toContain('-threads');
      expect(args).toContain('1');
      expect(args).toContain('libx265');
      expect(args).toContain('superfast');
      expect(args).toContain('pools=1:frame-threads=1:wpp=0:rc-lookahead=2:bframes=0:ref=1:no-sao=1:ctu=16:max-merge=1:merange=16');
    });
  });

  describe('4. Streaming Pure-Node ZIP Fallback', () => {
    test('createZipArchive writes valid PKZIP structure with matching CRC32 when zip CLI is unavailable', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'celestial-zip-stream-'));
      try {
        const content = Buffer.from('hello streaming zip archive payload');
        fs.writeFileSync(path.join(tmpDir, 'clip.mp4'), content);

        const origExecFileSync = cp.execFileSync;
        vi.spyOn(cp, 'execFileSync').mockImplementation((cmd: any, ...rest: any[]) => {
          if (cmd === 'zip') {
            const err: NodeJS.ErrnoException = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
          }
          return (origExecFileSync as any)(cmd, ...rest);
        });

        createZipArchive(tmpDir, ['clip.mp4'], 'output.zip');
        const zipPath = path.join(tmpDir, 'output.zip');
        expect(fs.existsSync(zipPath)).toBe(true);
        const zipBuf = fs.readFileSync(zipPath);
        // PKZIP local file header signature
        expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);
        // CRC32 stored at offset 14 matches file payload CRC32
        expect(zipBuf.readUInt32LE(14)).toBe(crc32(content));
        // EOCD signature present near end
        expect(zipBuf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('5. /api/download keep=1 Retention & HTTP Range Support', () => {
    test('appendAuthToken adds keep=1 to /api/download URLs', () => {
      const href = appendAuthToken('/api/download?jobId=abc&file=out.mp4', 'tok123');
      expect(href).toContain('token=tok123');
      expect(href).toContain('keep=1');
    });

    test('GET /api/download?keep=1 retains files across multiple downloads and supports Range 206', async () => {
      const jobId = `keep-range-${Date.now()}`;
      const dir = createJobDir(jobId);
      const filePath = path.join(dir, 'sample.bin');
      fs.writeFileSync(filePath, Buffer.from('0123456789ABCDEF'));
      registerJobOwner(jobId, 'keep_user');

      try {
        // First request: partial Range request with keep=1
        const r1 = await downloadGET(
          new NextRequest(`http://localhost/api/download?jobId=${jobId}&file=sample.bin&keep=1`, {
            headers: {
              authorization: 'Bearer user_keep_user',
              range: 'bytes=0-9',
            },
          })
        );
        expect(r1.status).toBe(206);
        expect(r1.headers.get('Content-Range')).toBe('bytes 0-9/16');
        expect(r1.headers.get('Accept-Ranges')).toBe('bytes');
        const body1 = Buffer.from(await r1.arrayBuffer()).toString('utf8');
        expect(body1).toBe('0123456789');

        // Wait 1200ms — job dir MUST still exist because keep=1 uses 10-minute TTL
        await new Promise((resolve) => setTimeout(resolve, 1200));
        expect(fs.existsSync(filePath)).toBe(true);

        // Second request still succeeds
        const r2 = await downloadGET(
          new NextRequest(`http://localhost/api/download?jobId=${jobId}&file=sample.bin&keep=1`, {
            headers: { authorization: 'Bearer user_keep_user' },
          })
        );
        expect(r2.status).toBe(200);
        expect(Buffer.from(await r2.arrayBuffer()).toString('utf8')).toBe('0123456789ABCDEF');
      } finally {
        cleanupJobDir(jobId);
        unregisterJobOwner(jobId);
      }
    });
  });
});
