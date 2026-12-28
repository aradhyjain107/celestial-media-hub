import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { middleware } from '../../src/middleware';
import { GET as healthGET } from '../../src/app/api/health/route';
import { GET as hardwareGET } from '../../src/app/api/system/hardware/route';
import { GET as toolsGET } from '../../src/app/api/v1/tools/route';
import { POST as mcpPOST } from '../../src/app/mcp/route';
import { __resetStoreForTesting } from '../../src/lib/security/ratelimit';
import { __resetMcpSessionsForTesting } from '../../src/lib/agent/mcpSessions';
import {
  acquireWorkloadSlot,
  enforceScratchDiskQuota,
  getGovernorTelemetry,
} from '../../src/lib/system/workloadGovernor';
import { env } from '../../src/lib/system/env';
import { signToken } from '../../src/lib/security/jwt';

describe('100 Concurrent Users on Constrained Website Hardware (0.1 vCPU / 512 MB)', () => {
  beforeEach(() => {
    __resetStoreForTesting();
    __resetMcpSessionsForTesting();
    vi.stubEnv('RENDER', 'true');
    (globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST = true;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST;
    __resetStoreForTesting();
    __resetMcpSessionsForTesting();
  });

  test('100 concurrent users behind one shared NAT IP can bootstrap JWTs and call protected endpoints without 429', async () => {
    const sharedIp = '198.51.100.10';

    // 1. 100 simultaneous /api/auth/session bootstraps
    const authResponses = await Promise.all(
      Array.from({ length: 100 }, () =>
        middleware(
          new NextRequest('https://celestial-media-hub.onrender.com/api/auth/session', {
            method: 'GET',
            headers: { 'x-forwarded-for': sharedIp },
          })
        )
      )
    );
    expect(authResponses.every((r) => r.status === 200)).toBe(true);

    // 2. 100 distinct authenticated users calling /api/mute simultaneously
    const tokens = await Promise.all(
      Array.from({ length: 100 }, (_, idx) => signToken({ sub: `nat_user_${idx + 1}`, role: 'user' }, 3600))
    );
    const muteResponses = tokens.map((tok) =>
      middleware(
        new NextRequest('https://celestial-media-hub.onrender.com/api/mute', {
          method: 'POST',
          headers: {
            'x-forwarded-for': sharedIp,
            authorization: `Bearer ${tok}`,
          },
        })
      )
    );
    expect(muteResponses.every((r) => r.status === 200)).toBe(true);

    // 3. 100 concurrent callers each hitting /api/health, /api/system/hardware, and /api/v1/tools (300 total)
    const publicCalls = await Promise.all(
      Array.from({ length: 100 }, async () => {
        const [h, hw, t] = await Promise.all([
          healthGET(),
          hardwareGET(),
          toolsGET(new NextRequest('https://celestial-media-hub.onrender.com/api/v1/tools')),
        ]);
        return [h.status, hw.status, t.status];
      })
    );
    expect(publicCalls.flat().every((code) => code === 200)).toBe(true);
  });

  test('100 concurrent MCP initialize calls succeed with unique Mcp-Session-Ids', async () => {
    const sharedIp = '198.51.100.20';
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, idx) =>
        mcpPOST(
          new NextRequest('https://celestial-media-hub.onrender.com/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              'x-forwarded-for': sharedIp,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: idx + 1,
              method: 'initialize',
              params: { protocolVersion: '2025-06-18' },
            }),
          })
        )
      )
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const sessionIds = new Set(responses.map((r) => r.headers.get('mcp-session-id')).filter(Boolean));
    expect(sessionIds.size).toBe(100);
  });

  test('two-lane governor queues and completes 100 concurrent jobs (85 fast + 15 heavy) with zero 503 rejections', async () => {
    const completedFast: number[] = [];
    const completedHeavy: number[] = [];

    const jobs = [
      ...Array.from({ length: 15 }, (_, i) =>
        (async () => {
          const release = await acquireWorkloadSlot(undefined, 30_000, 'heavy');
          try {
            await new Promise((r) => setTimeout(r, 8));
            completedHeavy.push(i);
          } finally {
            release();
          }
        })()
      ),
      ...Array.from({ length: 85 }, (_, i) =>
        (async () => {
          const release = await acquireWorkloadSlot(undefined, 30_000, 'fast');
          try {
            await new Promise((r) => setTimeout(r, 2));
            completedFast.push(i);
          } finally {
            release();
          }
        })()
      ),
    ];

    const snapDuring = getGovernorTelemetry();
    expect(snapDuring.maxQueue).toBe(128);

    await Promise.all(jobs);
    expect(completedHeavy).toHaveLength(15);
    expect(completedFast).toHaveLength(85);

    const snapAfter = getGovernorTelemetry();
    expect(snapAfter.activeHeavy).toBe(0);
    expect(snapAfter.activeFast).toBe(0);
    expect(snapAfter.queuedFast).toBe(0);
    expect(snapAfter.queuedHeavy).toBe(0);
  });

  test('enforceScratchDiskQuota evicts oldest inactive dirs while preserving activeJobDirs', () => {
    const baseDir = path.resolve(env.TEMP_DIR);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    fs.mkdirSync(baseDir, { recursive: true });

    const activeId = `quota-active-${Date.now()}`;
    const staleId = `quota-stale-${Date.now()}`;
    const activeDir = path.join(baseDir, activeId);
    const staleDir = path.join(baseDir, staleId);
    const activeSet: Set<string> = ((globalThis as any)[Symbol.for('celestial.activeJobDirs')] ??= new Set<string>());

    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.mkdirSync(activeDir, { recursive: true });
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.mkdirSync(staleDir, { recursive: true });
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.writeFileSync(path.join(activeDir, 'keep.bin'), Buffer.alloc(1024));
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.writeFileSync(path.join(staleDir, 'evict.bin'), Buffer.alloc(2048));

      activeSet.add(activeId);
      const oldTime = new Date(Date.now() - 10 * 60 * 1000);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.utimesSync(activeDir, oldTime, oldTime);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.utimesSync(staleDir, oldTime, oldTime);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.utimesSync(path.join(staleDir, 'evict.bin'), oldTime, oldTime);

      const removed = enforceScratchDiskQuota(100 * 1024 * 1024, 3 * 60 * 1000);
      expect(removed).toBeGreaterThanOrEqual(1);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      expect(fs.existsSync(activeDir)).toBe(true);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      expect(fs.existsSync(staleDir)).toBe(false);
    } finally {
      activeSet.delete(activeId);
      fs.rmSync(activeDir, { recursive: true, force: true });
      fs.rmSync(staleDir, { recursive: true, force: true });
    }
  });

  test('health payload exposes governor telemetry and platform compatibility', async () => {
    const res = await healthGET();
    const body = await res.json();
    expect(body.governor).toBeDefined();
    expect(body.governor.maxQueue).toBe(128);
    expect(body.constrained).toBe(true);
    expect(os.cpus().length).toBeGreaterThanOrEqual(1);
  });
});
