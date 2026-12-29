import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import {
  __resetWorkloadGovernorForTests,
  acquirePreBodyWorkloadSlot,
  cancelAdmissionTicket,
  getPublicLoadAndRestrictions,
  pollAdmissionTicket,
  redeemAdmissionTicket,
  requestAdmissionTicket,
  WorkloadLimitError,
} from '../../src/lib/system/workloadGovernor';
import {
  setCloudTrafficTelemetryForTests,
  validateClientCloudRestrictions,
  type PublicLoadTelemetry,
} from '../../src/lib/system/clientAdmission';
import {
  CloudRestrictionBanner,
  CloudTrafficStatus,
} from '../../src/app/components/ui/CloudTrafficStatus';
import { GET as admissionGET, POST as admissionPOST, DELETE as admissionDELETE } from '../../src/app/api/system/admission/route';
import { NextRequest } from 'next/server';

const MB = 1024 * 1024;

describe('Traffic Admission Waiting Room & Live Load Telemetry', () => {
  beforeEach(() => {
    __resetWorkloadGovernorForTests();
    (globalThis as Record<string, unknown>).__FORCE_CONSTRAINED_GOVERNOR_IN_TEST = true;
    (globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST = true;
    setCloudTrafficTelemetryForTests(null);
  });

  afterEach(() => {
    __resetWorkloadGovernorForTests();
    delete (globalThis as Record<string, unknown>).__FORCE_CONSTRAINED_GOVERNOR_IN_TEST;
    delete (globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST;
    setCloudTrafficTelemetryForTests(null);
    vi.restoreAllMocks();
  });

  test('grants first 100 MB video immediately and queues users 2-20 with incrementing position and ETA', () => {
    const t1 = requestAdmissionTicket({
      userId: 'user-1',
      lane: 'heavy',
      payloadBytes: 100 * MB,
      kind: 'videoEncode',
      durationSec: 120,
    });
    expect(t1.status).toBe('granted');
    expect(t1.position).toBe(0);
    expect(t1.estimatedWaitSec).toBe(0);

    const queued: ReturnType<typeof requestAdmissionTicket>[] = [];
    for (let i = 2; i <= 20; i++) {
      const tk = requestAdmissionTicket({
        userId: `user-${i}`,
        lane: 'heavy',
        payloadBytes: 100 * MB,
        kind: 'videoEncode',
        durationSec: 120,
      });
      expect(tk.status).toBe('queued');
      expect(tk.position).toBe(i - 1);
      expect(tk.estimatedWaitSec).toBeGreaterThan(0);
      queued.push(tk);
    }

    const telemetry = getPublicLoadAndRestrictions();
    expect(telemetry.activeHeavy).toBe(1);
    expect(telemetry.queuedHeavy).toBe(19);
    expect(telemetry.reservedScratchMB).toBe(100);
    expect(telemetry.loadLevel).toBe('high');

    // Redeeming user 1's ticket transfers the slot without double-queuing
    const req1 = new Request('http://localhost/api/convert', {
      method: 'POST',
      headers: { 'x-admission-ticket': t1.ticketId },
    });
    const release1 = redeemAdmissionTicket(req1, 'user-1');
    expect(typeof release1).toBe('function');

    // While user 1 is still active, user 2 remains queued
    const poll2Before = pollAdmissionTicket(queued[0].ticketId, 'user-2');
    expect(poll2Before?.status).toBe('queued');
    expect(poll2Before?.position).toBe(1);

    // Releasing user 1 promotes user 2 to granted automatically
    release1?.();
    const poll2After = pollAdmissionTicket(queued[0].ticketId, 'user-2');
    expect(poll2After?.status).toBe('granted');
    expect(poll2After?.position).toBe(0);

    // Cancelling user 2 frees the slot and promotes user 3
    expect(cancelAdmissionTicket(queued[0].ticketId, 'user-2')).toBe(true);
    const poll3After = pollAdmissionTicket(queued[1].ticketId, 'user-3');
    expect(poll3After?.status).toBe('granted');
  });

  test('rejects oversized 180 MB payload immediately with 413 before upload', () => {
    expect(() =>
      requestAdmissionTicket({
        userId: 'user-big',
        lane: 'heavy',
        payloadBytes: 180 * MB,
        kind: 'videoEncode',
      })
    ).toThrowError(WorkloadLimitError);

    try {
      requestAdmissionTicket({
        userId: 'user-big',
        lane: 'heavy',
        payloadBytes: 180 * MB,
      });
    } catch (err) {
      const wErr = err as WorkloadLimitError;
      expect(wErr.status).toBe(413);
      expect(wErr.userMessage).toMatch(/150 MB/);
    }
  });

  test('enforces per-user waiting room cap of 8 tickets', () => {
    for (let i = 0; i < 8; i++) {
      requestAdmissionTicket({
        userId: 'spammer-1',
        lane: 'heavy',
        payloadBytes: 10 * MB,
      });
    }
    expect(() =>
      requestAdmissionTicket({
        userId: 'spammer-1',
        lane: 'heavy',
        payloadBytes: 10 * MB,
      })
    ).toThrowError(/8 active or queued/);
  });

  test('prevents IDOR cancellation or polling across different users', () => {
    const tk = requestAdmissionTicket({
      userId: 'alice',
      lane: 'heavy',
      payloadBytes: 20 * MB,
    });
    expect(pollAdmissionTicket(tk.ticketId, 'mallory')).toBeNull();
    expect(cancelAdmissionTicket(tk.ticketId, 'mallory')).toBe(false);
    expect(pollAdmissionTicket(tk.ticketId, 'alice')?.status).toBe('granted');
  });

  test('acquirePreBodyWorkloadSlot redeems granted ticket without double-queuing', async () => {
    const tk = requestAdmissionTicket({
      userId: 'dev-user',
      lane: 'fast',
      payloadBytes: 5 * MB,
    });
    const req = new Request('http://localhost/api/mute', {
      method: 'POST',
      headers: { 'x-admission-ticket': tk.ticketId },
    });
    const release = await acquirePreBodyWorkloadSlot({
      req,
      userId: 'dev-user',
      lane: 'fast',
    });
    expect(typeof release).toBe('function');
    expect(getPublicLoadAndRestrictions().activeFast).toBe(1);
    release?.();
    expect(getPublicLoadAndRestrictions().activeFast).toBe(0);
  });

  test('/api/system/admission route supports GET traffic, POST ticket, GET poll, and DELETE cancel', async () => {
    const pubReq = new NextRequest('http://localhost/api/system/admission');
    const pubRes = await admissionGET(pubReq);
    expect(pubRes.status).toBe(200);
    const pubJson = await pubRes.json();
    expect(pubJson.ok).toBe(true);
    expect(pubJson.traffic.constrained).toBe(true);

    const postReq = new NextRequest('http://localhost/api/system/admission', {
      method: 'POST',
      headers: {
        authorization: 'Bearer dev-token-ui',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lane: 'heavy', payloadBytes: 25 * MB }),
    });
    const postRes = await admissionPOST(postReq);
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.ticket.status).toBe('granted');

    const pollReq = new NextRequest(
      `http://localhost/api/system/admission?ticketId=${encodeURIComponent(postJson.ticket.ticketId)}`,
      { headers: { authorization: 'Bearer dev-token-ui' } }
    );
    const pollRes = await admissionGET(pollReq);
    expect(pollRes.status).toBe(200);
    const pollJson = await pollRes.json();
    expect(pollJson.ticket.ticketId).toBe(postJson.ticket.ticketId);

    const delReq = new NextRequest(
      `http://localhost/api/system/admission?ticketId=${encodeURIComponent(postJson.ticket.ticketId)}`,
      { method: 'DELETE', headers: { authorization: 'Bearer dev-token-ui' } }
    );
    const delRes = await admissionDELETE(delReq);
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json();
    expect(delJson.cancelled).toBe(true);
  });

  test('validateClientCloudRestrictions blocks oversized cloud requests and allows unconstrained', () => {
    const constrainedTraffic: PublicLoadTelemetry = {
      ...getPublicLoadAndRestrictions(),
      constrained: true,
    };
    const bigFile = new File([new Uint8Array(10)], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(bigFile, 'size', { value: 180 * MB });

    expect(
      validateClientCloudRestrictions({
        files: [bigFile],
        kind: 'videoEncode',
        traffic: constrainedTraffic,
      })
    ).toMatch(/150 MB/);

    expect(
      validateClientCloudRestrictions({
        kind: 'youtube',
        batchCount: 15,
        traffic: constrainedTraffic,
      })
    ).toMatch(/10-item/);

    expect(
      validateClientCloudRestrictions({
        kind: 'spotify',
        batchCount: 30,
        traffic: constrainedTraffic,
      })
    ).toMatch(/25-track/);

    expect(
      validateClientCloudRestrictions({
        kind: 'gif',
        durationSec: 45,
        traffic: constrainedTraffic,
      })
    ).toMatch(/30s/);

    const localTraffic: PublicLoadTelemetry = {
      ...constrainedTraffic,
      constrained: false,
    };
    expect(
      validateClientCloudRestrictions({
        files: [bigFile],
        kind: 'videoEncode',
        traffic: localTraffic,
      })
    ).toBeNull();
  });

  test('CloudTrafficStatus and CloudRestrictionBanner display live queue load and restrictions popover', () => {
    const busyTraffic: PublicLoadTelemetry = {
      ...getPublicLoadAndRestrictions(),
      constrained: true,
      loadLevel: 'high',
      memoryMB: 340,
      memoryLimitMB: 512,
      memoryPercent: 66,
      activeHeavy: 1,
      activeFast: 0,
      activeTotal: 1,
      queuedHeavy: 3,
      queuedFast: 1,
      queuedTotal: 4,
      estimatedWaitHeavySec: 42,
    };
    setCloudTrafficTelemetryForTests(busyTraffic);

    render(
      <>
        <CloudTrafficStatus />
        <CloudRestrictionBanner tool="hevc" />
      </>
    );

    const pill = screen.getByTestId('cloud-traffic-pill');
    expect(pill).toHaveTextContent(/4 QUEUED/i);
    expect(pill).toHaveTextContent(/42s WAIT/i);

    fireEvent.click(pill);
    const popover = screen.getByTestId('cloud-traffic-popover');
    expect(popover).toHaveTextContent(/340 \/ 512 MB/i);
    expect(popover).toHaveTextContent(/150 MB/i);
    expect(popover).toHaveTextContent(/20 min/i);
    expect(popover).toHaveTextContent(/ZERO-SERVER BROWSER OFFLOAD/i);

    const banner = screen.getByTestId('cloud-restriction-banner');
    expect(banner).toHaveTextContent(/4 QUEUED/i);
    expect(banner).toHaveTextContent(/150 MB max/i);
  });

  test('CloudRestrictionBanner displays zero-upload message when browser offload is active', () => {
    setCloudTrafficTelemetryForTests({
      ...getPublicLoadAndRestrictions(),
      constrained: true,
    });
    render(<CloudRestrictionBanner tool="hevc" offloadActive />);
    const banner = screen.getByTestId('cloud-restriction-banner');
    expect(banner).toHaveTextContent(/BROWSER GPU OFFLOAD ACTIVE/i);
    expect(banner).toHaveTextContent(/0 MB uploaded/i);
  });
});
