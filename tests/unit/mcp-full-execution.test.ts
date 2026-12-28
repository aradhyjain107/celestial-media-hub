import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DELETE as mcpDELETE, GET as mcpGET, POST as mcpPOST } from '../../src/app/mcp/route';
import { POST as uploadPOST } from '../../src/app/api/v1/media/upload/route';
import { DELETE as jobsDELETE, GET as jobsGET, POST as jobsPOST } from '../../src/app/api/v1/jobs/route';
import { GET as downloadGET } from '../../src/app/api/download/route';
import { __resetMcpSessionsForTesting, publishMcpNotification } from '../../src/lib/agent/mcpSessions';
import { __resetStoreForTesting } from '../../src/lib/security/ratelimit';
import { AgentInputError, resolveAgentMediaInput } from '../../src/lib/media/remoteMedia';
import { env } from '../../src/lib/system/env';
import { signToken } from '../../src/lib/security/jwt';

function hasBinary(bin: string): boolean {
  try {
    cp.execFileSync(bin, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function callMcp(
  method: string,
  params: Record<string, any> = {},
  headers: Record<string, string> = {},
  id: number = 1
) {
  const res = await mcpPOST(
    new NextRequest('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
  );
  const json = await res.json();
  return { res, json };
}

describe('MCP Full Execution & Security Suite', () => {
  beforeEach(() => {
    __resetStoreForTesting();
    __resetMcpSessionsForTesting();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    __resetStoreForTesting();
    __resetMcpSessionsForTesting();
    vi.restoreAllMocks();
  });

  describe('1. Stateful Sessions, SSE Push Channel & Teardown', () => {
    test('initialize returns Mcp-Session-Id, GET /mcp streams SSE notifications, and DELETE closes session', async () => {
      const { res: initRes, json: initJson } = await callMcp('initialize', {
        protocolVersion: '2025-06-18',
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      expect(initJson.result.sessionId).toBe(sessionId);
      expect(initJson.result.capabilities.prompts).toBeDefined();

      // Open authenticated SSE channel
      const ac = new AbortController();
      const sseRes = await mcpGET(
        new NextRequest('http://localhost/mcp', {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'mcp-session-id': sessionId!,
          },
          signal: ac.signal,
        })
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseRes.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(': connected');

      publishMcpNotification(sessionId!, 'notifications/progress', { jobId: 'test-1', progress: 55 });
      const second = await reader.read();
      const text = new TextDecoder().decode(second.value);
      expect(text).toContain('notifications/progress');
      expect(text).toContain('"progress":55');

      ac.abort();
      await reader.cancel().catch(() => {});

      // Delete session
      const delRes = await mcpDELETE(
        new NextRequest('http://localhost/mcp', {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId! },
        })
      );
      expect(delRes.status).toBe(204);

      // Deleted session no longer opens SSE stream
      const afterDelRes = await mcpGET(
        new NextRequest('http://localhost/mcp', {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'mcp-session-id': sessionId!,
          },
        })
      );
      expect(afterDelRes.status).toBe(405);
    });
  });

  describe('2. Auth Enforcement, Anti-CSRF & Strict BOLA Isolation', () => {
    test('rejects unauthenticated and cookie-only execution calls', async () => {
      const token = await signToken({ sub: 'cookie_user', role: 'user' }, 3600);

      const unauth = await callMcp('tools/call', {
        name: 'celestial_mute_video',
        arguments: { sourceUrl: 'https://example.com/a.mp4' },
      });
      expect(unauth.json.result.isError).toBe(true);
      expect(unauth.json.result.content[0].text).toMatch(/Authentication required/i);

      // Cookie header alone MUST be rejected on /mcp (anti-CSRF)
      const cookieOnly = await callMcp(
        'tools/call',
        { name: 'celestial_manage_job', arguments: { action: 'list' } },
        { cookie: `auth_token=${token}` }
      );
      expect(cookieOnly.json.result.isError).toBe(true);
      expect(cookieOnly.json.result.content[0].text).toMatch(/Authentication required/i);

      // Bearer header succeeds
      const bearerOk = await callMcp(
        'tools/call',
        { name: 'celestial_manage_job', arguments: { action: 'list' } },
        { authorization: `Bearer ${token}` }
      );
      expect(bearerOk.json.result.isError).toBe(false);
      expect(bearerOk.json.result.structuredContent.count).toBe(0);
    });

    test('Session B cannot probe, access, or chain Session A uploaded media', async () => {
      const initA = await callMcp('initialize', { protocolVersion: '2025-06-18' });
      const initB = await callMcp('initialize', { protocolVersion: '2025-06-18' });
      const sessA = initA.res.headers.get('mcp-session-id')!;
      const sessB = initB.res.headers.get('mcp-session-id')!;

      const uploadA = await callMcp(
        'tools/call',
        {
          name: 'celestial_upload_media',
          arguments: { filename: 'secret.txt', base64Data: Buffer.from('hello').toString('base64') },
        },
        { 'mcp-session-id': sessA }
      );
      const mediaId = uploadA.json.result.structuredContent.mediaId;
      expect(mediaId).toBeTruthy();

      const probeB = await callMcp(
        'tools/call',
        { name: 'celestial_probe_media', arguments: { inputMediaId: mediaId } },
        { 'mcp-session-id': sessB }
      );
      expect(probeB.json.result.isError).toBe(true);
      expect(probeB.json.result.structuredContent.code).toBe('forbidden');
    });
  });

  describe('3. SSRF Guardrails in remoteMedia.ts', () => {
    test('blocks http://, file://, loopback, link-local metadata, IPv6 loopback, and redirects to private IP', async () => {
      const session = {
        userId: 'ssrf_tester',
        role: 'user' as const,
        token: 'tok',
        iat: Math.floor(Date.now() / 1000),
      };

      const blockedUrls = [
        'http://example.com/video.mp4',
        'file:///etc/passwd',
        'https://127.0.0.1/video.mp4',
        'https://169.254.169.254/latest/meta-data',
        'https://[::1]/a.mp4',
        'https://localhost/video.mp4',
      ];

      for (const badUrl of blockedUrls) {
        await expect(
          resolveAgentMediaInput({ sourceUrl: badUrl }, 'ssrf-job', session)
        ).rejects.toBeInstanceOf(AgentInputError);
      }

      // Redirect to private IP must also be blocked
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://127.0.0.1/internal.mp4' },
        })
      );
      await expect(
        resolveAgentMediaInput({ sourceUrl: 'https://public.example.com/start.mp4' }, 'ssrf-redir', session)
      ).rejects.toMatchObject({ status: 400, code: 'forbidden' });
    });
  });

  describe('4. Prompts, Capabilities Resource, Upgraded Command Builder & Rate Limiting', () => {
    test('prompts/list, prompts/get, and celestial://system/capabilities respond cleanly', async () => {
      const { json: listJson } = await callMcp('prompts/list');
      expect(listJson.result.prompts.length).toBeGreaterThanOrEqual(3);

      const { json: getJson } = await callMcp('prompts/get', {
        name: 'audio-to-visualizer-video',
        arguments: { source: 'media-123', style: 'cyber_bars' },
      });
      expect(getJson.result.messages[0].content.text).toContain('cyber_bars');

      const { json: capsJson } = await callMcp('resources/read', {
        uri: 'celestial://system/capabilities',
      });
      const parsed = JSON.parse(capsJson.result.contents[0].text);
      expect(parsed.toolCount).toBe(16);
      expect(parsed.limits.maxBatchItemsPerJob).toBe(20);
    });

    test('celestial_build_ffmpeg_command supports a2v_visualizer, a2v_overlay, batch_merge, and ytdlp', async () => {
      for (const workflow of ['a2v_visualizer', 'a2v_overlay', 'batch_merge', 'ytdlp']) {
        const { json } = await callMcp('tools/call', {
          name: 'celestial_build_ffmpeg_command',
          arguments: {
            workflow,
            inputFilename: workflow === 'ytdlp' ? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' : 'input.wav',
            secondaryFilename: 'bg.mp4',
            outputFormat: workflow === 'batch_merge' ? 'mp3' : 'mp4',
          },
        });
        expect(json.result.isError).toBe(false);
        expect(Array.isArray(json.result.structuredContent.argv)).toBe(true);
      }
    });

    test('social & spotify tools reject invalid URLs cleanly', async () => {
      const badSocial = await callMcp('tools/call', {
        name: 'celestial_download_social_media',
        arguments: { action: 'info', url: 'https://evil.example.com/watch?v=123' },
      });
      expect(badSocial.json.result.isError).toBe(true);

      const badSpotify = await callMcp('tools/call', {
        name: 'celestial_convert_spotify',
        arguments: { action: 'inspect', url: 'https://evil.example.com/track/123' },
      });
      expect(badSpotify.json.result.isError).toBe(true);
    });

    test('rate limiter returns HTTP 429 JSON-RPC -32029 after 20 session-create calls', async () => {
      let lastRes: Response | null = null;
      let lastJson: any = null;
      for (let i = 0; i < 21; i++) {
        const out = await callMcp(
          'tools/call',
          { name: 'celestial_create_session', arguments: {} },
          { 'x-real-ip': '203.0.113.99' },
          i + 1
        );
        lastRes = out.res;
        lastJson = out.json;
      }
      expect(lastRes!.status).toBe(429);
      expect(lastJson.error.code).toBe(-32029);
    });
  });

  describe('5. End-to-End Real FFmpeg Execution via MCP & REST v1 Routes', () => {
    const ffmpegAvailable = hasBinary(env.FFMPEG_PATH || 'ffmpeg');

    test.skipIf(!ffmpegAvailable)(
      'chains upload -> probe -> measured estimate -> A2V visualizer -> mute -> compress -> trim -> download',
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'celestial-mcp-e2e-'));
        try {
          const wavPath = path.join(tmpDir, 'tone.wav');
          cp.execFileSync(
            env.FFMPEG_PATH || 'ffmpeg',
            ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-y', wavPath],
            { stdio: 'ignore' }
          );
          const wavB64 = fs.readFileSync(wavPath).toString('base64');

          // Create session
          const init = await callMcp('initialize', { protocolVersion: '2025-06-18' });
          const sessionId = init.res.headers.get('mcp-session-id')!;
          const sessHeaders = { 'mcp-session-id': sessionId };

          // 1. Upload WAV via MCP
          const up = await callMcp(
            'tools/call',
            { name: 'celestial_upload_media', arguments: { filename: 'tone.wav', base64Data: wavB64 } },
            sessHeaders
          );
          expect(up.json.result.isError).toBe(false);
          const mediaId = up.json.result.structuredContent.mediaId;

          // 2. Probe WAV
          const probe = await callMcp(
            'tools/call',
            { name: 'celestial_probe_media', arguments: { inputMediaId: mediaId } },
            sessHeaders
          );
          expect(probe.json.result.isError).toBe(false);
          expect(probe.json.result.structuredContent.streams.hasAudio).toBe(true);

          // 3. Measured compression estimate
          const est = await callMcp(
            'tools/call',
            {
              name: 'celestial_estimate_compression',
              arguments: { inputMediaId: mediaId, mediaType: 'audio', codec: 'mp3', audioBitrateKbps: 128 },
            },
            sessHeaders
          );
          expect(est.json.result.isError).toBe(false);
          expect(est.json.result.structuredContent.mode).toBe('measured_sample');

          // 4. Convert audio to A2V visualizer MP4
          const a2v = await callMcp(
            'tools/call',
            {
              name: 'celestial_convert_media',
              arguments: {
                inputMediaId: mediaId,
                outputFormat: 'mp4',
                visualizerStyle: 'obsidian_pulse',
                resolution: '360p',
                waitForCompletion: true,
              },
            },
            sessHeaders
          );
          expect(a2v.json.result.isError).toBe(false);
          expect(a2v.json.result.structuredContent.status).toBe('done');
          const a2vJobId = a2v.json.result.structuredContent.jobId;

          // 5. Chain into Video Muter using sourceJobId
          const mute = await callMcp(
            'tools/call',
            { name: 'celestial_mute_video', arguments: { sourceJobId: a2vJobId, mode: 'remove', waitForCompletion: true } },
            sessHeaders
          );
          expect(mute.json.result.isError).toBe(false);
          expect(mute.json.result.structuredContent.status).toBe('done');
          const muteJobId = mute.json.result.structuredContent.jobId;

          // 6. Chain into Compressor
          const comp = await callMcp(
            'tools/call',
            {
              name: 'celestial_compress_media',
              arguments: { sourceJobId: muteJobId, videoCodec: 'h264', crf: 30, videoPreset: 'ultrafast', waitForCompletion: true },
            },
            sessHeaders
          );
          expect(comp.json.result.isError).toBe(false);
          expect(comp.json.result.structuredContent.status).toBe('done');
          const dlUrl = new URL(comp.json.result.structuredContent.primaryDownloadUrl);
          const dlRes = await downloadGET(new NextRequest(`http://localhost${dlUrl.pathname}${dlUrl.search}`));
          expect(dlRes.status).toBe(200);
          const bytes = Buffer.from(await dlRes.arrayBuffer());
          expect(bytes.byteLength).toBeGreaterThan(100);

          // 7. Trim audio
          const trim = await callMcp(
            'tools/call',
            {
              name: 'celestial_trim_merge_audio',
              arguments: { inputMediaId: mediaId, mode: 'trim', startTime: 0.2, endTime: 1.0, outputFormat: 'mp3', waitForCompletion: true },
            },
            sessHeaders
          );
          expect(trim.json.result.isError).toBe(false);
          expect(trim.json.result.structuredContent.status).toBe('done');

          // 8. List jobs via celestial_manage_job
          const list = await callMcp(
            'tools/call',
            { name: 'celestial_manage_job', arguments: { action: 'list' } },
            sessHeaders
          );
          expect(list.json.result.structuredContent.count).toBeGreaterThanOrEqual(4);

          // 9. REST v1 upload + jobs endpoint smoke check
          const token = await signToken({ sub: 'rest_agent_user', role: 'user' }, 3600);
          const restUploadRes = await uploadPOST(
            new NextRequest('http://localhost/api/v1/media/upload', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/octet-stream',
                'x-file-name': 'tone.wav',
              },
              body: fs.readFileSync(wavPath),
            })
          );
          expect(restUploadRes.status).toBe(201);
          const restUploaded = await restUploadRes.json();
          expect(restUploaded.mediaId).toBeTruthy();

          const restJobRes = await jobsPOST(
            new NextRequest('http://localhost/api/v1/jobs', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                tool: 'trim',
                params: { inputMediaId: restUploaded.mediaId, mode: 'trim', startTime: 0, endTime: 0.8, outputFormat: 'mp3' },
              }),
            })
          );
          expect(restJobRes.status).toBe(200);
          const restJob = await restJobRes.json();
          expect(restJob.status).toBe('done');

          const restGetRes = await jobsGET(
            new NextRequest(`http://localhost/api/v1/jobs?jobId=${restJob.jobId}`, {
              headers: { authorization: `Bearer ${token}` },
            })
          );
          expect(restGetRes.status).toBe(200);

          const restDelRes = await jobsDELETE(
            new NextRequest(`http://localhost/api/v1/jobs?jobId=${restJob.jobId}`, {
              method: 'DELETE',
              headers: { authorization: `Bearer ${token}` },
            })
          );
          expect(restDelRes.status).toBe(200);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      60_000
    );
  });
});
