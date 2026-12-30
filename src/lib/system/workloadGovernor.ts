import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from './env';

export interface MemoryTelemetry {
  constrained: boolean;
  limitBytes: number;
  usedBytes: number;
  usageRatio: number;
  rssMB: number;
  limitMB: number;
}

export class WorkloadLimitError extends Error {
  status: number;
  safeCode: string;
  userMessage: string;

  constructor(
    userMessage: string,
    opts?: { status?: number; safeCode?: string }
  ) {
    super(`[SAFE:${opts?.safeCode ?? 'WORKLOAD_EXCEEDS_CLOUD_LIMIT'}] ${userMessage}`);
    this.name = 'WorkloadLimitError';
    this.status = opts?.status ?? 413;
    this.safeCode = opts?.safeCode ?? 'WORKLOAD_EXCEEDS_CLOUD_LIMIT';
    this.userMessage = userMessage;
  }
}

function safeReadFile(filePath: string): string | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function parseCgroupMem(raw: string | null, hostMem: number): number | null {
  if (!raw || raw === 'max') return null;
  const val = Number.parseInt(raw, 10);
  if (!Number.isFinite(val) || val <= 0 || val >= hostMem || val >= 1e15) return null;
  return val;
}

function parseCgroupCpuCores(hostCores: number): number | null {
  const cpuMax = safeReadFile('/sys/fs/cgroup/cpu.max');
  if (cpuMax) {
    const [q, p] = cpuMax.split(/\s+/);
    if (q && p && q !== 'max') {
      const quota = Number.parseInt(q, 10);
      const period = Number.parseInt(p, 10);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        return Math.min(hostCores, Math.max(0.1, quota / period));
      }
    }
  }
  const q1 = safeReadFile('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
  const p1 = safeReadFile('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
  if (q1 && p1) {
    const quota = Number.parseInt(q1, 10);
    const period = Number.parseInt(p1, 10);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.min(hostCores, Math.max(0.1, quota / period));
    }
  }
  return null;
}

let cachedCgroupStatic: {
  limitBytes: number;
  cgroupLowCpu: boolean;
} | null = null;
let cachedCgCur: { value: number | null; expiresAt: number } = { value: null, expiresAt: 0 };

export function readMemoryTelemetry(forceFresh: boolean = false): MemoryTelemetry {
  const mockTelemetry = (globalThis as Record<string, unknown>).__MOCK_MEMORY_TELEMETRY_FOR_TEST as MemoryTelemetry | undefined;
  if (mockTelemetry && typeof mockTelemetry === 'object') {
    return mockTelemetry;
  }

  const hostMem = os.totalmem();
  const hostCores = Math.max(1, (os.cpus() || []).length);
  const rssBytes = process.memoryUsage().rss;
  const rssMB = Math.round(rssBytes / (1024 * 1024));

  let limitBytes = hostMem;
  let usedBytes = rssBytes;
  let cgroupLowCpu = false;

  if (os.platform() === 'linux') {
    if (!cachedCgroupStatic) {
      const cgLimit =
        parseCgroupMem(safeReadFile('/sys/fs/cgroup/memory.max'), hostMem) ??
        parseCgroupMem(safeReadFile('/sys/fs/cgroup/memory/memory.limit_in_bytes'), hostMem);
      const cgCores = parseCgroupCpuCores(hostCores);
      cachedCgroupStatic = {
        limitBytes: cgLimit !== null ? cgLimit : hostMem,
        cgroupLowCpu: cgCores !== null && cgCores < 2,
      };
    }

    limitBytes = cachedCgroupStatic.limitBytes;
    cgroupLowCpu = cachedCgroupStatic.cgroupLowCpu;

    const now = Date.now();
    if (forceFresh || now >= cachedCgCur.expiresAt) {
      const cgCurRaw =
        safeReadFile('/sys/fs/cgroup/memory.current') ??
        safeReadFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
      const parsed = cgCurRaw ? Number.parseInt(cgCurRaw, 10) : NaN;
      cachedCgCur = {
        value: Number.isFinite(parsed) && parsed >= 0 ? parsed : null,
        expiresAt: now + 1000,
      };
    }
    if (cachedCgCur.value !== null) {
      usedBytes = Math.max(rssBytes, cachedCgCur.value);
    }
  }

  const constrained =
    process.env.RENDER === 'true' ||
    limitBytes <= 1.5 * 1024 * 1024 * 1024 ||
    cgroupLowCpu;

  const limitMB = Math.max(1, Math.round(limitBytes / (1024 * 1024)));
  const usageRatio = limitBytes > 0 ? Math.min(1, usedBytes / limitBytes) : 0;

  return {
    constrained,
    limitBytes,
    usedBytes,
    usageRatio,
    rssMB,
    limitMB,
  };
}

export function sweepEstimateCacheIfNeeded(
  maxAgeMs: number = 10 * 60 * 1000,
  maxTotalBytes?: number
): number {
  const cacheDir = path.resolve(env.TEMP_DIR, 'estimate-cache');
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(cacheDir)) return 0;

  let removed = 0;
  try {
    const now = Date.now();
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const entries = fs.readdirSync(cacheDir);
    const remaining: Array<{ fullPath: string; size: number; mtimeMs: number }> = [];

    for (const name of entries) {
      const fullPath = path.join(cacheDir, name);
      if (!fullPath.startsWith(cacheDir + path.sep)) continue;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          fs.unlinkSync(fullPath);
          removed += 1;
        } else {
          remaining.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore individual file errors
      }
    }

    if (typeof maxTotalBytes === 'number' && maxTotalBytes >= 0) {
      let totalSize = remaining.reduce((acc, item) => acc + item.size, 0);
      if (totalSize > maxTotalBytes) {
        remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of remaining) {
          if (totalSize <= maxTotalBytes) break;
          try {
            // eslint-disable-next-line security/detect-non-literal-fs-filename
            fs.unlinkSync(item.fullPath);
            totalSize -= item.size;
            removed += 1;
          } catch {
            // Ignore unlink error
          }
        }
      }
    }
  } catch {
    // Ignore sweep errors
  }
  return removed;
}

export function assertRequestSizeAllowed(
  req: Request,
  maxConstrainedMB: number = 150
): void {
  const telemetry = readMemoryTelemetry();
  if (!telemetry.constrained) return;

  const rawLen = req.headers?.get?.('content-length');
  if (!rawLen) return;
  const contentLength = Number.parseInt(rawLen, 10);
  if (!Number.isFinite(contentLength) || contentLength <= 0) return;

  const limitBytes = maxConstrainedMB * 1024 * 1024;
  if (contentLength > limitBytes) {
    const actualMB = Math.round(contentLength / (1024 * 1024));
    throw new WorkloadLimitError(
      `Upload (${actualMB} MB) exceeds the ${maxConstrainedMB} MB cloud container limit (${telemetry.limitMB} MB RAM). Run Celestial Media Hub locally for unrestricted multi-GB media processing.`,
      { status: 413, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
    );
  }
}

export interface CloudMediaCapabilityOptions {
  kind: 'youtube' | 'spotify' | 'videoEncode' | 'gif';
  batchCount?: number;
  durationSec?: number;
  format?: string;
  quality?: string;
  isLive?: boolean;
  forceCheck?: boolean;
}

export function assertCloudMediaCapability(opts: CloudMediaCapabilityOptions): void {
  if (process.env.VITEST && !opts.forceCheck) return;

  const telemetry = readMemoryTelemetry();
  const isConstrained = telemetry.constrained || Boolean(opts.forceCheck && process.env.RENDER === 'true');

  if (opts.kind === 'gif' && typeof opts.durationSec === 'number' && opts.durationSec > 0) {
    const maxGifSec = isConstrained ? 30 : 120;
    if (opts.durationSec > maxGifSec) {
      throw new WorkloadLimitError(
        `GIF duration (${Math.round(opts.durationSec)}s) exceeds the ${maxGifSec}s limit for palette-optimized GIF rendering. Trim the clip first or export as MP4/WebM.`,
        { status: 400, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
      );
    }
  }

  if (!isConstrained) return;

  if (opts.kind === 'youtube') {
    if (opts.isLive) {
      throw new WorkloadLimitError(
        'Active live streams cannot be downloaded directly until the stream finishes.',
        { status: 400, safeCode: 'LIVESTREAM_UNSUPPORTED' }
      );
    }
    if (typeof opts.batchCount === 'number' && opts.batchCount > 10) {
      throw new WorkloadLimitError(
        `Batch/playlist count (${opts.batchCount}) exceeds the cloud limit of 10 items per job. Run Celestial Media Hub locally for larger batches.`,
        { status: 400, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
      );
    }
    if (typeof opts.durationSec === 'number' && opts.durationSec > 0) {
      const fmt = (opts.format || 'mp4').toLowerCase();
      const q = (opts.quality || '').toLowerCase();
      let maxSec = 2700;
      let label = '45 min MP4';
      if (fmt === 'mp4' && q === '1080p') {
        maxSec = 1800;
        label = '30 min 1080p MP4';
      } else if (fmt === 'mp3' || fmt === 'm4a') {
        maxSec = 9000;
        label = '2.5 hr audio';
      } else if (fmt === 'wav') {
        maxSec = 1500;
        label = '25 min lossless WAV';
      }
      if (opts.durationSec > maxSec) {
        const mins = Math.round(opts.durationSec / 60);
        throw new WorkloadLimitError(
          `Video duration (${mins} min) exceeds the ${label} cloud container limit. Try audio-only (M4A/MP3), lower resolution, or run Celestial Media Hub locally.`,
          { status: 413, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
        );
      }
    }
  }

  if (opts.kind === 'spotify' && typeof opts.batchCount === 'number' && opts.batchCount > 25) {
    throw new WorkloadLimitError(
      `Spotify queue (${opts.batchCount} tracks) exceeds the cloud limit of 25 tracks per job. Select fewer tracks or run Celestial Media Hub locally.`,
      { status: 400, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
    );
  }

  if (opts.kind === 'videoEncode' && typeof opts.durationSec === 'number' && opts.durationSec > 1200) {
    const mins = Math.round(opts.durationSec / 60);
    throw new WorkloadLimitError(
      `Video duration (${mins} min) exceeds the 20 min cloud container encode limit. Use lossless Remux or run Celestial Media Hub locally with GPU acceleration.`,
      { status: 413, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
    );
  }
}

export const MAX_CONSTRAINED_UPLOAD_MB = 150;
export const CONSTRAINED_SCRATCH_BUDGET_BYTES = 210 * 1024 * 1024;
const ADMISSION_LEASE_TTL_MS = 60_000;
const ADMISSION_QUEUE_HEARTBEAT_TTL_MS = 25_000;
const MAX_TICKETS_PER_USER = 8;

export type WorkloadLane = 'fast' | 'heavy';

export interface GovernorTelemetry {
  activeHeavy: number;
  activeFast: number;
  queuedFast: number;
  queuedHeavy: number;
  maxQueue: number;
}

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

export type AdmissionTicketStatus = 'queued' | 'granted' | 'expired' | 'cancelled' | 'redeemed';

export interface AdmissionTicketSnapshot {
  ticketId: string;
  status: AdmissionTicketStatus;
  lane: WorkloadLane;
  position: number;
  estimatedWaitSec: number;
  leaseExpiresAt: number | null;
  createdAt: number;
}

export interface AdmissionRequestOptions {
  userId: string;
  lane: WorkloadLane;
  payloadBytes?: number;
  kind?: CloudMediaCapabilityOptions['kind'];
  durationSec?: number;
  batchCount?: number;
  format?: string;
  quality?: string;
  forceConstrainedCheck?: boolean;
}

interface GovernorWaiter {
  id: string;
  lane: WorkloadLane;
  scratchBytes: number;
  enqueuedAt: number;
  isAlive?: () => boolean;
  grant: (release: (recordDuration?: boolean) => void) => void;
}

interface AdmissionTicketRecord {
  id: string;
  userId: string;
  lane: WorkloadLane;
  scratchBytes: number;
  status: AdmissionTicketStatus;
  createdAt: number;
  heartbeatExpiresAt: number;
  leaseExpiresAt: number | null;
  waiter: GovernorWaiter | null;
  releaseFn: ((recordDuration?: boolean) => void) | null;
}

interface GovernorState {
  activeHeavy: number;
  activeFast: number;
  reservedScratchBytes: number;
  avgFastMs: number;
  avgHeavyMs: number;
  activeFastStartedAt: number[];
  activeHeavyStartedAt: number[];
  fastQueue: GovernorWaiter[];
  heavyQueue: GovernorWaiter[];
  fastStreak: number;
  tickets: Map<string, AdmissionTicketRecord>;
  ticketSeq: number;
}

const GOVERNOR_KEY = Symbol.for('celestial.workloadGovernorV3');

function getGovernorState(): GovernorState {
  const g = globalThis as Record<symbol, GovernorState | undefined>;
  // eslint-disable-next-line security/detect-object-injection
  if (!g[GOVERNOR_KEY]) {
    // eslint-disable-next-line security/detect-object-injection
    g[GOVERNOR_KEY] = {
      activeHeavy: 0,
      activeFast: 0,
      reservedScratchBytes: 0,
      avgFastMs: 2500,
      avgHeavyMs: 18_000,
      activeFastStartedAt: [],
      activeHeavyStartedAt: [],
      fastQueue: [],
      heavyQueue: [],
      fastStreak: 0,
      tickets: new Map(),
      ticketSeq: 0,
    };
  }
  // eslint-disable-next-line security/detect-object-injection
  return g[GOVERNOR_KEY]!;
}

function getDirTotalSizeAndMtime(dirPath: string): { sizeBytes: number; mtimeMs: number } {
  let sizeBytes = 0;
  let mtimeMs = 0;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const st = fs.statSync(dirPath);
    mtimeMs = st.mtimeMs;
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          const fst = fs.statSync(full);
          sizeBytes += fst.size;
          if (fst.mtimeMs > mtimeMs) mtimeMs = fst.mtimeMs;
        } catch {
          // Ignore individual stat errors
        }
      }
    }
  } catch {
    // Ignore directory read errors
  }
  return { sizeBytes, mtimeMs };
}

/**
 * Enforces an LRU byte and age quota on inactive job directories inside TEMP_DIR
 * so RAM-backed /tmp tmpfs on 512 MB containers never triggers Linux OOM (Exit 137).
 */
export function enforceScratchDiskQuota(
  maxInactiveBytes: number = 140 * 1024 * 1024,
  maxInactiveAgeMs: number = 3 * 60 * 1000
): number {
  const baseDir = path.resolve(env.TEMP_DIR);
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(baseDir)) return 0;

  const activeJobs = (globalThis as Record<symbol, Set<string> | undefined>)[Symbol.for('celestial.activeJobDirs')];
  const ownerMap = (globalThis as unknown as Record<string, Map<string, unknown> | undefined>).__jobOwnerMap;
  const now = Date.now();
  let removed = 0;

  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    const inactive: Array<{ name: string; fullPath: string; sizeBytes: number; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'estimate-cache') continue;
      if (activeJobs?.has(entry.name)) continue;

      const fullPath = path.resolve(baseDir, entry.name);
      if (!fullPath.startsWith(baseDir + path.sep)) continue;

      const stats = getDirTotalSizeAndMtime(fullPath);
      if (now - stats.mtimeMs > maxInactiveAgeMs) {
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
          ownerMap?.delete(entry.name);
          removed += 1;
        } catch {
          // Ignore individual rm errors
        }
      } else {
        inactive.push({ name: entry.name, fullPath, sizeBytes: stats.sizeBytes, mtimeMs: stats.mtimeMs });
      }
    }

    let totalBytes = inactive.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (totalBytes > maxInactiveBytes) {
      const targetBytes = Math.min(maxInactiveBytes, 90 * 1024 * 1024);
      inactive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of inactive) {
        if (totalBytes <= targetBytes) break;
        try {
          fs.rmSync(item.fullPath, { recursive: true, force: true });
          ownerMap?.delete(item.name);
          totalBytes -= item.sizeBytes;
          removed += 1;
        } catch {
          // Ignore individual rm errors
        }
      }
    }
  } catch {
    // Ignore top-level errors
  }

  return removed;
}

function getConcurrencyCaps(constrained: boolean): { heavyConcurrency: number; fastConcurrency: number } {
  if (constrained) {
    return { heavyConcurrency: 1, fastConcurrency: 2 };
  }
  const totalMemGB = os.totalmem() / (1024 * 1024 * 1024);
  const maxHeavy = totalMemGB >= 24 ? 4 : totalMemGB >= 12 ? 3 : 2;
  return { heavyConcurrency: maxHeavy, fastConcurrency: maxHeavy * 2 };
}

function isForcedConstrainedTest(): boolean {
  return Boolean((globalThis as Record<string, unknown>).__FORCE_CONSTRAINED_GOVERNOR_IN_TEST);
}

function getEffectiveConstrained(telemetry: MemoryTelemetry): boolean {
  return telemetry.constrained || isForcedConstrainedTest();
}

function canRunLane(
  state: GovernorState,
  lane: WorkloadLane,
  constrained: boolean,
  usageRatio: number,
  requiredScratchBytes: number = 0
): boolean {
  if (constrained && requiredScratchBytes > 0) {
    const isCompletelyIdle =
      state.activeHeavy === 0 && state.activeFast === 0 && state.reservedScratchBytes === 0;
    if (!isCompletelyIdle && state.reservedScratchBytes + requiredScratchBytes > CONSTRAINED_SCRATCH_BUDGET_BYTES) {
      return false;
    }
  }

  if (constrained) {
    if (lane === 'heavy') {
      return state.activeHeavy < 1 && state.activeFast === 0;
    }
    return (
      (state.activeFast < 2 && state.activeHeavy === 0) ||
      (state.activeFast < 1 && state.activeHeavy === 1 && usageRatio < 0.78)
    );
  }

  const { heavyConcurrency, fastConcurrency } = getConcurrencyCaps(false);
  return lane === 'heavy' ? state.activeHeavy < heavyConcurrency : state.activeFast < fastConcurrency;
}

function allocateActiveSlot(
  state: GovernorState,
  lane: WorkloadLane,
  scratchBytes: number
): (recordDuration?: boolean) => void {
  const safeScratch = Math.max(0, scratchBytes);
  const startedAt = Date.now();
  if (lane === 'heavy') {
    state.activeHeavy += 1;
    state.activeHeavyStartedAt.push(startedAt);
  } else {
    state.activeFast += 1;
    state.activeFastStartedAt.push(startedAt);
  }
  state.reservedScratchBytes += safeScratch;

  let released = false;
  return (recordDuration: boolean = true) => {
    if (released) return;
    released = true;
    const elapsedMs = Date.now() - startedAt;

    if (lane === 'heavy') {
      state.activeHeavy = Math.max(0, state.activeHeavy - 1);
      const idx = state.activeHeavyStartedAt.indexOf(startedAt);
      if (idx !== -1) state.activeHeavyStartedAt.splice(idx, 1);
      if (recordDuration && elapsedMs >= 50) {
        state.avgHeavyMs = Math.min(240_000, Math.max(3000, Math.round(state.avgHeavyMs * 0.7 + elapsedMs * 0.3)));
      }
    } else {
      state.activeFast = Math.max(0, state.activeFast - 1);
      const idx = state.activeFastStartedAt.indexOf(startedAt);
      if (idx !== -1) state.activeFastStartedAt.splice(idx, 1);
      if (recordDuration && elapsedMs >= 50) {
        state.avgFastMs = Math.min(60_000, Math.max(800, Math.round(state.avgFastMs * 0.7 + elapsedMs * 0.3)));
      }
    }
    state.reservedScratchBytes = Math.max(0, state.reservedScratchBytes - safeScratch);
    drainQueues();
  };
}

function sweepExpiredTicketsInternal(state: GovernorState, now: number = Date.now()): void {
  const expiredGrantedReleases: Array<(recordDuration?: boolean) => void> = [];

  state.tickets.forEach((ticket, id) => {
    if (ticket.status === 'queued' && now > ticket.heartbeatExpiresAt) {
      ticket.status = 'expired';
      if (ticket.waiter) {
        const q = ticket.lane === 'fast' ? state.fastQueue : state.heavyQueue;
        const idx = q.indexOf(ticket.waiter);
        if (idx !== -1) q.splice(idx, 1);
        ticket.waiter = null;
      }
      state.tickets.delete(id);
    } else if (ticket.status === 'granted' && ticket.leaseExpiresAt !== null && now > ticket.leaseExpiresAt) {
      ticket.status = 'expired';
      const rel = ticket.releaseFn;
      ticket.releaseFn = null;
      state.tickets.delete(id);
      if (rel) expiredGrantedReleases.push(rel);
    }
  });

  state.fastQueue = state.fastQueue.filter((w) => (w.isAlive ? w.isAlive() : true));
  state.heavyQueue = state.heavyQueue.filter((w) => (w.isAlive ? w.isAlive() : true));

  for (const rel of expiredGrantedReleases) {
    rel(false);
  }
}

let isDraining = false;

function drainQueues(): void {
  if (isDraining) return;
  isDraining = true;
  try {
    const state = getGovernorState();
    const telemetry = readMemoryTelemetry();
    const constrained = getEffectiveConstrained(telemetry);
    sweepExpiredTicketsInternal(state);

    while (state.fastQueue.length > 0 || state.heavyQueue.length > 0) {
      const nextFast = state.fastQueue.at(0);
      const nextHeavy = state.heavyQueue.at(0);

      const fastReady =
        Boolean(nextFast) &&
        canRunLane(state, 'fast', constrained, telemetry.usageRatio, nextFast?.scratchBytes ?? 0);
      const heavyReady =
        Boolean(nextHeavy) &&
        canRunLane(state, 'heavy', constrained, telemetry.usageRatio, nextHeavy?.scratchBytes ?? 0);

      if (fastReady && !(state.fastStreak >= 3 && heavyReady)) {
        const waiter = state.fastQueue.shift();
        if (waiter) {
          state.fastStreak += 1;
          const release = allocateActiveSlot(state, 'fast', waiter.scratchBytes);
          waiter.grant(release);
          continue;
        }
      }

      if (heavyReady) {
        const waiter = state.heavyQueue.shift();
        if (waiter) {
          state.fastStreak = 0;
          const release = allocateActiveSlot(state, 'heavy', waiter.scratchBytes);
          waiter.grant(release);
          continue;
        }
      }

      break;
    }
  } finally {
    isDraining = false;
  }
}

function estimateWaitForPositionSec(
  state: GovernorState,
  telemetry: MemoryTelemetry,
  lane: WorkloadLane,
  position1Indexed: number
): number {
  if (position1Indexed <= 0) return 0;
  const now = Date.now();
  const constrained = getEffectiveConstrained(telemetry);

  const oldestHeavy = state.activeHeavyStartedAt.at(0);
  const remainingHeavyMs =
    state.activeHeavy > 0 && typeof oldestHeavy === 'number'
      ? Math.max(1500, state.avgHeavyMs - (now - oldestHeavy))
      : 0;

  const oldestFast = state.activeFastStartedAt.at(0);
  const remainingFastMs =
    state.activeFast > 0 && typeof oldestFast === 'number'
      ? Math.max(1000, state.avgFastMs - (now - oldestFast))
      : 0;

  let totalMs = 0;
  if (lane === 'heavy') {
    totalMs = remainingHeavyMs + (state.activeHeavy === 0 ? remainingFastMs : 0) + (position1Indexed - 1) * state.avgHeavyMs;
  } else {
    totalMs = remainingFastMs + (position1Indexed - 1) * state.avgFastMs;
    if (state.activeHeavy > 0 && constrained && telemetry.usageRatio >= 0.78) {
      totalMs += remainingHeavyMs;
    }
  }
  return Math.max(2, Math.ceil(totalMs / 1000));
}

function getTicketQueuePosition(state: GovernorState, ticket: AdmissionTicketRecord): number {
  if (ticket.status !== 'queued' || !ticket.waiter) return 0;
  const q = ticket.lane === 'fast' ? state.fastQueue : state.heavyQueue;
  const idx = q.indexOf(ticket.waiter);
  return idx === -1 ? 0 : idx + 1;
}

function toTicketSnapshot(
  state: GovernorState,
  telemetry: MemoryTelemetry,
  ticket: AdmissionTicketRecord
): AdmissionTicketSnapshot {
  const position = getTicketQueuePosition(state, ticket);
  const estimatedWaitSec =
    ticket.status === 'queued'
      ? estimateWaitForPositionSec(state, telemetry, ticket.lane, position)
      : 0;
  return {
    ticketId: ticket.id,
    status: ticket.status,
    lane: ticket.lane,
    position,
    estimatedWaitSec,
    leaseExpiresAt: ticket.leaseExpiresAt,
    createdAt: ticket.createdAt,
  };
}

export function getGovernorTelemetry(): GovernorTelemetry {
  const telemetry = readMemoryTelemetry();
  const constrained = getEffectiveConstrained(telemetry);
  const state = getGovernorState();
  return {
    activeHeavy: state.activeHeavy,
    activeFast: state.activeFast,
    queuedFast: state.fastQueue.length,
    queuedHeavy: state.heavyQueue.length,
    maxQueue: constrained ? 128 : 256,
  };
}

export function getPublicLoadAndRestrictions(): PublicLoadTelemetry {
  const telemetry = readMemoryTelemetry();
  const constrained = getEffectiveConstrained(telemetry);
  const state = getGovernorState();
  sweepExpiredTicketsInternal(state);

  const { heavyConcurrency, fastConcurrency } = getConcurrencyCaps(constrained);
  const activeTotal = state.activeHeavy + state.activeFast;
  const queuedTotal = state.fastQueue.length + state.heavyQueue.length;
  const maxQueue = constrained ? 128 : 256;
  const memoryPercent = Math.min(100, Math.round(telemetry.usageRatio * 100));

  let loadLevel: PublicLoadTelemetry['loadLevel'] = 'idle';
  if ((constrained && telemetry.usageRatio >= 0.8) || queuedTotal >= 4) {
    loadLevel = 'high';
  } else if (queuedTotal > 0 || (constrained && state.activeHeavy >= 1)) {
    loadLevel = 'busy';
  } else if (activeTotal > 0) {
    loadLevel = 'normal';
  }

  const nextFastPos = state.fastQueue.length + (canRunLane(state, 'fast', constrained, telemetry.usageRatio, 0) ? 0 : 1);
  const nextHeavyPos = state.heavyQueue.length + (canRunLane(state, 'heavy', constrained, telemetry.usageRatio, 0) ? 0 : 1);

  return {
    constrained,
    loadLevel,
    memoryMB: telemetry.rssMB,
    memoryLimitMB: telemetry.limitMB,
    memoryPercent,
    activeHeavy: state.activeHeavy,
    activeFast: state.activeFast,
    activeTotal,
    queuedFast: state.fastQueue.length,
    queuedHeavy: state.heavyQueue.length,
    queuedTotal,
    maxQueue,
    reservedScratchMB: Math.round(state.reservedScratchBytes / (1024 * 1024)),
    estimatedWaitFastSec: estimateWaitForPositionSec(state, telemetry, 'fast', nextFastPos),
    estimatedWaitHeavySec: estimateWaitForPositionSec(state, telemetry, 'heavy', nextHeavyPos),
    restrictions: {
      maxUploadMB: constrained ? MAX_CONSTRAINED_UPLOAD_MB : 5000,
      maxVideoEncodeMin: constrained ? 20 : 240,
      maxYoutubeMp4Min: constrained ? 45 : 360,
      maxYoutube1080pMin: constrained ? 30 : 240,
      maxYoutubeAudioMin: constrained ? 150 : 600,
      maxYoutubeWavMin: constrained ? 25 : 180,
      maxSpotifyTracks: constrained ? 25 : 500,
      maxBatchUrls: constrained ? 10 : 100,
      maxGifSec: constrained ? 30 : 120,
      heavyConcurrency,
      fastConcurrency,
    },
    browserOffloadCapabilities: [
      'Photo WebP/JPEG/PNG Compression & Conversion',
      'Lossless WAV Audio Trim & Merge',
      'Pre-Sliced Audio Trim Uploads',
    ],
  };
}

export function requestAdmissionTicket(opts: AdmissionRequestOptions): AdmissionTicketSnapshot {
  const telemetry = readMemoryTelemetry();
  const isConstrained = getEffectiveConstrained(telemetry) || Boolean(opts.forceConstrainedCheck);
  const payloadBytes = Math.max(0, Math.round(opts.payloadBytes ?? 0));

  if (isConstrained && payloadBytes > MAX_CONSTRAINED_UPLOAD_MB * 1024 * 1024) {
    const actualMB = Math.round(payloadBytes / (1024 * 1024));
    throw new WorkloadLimitError(
      `Upload (${actualMB} MB) exceeds the ${MAX_CONSTRAINED_UPLOAD_MB} MB cloud container limit (${telemetry.limitMB} MB RAM). Trim the file, use browser offload where available, or run Celestial Media Hub locally.`,
      { status: 413, safeCode: 'WORKLOAD_EXCEEDS_CLOUD_LIMIT' }
    );
  }

  if (opts.kind) {
    assertCloudMediaCapability({
      kind: opts.kind,
      batchCount: opts.batchCount,
      durationSec: opts.durationSec,
      format: opts.format,
      quality: opts.quality,
      forceCheck: isConstrained,
    });
  }

  const state = getGovernorState();
  sweepExpiredTicketsInternal(state);

  let userActiveTickets = 0;
  state.tickets.forEach((t) => {
    if (t.userId === opts.userId && (t.status === 'queued' || t.status === 'granted')) {
      userActiveTickets += 1;
    }
  });
  if (userActiveTickets >= MAX_TICKETS_PER_USER) {
    throw new WorkloadLimitError(
      `You already have ${MAX_TICKETS_PER_USER} active or queued tasks in the waiting room. Wait for current tasks to finish or cancel one first.`,
      { status: 429, safeCode: 'TOO_MANY_QUEUED_JOBS' }
    );
  }

  if (isConstrained && !process.env.VITEST) {
    sweepEstimateCacheIfNeeded(2 * 60 * 1000, 32 * 1024 * 1024);
    enforceScratchDiskQuota();
  }

  if (isConstrained && telemetry.usageRatio > 0.94 && state.activeHeavy === 0 && state.activeFast === 0) {
    throw new WorkloadLimitError(
      'Cloud server is currently at memory capacity. Please wait 30 seconds and retry, or run Celestial Media Hub locally.',
      { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
    );
  }

  const maxQueue = isConstrained ? 128 : 256;
  const now = Date.now();
  state.ticketSeq += 1;
  const ticketId = `tkt_${now.toString(36)}_${state.ticketSeq.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const targetQueue = opts.lane === 'fast' ? state.fastQueue : state.heavyQueue;

  if (
    targetQueue.length === 0 &&
    canRunLane(state, opts.lane, isConstrained, telemetry.usageRatio, payloadBytes)
  ) {
    const release = allocateActiveSlot(state, opts.lane, payloadBytes);
    const ticket: AdmissionTicketRecord = {
      id: ticketId,
      userId: opts.userId,
      lane: opts.lane,
      scratchBytes: payloadBytes,
      status: 'granted',
      createdAt: now,
      heartbeatExpiresAt: now + ADMISSION_LEASE_TTL_MS,
      leaseExpiresAt: now + ADMISSION_LEASE_TTL_MS,
      waiter: null,
      releaseFn: release,
    };
    state.tickets.set(ticketId, ticket);
    return toTicketSnapshot(state, telemetry, ticket);
  }

  if (state.fastQueue.length + state.heavyQueue.length >= maxQueue) {
    throw new WorkloadLimitError(
      `Cloud server queue is temporarily full (${maxQueue} active/queued tasks). Please wait a moment and retry.`,
      { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
    );
  }

  const ticket: AdmissionTicketRecord = {
    id: ticketId,
    userId: opts.userId,
    lane: opts.lane,
    scratchBytes: payloadBytes,
    status: 'queued',
    createdAt: now,
    heartbeatExpiresAt: now + ADMISSION_QUEUE_HEARTBEAT_TTL_MS,
    leaseExpiresAt: null,
    waiter: null,
    releaseFn: null,
  };

  const waiter: GovernorWaiter = {
    id: ticketId,
    lane: opts.lane,
    scratchBytes: payloadBytes,
    enqueuedAt: now,
    isAlive: () => ticket.status === 'queued' && Date.now() <= ticket.heartbeatExpiresAt,
    grant: (release) => {
      if (ticket.status !== 'queued') {
        release(false);
        return;
      }
      ticket.status = 'granted';
      ticket.waiter = null;
      ticket.releaseFn = release;
      ticket.leaseExpiresAt = Date.now() + ADMISSION_LEASE_TTL_MS;
    },
  };

  ticket.waiter = waiter;
  state.tickets.set(ticketId, ticket);
  targetQueue.push(waiter);
  return toTicketSnapshot(state, telemetry, ticket);
}

export function pollAdmissionTicket(ticketId: string, userId: string): AdmissionTicketSnapshot | null {
  const state = getGovernorState();
  const ticket = state.tickets.get(ticketId);
  if (!ticket || ticket.userId !== userId) return null;

  const now = Date.now();
  if (ticket.status === 'queued' && now <= ticket.heartbeatExpiresAt) {
    ticket.heartbeatExpiresAt = now + ADMISSION_QUEUE_HEARTBEAT_TTL_MS;
  }
  drainQueues();

  if (!state.tickets.has(ticketId)) return null;
  return toTicketSnapshot(state, readMemoryTelemetry(), ticket);
}

export function cancelAdmissionTicket(ticketId: string, userId: string): boolean {
  const state = getGovernorState();
  const ticket = state.tickets.get(ticketId);
  if (!ticket || ticket.userId !== userId) return false;

  if (ticket.status === 'queued') {
    ticket.status = 'cancelled';
    if (ticket.waiter) {
      const q = ticket.lane === 'fast' ? state.fastQueue : state.heavyQueue;
      const idx = q.indexOf(ticket.waiter);
      if (idx !== -1) q.splice(idx, 1);
      ticket.waiter = null;
    }
    state.tickets.delete(ticketId);
    drainQueues();
    return true;
  }

  if (ticket.status === 'granted') {
    ticket.status = 'cancelled';
    const rel = ticket.releaseFn;
    ticket.releaseFn = null;
    state.tickets.delete(ticketId);
    rel?.(false);
    return true;
  }

  state.tickets.delete(ticketId);
  return false;
}

export function redeemAdmissionTicket(
  req: Request,
  userId: string
): (() => void) | null {
  const ticketId = req.headers?.get?.('x-admission-ticket')?.trim();
  if (!ticketId) return null;

  const state = getGovernorState();
  sweepExpiredTicketsInternal(state);

  const ticket = state.tickets.get(ticketId);
  if (!ticket || ticket.userId !== userId || ticket.status !== 'granted') {
    return null;
  }

  ticket.status = 'redeemed';
  const rel = ticket.releaseFn;
  ticket.releaseFn = null;
  ticket.leaseExpiresAt = null;
  state.tickets.delete(ticketId);
  if (!rel) return null;
  return () => rel(true);
}

export async function acquirePreBodyWorkloadSlot(opts: {
  req: Request;
  userId: string;
  lane: WorkloadLane;
  timeoutMs?: number;
}): Promise<(() => void) | null> {
  const redeemed = redeemAdmissionTicket(opts.req, opts.userId);
  if (redeemed) return redeemed;

  if (process.env.VITEST && !(globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST) {
    return null;
  }

  const telemetry = readMemoryTelemetry();
  if (!getEffectiveConstrained(telemetry)) {
    return null;
  }

  const rawLen = opts.req.headers?.get?.('content-length');
  const parsedLen = rawLen ? Number.parseInt(rawLen, 10) : 0;
  const scratchBytes = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : 0;

  return acquireWorkloadSlot(opts.req.signal, opts.timeoutMs ?? 180_000, opts.lane, scratchBytes);
}

export async function acquireWorkloadSlot(
  signal?: AbortSignal,
  timeoutMs: number = 180_000,
  lane: WorkloadLane = 'heavy',
  scratchBytes: number = 0,
  onQueued?: (info: { position: number; estimatedWaitSec: number }) => void
): Promise<() => void> {
  if (process.env.VITEST && !(globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST) {
    return () => {};
  }

  const telemetry = readMemoryTelemetry();
  const constrained = getEffectiveConstrained(telemetry);
  const state = getGovernorState();

  if (constrained) {
    if (!process.env.VITEST) {
      sweepEstimateCacheIfNeeded(2 * 60 * 1000, 32 * 1024 * 1024);
      enforceScratchDiskQuota();
    }
    if (telemetry.usageRatio > 0.94 && state.activeHeavy === 0 && state.activeFast === 0) {
      throw new WorkloadLimitError(
        'Cloud server is currently at memory capacity processing another task. Please wait 30 seconds and retry, or run Celestial Media Hub locally.',
        { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
      );
    }
  }

  const maxQueue = constrained ? 128 : 256;

  if (signal?.aborted) {
    throw new Error('Request aborted before acquiring workload slot');
  }

  const targetQueue = lane === 'fast' ? state.fastQueue : state.heavyQueue;
  if (
    targetQueue.length === 0 &&
    canRunLane(state, lane, constrained, telemetry.usageRatio, scratchBytes)
  ) {
    const release = allocateActiveSlot(state, lane, scratchBytes);
    return () => release(true);
  }

  if (state.fastQueue.length + state.heavyQueue.length >= maxQueue) {
    throw new WorkloadLimitError(
      `Cloud server queue is temporarily full (${maxQueue} active/queued tasks). Please wait a moment and retry.`,
      { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
    );
  }

  return new Promise<() => void>((resolve, reject) => {
    let settled = false;

    const removeFromQueue = () => {
      const idx = targetQueue.indexOf(waiter);
      if (idx !== -1) targetQueue.splice(idx, 1);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeFromQueue();
      reject(new Error('Request aborted while waiting for workload slot'));
    };

    const waiter: GovernorWaiter = {
      id: `slot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      lane,
      scratchBytes,
      enqueuedAt: Date.now(),
      grant: (release) => {
        if (settled) {
          release(false);
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(() => release(true));
      },
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      removeFromQueue();
      reject(
        new WorkloadLimitError(
          'Timed out waiting for an available processing slot. Please try again shortly.',
          { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
        )
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
    targetQueue.push(waiter);

    if (onQueued) {
      const pos = targetQueue.length;
      const estimatedWaitSec = estimateWaitForPositionSec(state, telemetry, lane, pos);
      try {
        onQueued({ position: pos, estimatedWaitSec });
      } catch {
        // Ignore SSE emit errors while queued
      }
    }
  });
}

export function __resetWorkloadGovernorForTests(): void {
  const g = globalThis as Record<symbol, GovernorState | undefined>;
  // eslint-disable-next-line security/detect-object-injection
  delete g[GOVERNOR_KEY];
}
