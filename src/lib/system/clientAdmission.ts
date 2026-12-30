'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '../security/clientAuth';
import { safeFetch } from '../security/safeFetch';
import type { HardwareProfile } from './hardwareProfiler';
import { isGDriveVirtualFile } from '../utils/gdriveClient';

export interface CloudRestrictionsInfo {
  maxUploadMB: number;
  maxVideoEncodeMin: number;
  maxYoutubeMp4Min: number;
  maxYoutube1080pMin: number;
  maxYoutubeAudioMin: number;
  maxYoutubeWavMin: number;
  maxSpotifyTracks: number;
  maxBatchUrls: number;
  maxGifSec: number;
  heavyConcurrency: number;
  fastConcurrency: number;
}

export interface PublicLoadTelemetry {
  constrained: boolean;
  loadLevel: 'idle' | 'normal' | 'busy' | 'high';
  memoryMB: number;
  memoryLimitMB: number;
  memoryPercent: number;
  activeHeavy: number;
  activeFast: number;
  activeTotal: number;
  queuedFast: number;
  queuedHeavy: number;
  queuedTotal: number;
  maxQueue: number;
  reservedScratchMB: number;
  estimatedWaitFastSec: number;
  estimatedWaitHeavySec: number;
  restrictions: CloudRestrictionsInfo;
  browserOffloadCapabilities: string[];
}

export class ClientAdmissionError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number = 400, code?: string) {
    super(message);
    this.name = 'ClientAdmissionError';
    this.status = status;
    this.code = code;
  }
}

// ── Shared Singleton Telemetry Poller ─────────────────────────────────────────

let _latestTraffic: PublicLoadTelemetry | null = null;
const _subscribers = new Set<(traffic: PublicLoadTelemetry | null) => void>();
let _pollTimer: ReturnType<typeof setInterval> | null = null;
let _inflightRefresh: Promise<PublicLoadTelemetry | null> | null = null;

function isTestEnv(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.env?.NODE_ENV === 'test' || Boolean(process.env?.VITEST))
  );
}

function notifySubscribers(): void {
  _subscribers.forEach((cb) => {
    try {
      cb(_latestTraffic);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function getLatestCloudTraffic(): PublicLoadTelemetry | null {
  return _latestTraffic;
}

export function setCloudTrafficTelemetryForTests(traffic: PublicLoadTelemetry | null): void {
  _latestTraffic = traffic;
  notifySubscribers();
}

export async function refreshCloudTrafficTelemetry(): Promise<PublicLoadTelemetry | null> {
  if (_inflightRefresh) return _inflightRefresh;
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';
  _inflightRefresh = (async () => {
    try {
      const res = await safeFetch(`${apiBase}/api/health`, { cache: 'no-store' });
      if (!res.ok) return _latestTraffic;
      const json = (await res.json()) as { traffic?: PublicLoadTelemetry };
      if (json && json.traffic) {
        _latestTraffic = json.traffic;
        notifySubscribers();
      }
      return _latestTraffic;
    } catch {
      return _latestTraffic;
    } finally {
      _inflightRefresh = null;
    }
  })();
  return _inflightRefresh;
}

function ensurePollerRunning(): void {
  if (_pollTimer || typeof window === 'undefined') return;
  _pollTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void refreshCloudTrafficTelemetry();
  }, 12_000);
}

function stopPollerIfIdle(): void {
  if (_subscribers.size === 0 && _pollTimer) {
    clearInterval(_pollTimer);
    _pollTimer = null;
  }
}

export function useCloudTrafficTelemetry(opts?: {
  forcePollInTest?: boolean;
}): PublicLoadTelemetry | null {
  const [traffic, setTraffic] = useState<PublicLoadTelemetry | null>(() => _latestTraffic);

  useEffect(() => {
    const shouldPoll = !isTestEnv() || Boolean(opts?.forcePollInTest);
    _subscribers.add(setTraffic);
    setTraffic(_latestTraffic);

    if (shouldPoll) {
      void refreshCloudTrafficTelemetry();
      ensurePollerRunning();
    }

    return () => {
      _subscribers.delete(setTraffic);
      stopPollerIfIdle();
    };
  }, [opts?.forcePollInTest]);

  return traffic;
}

// ── Client-Side Pre-Flight Restriction Validator ──────────────────────────────

export interface ClientRestrictionCheckInput {
  files?: File[];
  kind?: 'youtube' | 'spotify' | 'videoEncode' | 'gif' | 'remux' | 'audio' | 'photo';
  durationSec?: number;
  batchCount?: number;
  hardwareProfile?: HardwareProfile | null;
  traffic?: PublicLoadTelemetry | null;
}

export function validateClientCloudRestrictions(input: ClientRestrictionCheckInput): string | null {
  const traffic = input.traffic ?? _latestTraffic;
  const isConstrained =
    traffic?.constrained === true ||
    (!traffic && Boolean(input.hardwareProfile && input.hardwareProfile.memoryGB <= 1.5));

  if (!isConstrained) return null;

  const maxUploadMB = traffic?.restrictions?.maxUploadMB ?? 150;
  const maxUploadBytes = maxUploadMB * 1024 * 1024;

  if (input.files && input.files.length > 0) {
    const localFiles = input.files.filter((f) => !isGDriveVirtualFile(f));
    const totalLocalBytes = localFiles.reduce((sum, f) => sum + (f.size || 0), 0);
    if (totalLocalBytes > maxUploadBytes) {
      const actualMB = Math.round(totalLocalBytes / (1024 * 1024));
      return `Selected upload (${actualMB} MB) exceeds the ${maxUploadMB} MB cloud container cap. Trim the clip, use lossless Remux / Browser GPU mode, or run Celestial Media Hub locally for multi-GB processing.`;
    }
  }

  if (input.kind === 'gif' && typeof input.durationSec === 'number' && input.durationSec > (traffic?.restrictions?.maxGifSec ?? 30)) {
    const maxGifSec = traffic?.restrictions?.maxGifSec ?? 30;
    return `GIF duration (${Math.round(input.durationSec)}s) exceeds the ${maxGifSec}s cloud limit. Trim the clip first or export as MP4/WebM.`;
  }

  if (input.kind === 'videoEncode' && typeof input.durationSec === 'number' && input.durationSec > (traffic?.restrictions?.maxVideoEncodeMin ?? 20) * 60) {
    const maxMin = traffic?.restrictions?.maxVideoEncodeMin ?? 20;
    return `Video duration (${Math.round(input.durationSec / 60)} min) exceeds the ${maxMin} min cloud encode limit. Use lossless Remux or run locally with GPU acceleration.`;
  }

  if (input.kind === 'youtube' && typeof input.batchCount === 'number' && input.batchCount > (traffic?.restrictions?.maxBatchUrls ?? 10)) {
    const maxUrls = traffic?.restrictions?.maxBatchUrls ?? 10;
    return `Batch count (${input.batchCount} links) exceeds the ${maxUrls}-item cloud limit per job. Split the queue or run locally.`;
  }

  if (input.kind === 'spotify' && typeof input.batchCount === 'number' && input.batchCount > (traffic?.restrictions?.maxSpotifyTracks ?? 25)) {
    const maxTracks = traffic?.restrictions?.maxSpotifyTracks ?? 25;
    return `Spotify selection (${input.batchCount} tracks) exceeds the ${maxTracks}-track cloud limit per job. Select fewer tracks or run locally.`;
  }

  return null;
}

// ── Zero-RAM Pre-Upload Virtual Waiting Room Client ───────────────────────────

export interface AcquireTicketOptions {
  lane: 'fast' | 'heavy';
  payloadBytes?: number;
  kind?: 'youtube' | 'spotify' | 'videoEncode' | 'gif';
  durationSec?: number;
  batchCount?: number;
  format?: string;
  quality?: string;
  hardwareProfile?: HardwareProfile | null;
  signal?: AbortSignal;
  onQueueUpdate?: (info: { position: number; estimatedWaitSec: number; traffic?: PublicLoadTelemetry }) => void;
}

interface TicketApiResponse {
  ok?: boolean;
  error?: string;
  code?: string;
  ticket?: {
    ticketId: string;
    status: 'queued' | 'granted' | 'expired' | 'cancelled' | 'redeemed';
    position: number;
    estimatedWaitSec: number;
  };
  traffic?: PublicLoadTelemetry;
}

function createAbortError(): Error {
  const err = new Error('Upload waiting room request aborted');
  err.name = 'AbortError';
  return err;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function cancelClientAdmissionTicket(ticketId: string): Promise<void> {
  if (!ticketId) return;
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';
  try {
    await authenticatedFetch(`${apiBase}/api/system/admission?ticketId=${encodeURIComponent(ticketId)}`, {
      method: 'DELETE',
    });
  } catch {
    // Best-effort ticket release
  }
}

/**
 * Extracts a human-readable diagnostic message from API JSON, RFC 9457 problem+json,
 * or HTML proxy error responses (e.g. Render/Cloudflare 413/502/503/504).
 */
export async function extractUploadErrorMessage(res: Response, fallback: string): Promise<string> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    rawText = '';
  }

  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        return parsed.error.trim();
      }
      if (typeof parsed.detail === 'string' && parsed.detail.trim().length > 0) {
        return parsed.detail.trim();
      }
      if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
        return parsed.message.trim();
      }
      if (typeof parsed.title === 'string' && parsed.title.trim().length > 0) {
        return `${parsed.title.trim()} (HTTP ${res.status})`;
      }
    } catch {
      // Non-JSON response (e.g., HTML error page from Render/Cloudflare proxy)
    }
  }

  if (res.status === 413) {
    return 'Upload rejected (HTTP 413 Payload Too Large). Keep single uploads under 150 MB on the cloud node or run locally.';
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return `Cloud server ran out of memory or timed out on this media (HTTP ${res.status}). Try 720p resolution, H.264, or Ultrafast preset, or run Celestial Media Hub locally.`;
  }
  if (res.status === 429) {
    return 'Rate limit reached (HTTP 429). Please wait a few seconds and retry.';
  }
  if (res.status === 401 || res.status === 403) {
    return `Session expired or request blocked (HTTP ${res.status}). Refresh the page and try again.`;
  }
  return res.status ? `${fallback} (HTTP ${res.status})` : fallback;
}

export async function acquireClientUploadTicket(opts: AcquireTicketOptions): Promise<string | null> {
  const forceInTest = Boolean((globalThis as Record<string, unknown>).__FORCE_CLIENT_ADMISSION_IN_TEST);
  if (isTestEnv() && !forceInTest) {
    return null;
  }

  const traffic = _latestTraffic;
  const isDefinitelyUnconstrained =
    traffic?.constrained === false ||
    (!traffic && Boolean(opts.hardwareProfile && opts.hardwareProfile.memoryGB > 2));
  if (isDefinitelyUnconstrained && !forceInTest) {
    return null;
  }

  if (opts.signal?.aborted) {
    throw createAbortError();
  }

  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';
  const res = await authenticatedFetch(`${apiBase}/api/system/admission`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lane: opts.lane,
      payloadBytes: opts.payloadBytes ?? 0,
      kind: opts.kind,
      durationSec: opts.durationSec,
      batchCount: opts.batchCount,
      format: opts.format,
      quality: opts.quality,
    }),
    signal: opts.signal,
  });

  const data = (await res.json().catch(() => ({}))) as TicketApiResponse;
  if (data.traffic) {
    _latestTraffic = data.traffic;
    notifySubscribers();
  }

  if (!res.ok) {
    if (res.status === 404 || res.status === 405) {
      return null;
    }
    throw new ClientAdmissionError(
      data.error || 'Server refused admission ticket.',
      res.status,
      data.code
    );
  }

  if (!data.ticket?.ticketId) {
    return null;
  }

  const ticketId = data.ticket.ticketId;
  if (data.ticket.status === 'granted') {
    return ticketId;
  }

  const onAbort = () => {
    void cancelClientAdmissionTicket(ticketId);
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    let position = data.ticket.position;
    let estimatedWaitSec = data.ticket.estimatedWaitSec;
    opts.onQueueUpdate?.({ position, estimatedWaitSec, traffic: data.traffic });

    while (true) {
      if (opts.signal?.aborted) {
        throw createAbortError();
      }
      const delayMs = position <= 2 ? 1500 : position <= 8 ? 2500 : 3500;
      await sleepWithAbort(delayMs, opts.signal);

      const pollRes = await authenticatedFetch(
        `${apiBase}/api/system/admission?ticketId=${encodeURIComponent(ticketId)}`,
        {
          method: 'GET',
          cache: 'no-store',
          signal: opts.signal,
        }
      );
      const pollData = (await pollRes.json().catch(() => ({}))) as TicketApiResponse;
      if (pollData.traffic) {
        _latestTraffic = pollData.traffic;
        notifySubscribers();
      }

      if (pollRes.status === 404) {
        throw new ClientAdmissionError('Waiting room ticket expired. Please retry.', 409, 'TICKET_EXPIRED');
      }
      if (!pollRes.ok) {
        continue;
      }

      if (pollData.ticket?.status === 'granted') {
        return ticketId;
      }
      if (pollData.ticket?.status === 'cancelled' || pollData.ticket?.status === 'expired') {
        throw new ClientAdmissionError('Waiting room ticket ended before upload began.', 409, 'TICKET_EXPIRED');
      }

      if (pollData.ticket) {
        position = pollData.ticket.position;
        estimatedWaitSec = pollData.ticket.estimatedWaitSec;
        opts.onQueueUpdate?.({ position, estimatedWaitSec, traffic: pollData.traffic });
      }
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
