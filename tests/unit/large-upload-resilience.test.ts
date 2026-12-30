import { describe, expect, test, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { config as middlewareConfig } from '../../src/middleware';
import { enforceUploadRouteSecurity } from '../../src/lib/security/uploadRouteSecurity';
import { buildFfmpegInputArgs as buildGdriveInputArgs } from '../../src/lib/media/gdrive';
import { buildFfmpegInputArgs as buildFfmpegInputArgsCore } from '../../src/lib/media/ffmpeg';
import { buildSoftwareVideoCompressArgs } from '../../src/lib/media/videoCompressArgs';
import { extractUploadErrorMessage } from '../../src/lib/system/clientAdmission';
import { __resetStoreForTesting } from '../../src/lib/security/ratelimit';
import { resolveSafeSseMessage } from '../../src/lib/security/errors';
import { executeFfmpeg } from '../../src/lib/media/ffmpeg';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

function matcherMatches(pathname: string): boolean {
  const pattern = middlewareConfig.matcher[0];
  // Convert Next.js negative-lookahead route matcher to a standard RegExp
  const regexBody = pattern.replace(/^\//, '^/');
  const re = new RegExp(`${regexBody}$`);
  return re.test(pathname);
}

describe('Large Upload Resilience & Constrained Memory Guards', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__FORCE_ROUTE_SECURITY_IN_TEST;
    delete (globalThis as Record<string, unknown>).__FORCE_FFMPEG_MEM_GUARD_IN_TEST;
    delete (globalThis as Record<string, unknown>).__MOCK_MEMORY_TELEMETRY_FOR_TEST;
    vi.restoreAllMocks();
    __resetStoreForTesting();
  });

  test('middleware matcher excludes binary upload routes to prevent Next.js 2x RAM cloneBodyStream()', () => {
    expect(matcherMatches('/api/compress')).toBe(false);
    expect(matcherMatches('/api/compress/estimate')).toBe(false);
    expect(matcherMatches('/api/convert')).toBe(false);
    expect(matcherMatches('/api/mute')).toBe(false);
    expect(matcherMatches('/api/audio-trim')).toBe(false);
    expect(matcherMatches('/api/hevc')).toBe(false);
    expect(matcherMatches('/api/v1/media/upload')).toBe(false);

    // Non-binary API routes and pages remain matched
    expect(matcherMatches('/api/youtube')).toBe(true);
    expect(matcherMatches('/api/spotify-convert')).toBe(true);
    expect(matcherMatches('/api/download')).toBe(true);
    expect(matcherMatches('/api/health')).toBe(true);
    expect(matcherMatches('/')).toBe(true);
    expect(matcherMatches('/tools/hevc')).toBe(true);
  });

  test('enforceUploadRouteSecurity enforces CORS, Fetch Metadata, Auth, and Rate Limits', () => {
    (globalThis as Record<string, unknown>).__FORCE_ROUTE_SECURITY_IN_TEST = true;

    // 1. Cross-site Fetch Metadata blocked (403)
    const crossSiteReq = new NextRequest('https://celestial-media-hub.onrender.com/api/compress', {
      method: 'POST',
      headers: {
        host: 'celestial-media-hub.onrender.com',
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example',
      },
    });
    expect(enforceUploadRouteSecurity(crossSiteReq, '/api/compress')?.status).toBe(403);

    // 2. OPTIONS CORS preflight allowed for same origin (204) and rejected for foreign origin (403)
    const badOptions = new NextRequest('https://celestial-media-hub.onrender.com/api/compress', {
      method: 'OPTIONS',
      headers: {
        host: 'celestial-media-hub.onrender.com',
        origin: 'https://evil.example',
      },
    });
    expect(enforceUploadRouteSecurity(badOptions, '/api/compress')?.status).toBe(403);

    const goodOptions = new NextRequest('https://celestial-media-hub.onrender.com/api/compress', {
      method: 'OPTIONS',
      headers: {
        host: 'celestial-media-hub.onrender.com',
        origin: 'https://celestial-media-hub.onrender.com',
      },
    });
    const goodRes = enforceUploadRouteSecurity(goodOptions, '/api/compress');
    expect(goodRes?.status).toBe(204);
    expect(goodRes?.headers.get('Access-Control-Allow-Headers')).toContain('X-Admission-Ticket');
    expect(goodRes?.headers.get('Access-Control-Allow-Headers')).toContain('X-Video-Codec');

    // 3. Unauthenticated POST blocked (401)
    const unauthReq = new NextRequest('https://celestial-media-hub.onrender.com/api/compress', {
      method: 'POST',
      headers: {
        host: 'celestial-media-hub.onrender.com',
        'x-real-ip': '203.0.113.10',
      },
    });
    expect(enforceUploadRouteSecurity(unauthReq, '/api/compress')?.status).toBe(401);

    // 4. Rate limit enforced after 30 heavy requests (429)
    let lastStatus: number | undefined;
    for (let i = 0; i < 31; i++) {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/api/compress', {
        method: 'POST',
        headers: {
          host: 'celestial-media-hub.onrender.com',
          authorization: 'Bearer dev-token-ui',
          'x-real-ip': '203.0.113.42',
        },
      });
      const res = enforceUploadRouteSecurity(req, '/api/compress');
      lastStatus = res?.status;
    }
    expect(lastStatus).toBe(429);
  });

  test('buildFfmpegInputArgs prepends single-thread decoder flag on constrained hosts', () => {
    expect(buildGdriveInputArgs('/tmp/in.mp4', false, undefined, true)).toEqual(['-threads', '1', '-i', '/tmp/in.mp4']);
    expect(buildFfmpegInputArgsCore('/tmp/in.mp4', false, undefined, true)).toEqual(['-threads', '1', '-i', '/tmp/in.mp4']);
    expect(buildGdriveInputArgs('/tmp/in.mp4', false, undefined, false)).toEqual(['-i', '/tmp/in.mp4']);
  });

  test('buildSoftwareVideoCompressArgs clamps fast preset to superfast (HEVC) and veryfast (H.264) when constrained', async () => {
    const hevcArgs = await buildSoftwareVideoCompressArgs({
      videoCodec: 'hevc',
      videoCrf: 28,
      videoPreset: 'fast',
      constrained: true,
      hasEncoder: async () => false,
    });
    expect(hevcArgs).toContain('superfast');
    expect(hevcArgs).toContain('-threads');

    const h264Args = await buildSoftwareVideoCompressArgs({
      videoCodec: 'h264',
      videoCrf: 23,
      videoPreset: 'fast',
      constrained: true,
      hasEncoder: async () => false,
    });
    expect(h264Args).toContain('veryfast');
    expect(hevcArgs).toContain('pools=1:frame-threads=1:wpp=0:rc-lookahead=2:bframes=0:ref=1:no-sao=1:ctu=16:max-merge=1:merange=16');
    expect(h264Args).toContain('threads=1:rc-lookahead=4:ref=1:bframes=0:sync-lookahead=0');
  });

  test('executeFfmpeg pre-OOM circuit breaker kills child process at 90% RAM and emits safe SSE guidance', async () => {
    (globalThis as Record<string, unknown>).__FORCE_FFMPEG_MEM_GUARD_IN_TEST = true;
    (globalThis as Record<string, unknown>).__MOCK_MEMORY_TELEMETRY_FOR_TEST = {
      constrained: true,
      limitBytes: 512 * 1024 * 1024,
      usedBytes: Math.round(512 * 1024 * 1024 * 0.92),
      usageRatio: 0.92,
      rssMB: 120,
      limitMB: 512,
    };

    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 99999,
      stdin: new EventEmitter(),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => {
        setTimeout(() => fakeProc.emit('close', null), 5);
        return true;
      }),
    });
    vi.spyOn(cp, 'spawn').mockReturnValue(fakeProc as unknown as cp.ChildProcess);

    const stream = executeFfmpeg('/tmp/in.mp4', ['-i', '/tmp/in.mp4', '-y', '/tmp/out.mp4'], 10);
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += decoder.decode(value);
    }

    expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(collected).toContain('[SAFE:ENCODE_MEMORY_GUARD]');
    expect(resolveSafeSseMessage(collected)).toMatch(/H\.264|720p/i);
  });

  test('extractUploadErrorMessage formats RFC 9457 problem+json and HTML 502/413 proxy errors cleanly', async () => {
    const problemRes = new Response(
      JSON.stringify({ title: 'Unauthorized', detail: 'Session JWT expired.' }),
      { status: 401, headers: { 'content-type': 'application/problem+json' } }
    );
    expect(await extractUploadErrorMessage(problemRes, 'Compression request failed')).toBe('Session JWT expired.');

    const html502Res = new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    });
    expect(await extractUploadErrorMessage(html502Res, 'Compression request failed')).toMatch(/502.*memory|timed out/i);

    const html413Res = new Response('<html><body>413 Request Entity Too Large</body></html>', {
      status: 413,
      headers: { 'content-type': 'text/html' },
    });
    expect(await extractUploadErrorMessage(html413Res, 'Compression request failed')).toMatch(/413.*150 MB/i);
  });
});
