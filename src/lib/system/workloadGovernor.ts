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

export function readMemoryTelemetry(): MemoryTelemetry {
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
    if (now >= cachedCgCur.expiresAt) {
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

export type WorkloadLane = 'fast' | 'heavy';

export interface GovernorTelemetry {
  activeHeavy: number;
  activeFast: number;
  queuedFast: number;
  queuedHeavy: number;
  maxQueue: number;
}

interface GovernorWaiter {
  lane: WorkloadLane;
  grant: () => void;
}

interface GovernorState {
  activeHeavy: number;
  activeFast: number;
  fastQueue: GovernorWaiter[];
  heavyQueue: GovernorWaiter[];
  fastStreak: number;
}

const GOVERNOR_KEY = Symbol.for('celestial.workloadGovernorV2');

function getGovernorState(): GovernorState {
  const g = globalThis as Record<symbol, GovernorState | undefined>;
  // eslint-disable-next-line security/detect-object-injection
  if (!g[GOVERNOR_KEY]) {
    // eslint-disable-next-line security/detect-object-injection
    g[GOVERNOR_KEY] = {
      activeHeavy: 0,
      activeFast: 0,
      fastQueue: [],
      heavyQueue: [],
      fastStreak: 0,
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

export function getGovernorTelemetry(): GovernorTelemetry {
  const telemetry = readMemoryTelemetry();
  const state = getGovernorState();
  return {
    activeHeavy: state.activeHeavy,
    activeFast: state.activeFast,
    queuedFast: state.fastQueue.length,
    queuedHeavy: state.heavyQueue.length,
    maxQueue: telemetry.constrained ? 128 : 256,
  };
}

function canRunLane(
  state: GovernorState,
  lane: WorkloadLane,
  constrained: boolean,
  usageRatio: number
): boolean {
  if (constrained) {
    if (lane === 'heavy') {
      return state.activeHeavy < 1 && state.activeFast === 0;
    }
    return (
      (state.activeFast < 2 && state.activeHeavy === 0) ||
      (state.activeFast < 1 && state.activeHeavy === 1 && usageRatio < 0.78)
    );
  }

  const totalMemGB = os.totalmem() / (1024 * 1024 * 1024);
  const maxHeavy = totalMemGB >= 24 ? 4 : totalMemGB >= 12 ? 3 : 2;
  const maxFast = maxHeavy * 2;
  return lane === 'heavy' ? state.activeHeavy < maxHeavy : state.activeFast < maxFast;
}

function drainQueues(): void {
  const state = getGovernorState();
  const telemetry = readMemoryTelemetry();

  while (state.fastQueue.length > 0 || state.heavyQueue.length > 0) {
    const fastReady = state.fastQueue.length > 0 && canRunLane(state, 'fast', telemetry.constrained, telemetry.usageRatio);
    const heavyReady = state.heavyQueue.length > 0 && canRunLane(state, 'heavy', telemetry.constrained, telemetry.usageRatio);

    if (fastReady && !(state.fastStreak >= 3 && heavyReady)) {
      const waiter = state.fastQueue.shift();
      if (waiter) {
        state.fastStreak += 1;
        waiter.grant();
        continue;
      }
    }

    if (heavyReady) {
      const waiter = state.heavyQueue.shift();
      if (waiter) {
        state.fastStreak = 0;
        waiter.grant();
        continue;
      }
    }

    break;
  }
}

export async function acquireWorkloadSlot(
  signal?: AbortSignal,
  timeoutMs: number = 180_000,
  lane: WorkloadLane = 'heavy'
): Promise<() => void> {
  if (process.env.VITEST && !(globalThis as Record<string, unknown>).__FORCE_WORKLOAD_GOVERNOR_IN_TEST) {
    return () => {};
  }

  const telemetry = readMemoryTelemetry();
  if (telemetry.constrained) {
    sweepEstimateCacheIfNeeded(2 * 60 * 1000, 32 * 1024 * 1024);
    enforceScratchDiskQuota();
    if (telemetry.usageRatio > 0.94) {
      throw new WorkloadLimitError(
        'Cloud server is currently at memory capacity processing another task. Please wait 30 seconds and retry, or run Celestial Media Hub locally.',
        { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
      );
    }
  }

  const maxQueue = telemetry.constrained ? 128 : 256;
  const state = getGovernorState();

  const makeRelease = (assignedLane: WorkloadLane): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (assignedLane === 'heavy') {
        state.activeHeavy = Math.max(0, state.activeHeavy - 1);
      } else {
        state.activeFast = Math.max(0, state.activeFast - 1);
      }
      drainQueues();
    };
  };

  if (signal?.aborted) {
    throw new Error('Request aborted before acquiring workload slot');
  }

  if (canRunLane(state, lane, telemetry.constrained, telemetry.usageRatio)) {
    if (lane === 'heavy') state.activeHeavy += 1;
    else state.activeFast += 1;
    return makeRelease(lane);
  }

  if (state.fastQueue.length + state.heavyQueue.length >= maxQueue) {
    throw new WorkloadLimitError(
      'Cloud server queue is temporarily full (128 active/queued tasks). Please wait a moment and retry.',
      { status: 503, safeCode: 'SERVER_BUSY_LOW_MEMORY' }
    );
  }

  const targetQueue = lane === 'fast' ? state.fastQueue : state.heavyQueue;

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
      lane,
      grant: () => {
        if (settled) {
          drainQueues();
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (lane === 'heavy') state.activeHeavy += 1;
        else state.activeFast += 1;
        resolve(makeRelease(lane));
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
  });
}
