import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../../../lib/system/env';
import { cleanupJobDir } from '../../../lib/system/temp';
import { verifyAuth, verifyJobOwnership, unregisterJobOwner } from '../../../lib/security/auth';
import { sanitizeError } from '../../../lib/security/errors';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const session = verifyAuth(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const jobId = searchParams.get('jobId');
  const file = searchParams.get('file');

  if (!jobId || !file) {
    return NextResponse.json({ error: 'Missing jobId or file' }, { status: 400 });
  }

  // BOLA Guard: Ensure request caller owns the job resource
  if (!verifyJobOwnership(jobId, session)) {
    return NextResponse.json(
      { error: 'Forbidden', message: 'You do not have permission to access this job' },
      { status: 403 }
    );
  }

  // Prevent directory traversal using path.basename & containment checks
  const safeFile = path.basename(file.replace(/\\/g, '/'));
  const safeJobId = path.basename(jobId.replace(/\\/g, '/'));

  if (
    file.includes('\\') || file.includes('/') || file.includes('..') ||
    jobId.includes('\\') || jobId.includes('/') || jobId.includes('..') ||
    safeFile !== file || safeJobId !== jobId || !safeFile || !safeJobId
  ) {
    return NextResponse.json({ error: 'Invalid filename or jobId' }, { status: 400 });
  }

  const tempBaseDir = path.resolve(env.TEMP_DIR);
  const masterDir = path.resolve(tempBaseDir, safeJobId);
  const filePath = path.resolve(masterDir, safeFile);

  if (!masterDir.startsWith(tempBaseDir + path.sep)) {
    return NextResponse.json({ error: 'Invalid jobId' }, { status: 400 });
  }

  if (!filePath.startsWith(masterDir + path.sep)) {
    return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
  }

  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(filePath)) {
    return NextResponse.json({ error: 'File not found or expired' }, { status: 404 });
  }

  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const stats = fs.statSync(filePath);
  const keepAlive = searchParams.get('keep') === '1';

  if (keepAlive) {
    try {
      const now = new Date();
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      fs.utimesSync(masterDir, now, now);
    } catch {}
  }

  // Parse optional HTTP Range header for resumable downloads & Safari/iOS media compatibility
  const rangeHeader = req.headers.get('range');
  let start = 0;
  let end = stats.size > 0 ? stats.size - 1 : 0;
  let isPartial = false;

  if (rangeHeader && stats.size > 0) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (match) {
      const rawStart = match[1];
      const rawEnd = match[2];
      if (rawStart === '' && rawEnd !== '') {
        const suffixLen = Number.parseInt(rawEnd, 10);
        if (Number.isFinite(suffixLen) && suffixLen > 0) {
          start = Math.max(0, stats.size - suffixLen);
          end = stats.size - 1;
          isPartial = true;
        }
      } else {
        const parsedStart = rawStart ? Number.parseInt(rawStart, 10) : 0;
        const parsedEnd = rawEnd ? Number.parseInt(rawEnd, 10) : stats.size - 1;
        if (
          Number.isFinite(parsedStart) &&
          Number.isFinite(parsedEnd) &&
          parsedStart >= 0 &&
          parsedStart < stats.size &&
          parsedEnd >= parsedStart
        ) {
          start = parsedStart;
          end = Math.min(parsedEnd, stats.size - 1);
          isPartial = true;
        } else {
          return new NextResponse(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${stats.size}` },
          });
        }
      }
    }
  }

  // Create stream
  const fileStream = isPartial
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    ? fs.createReadStream(filePath, { start, end })
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    : fs.createReadStream(filePath);
  
  const CLEANUP_TIMERS_KEY = Symbol.for('celestial.downloadCleanupTimers');
  const getCleanupTimers = (): Map<string, NodeJS.Timeout> => {
    const g = globalThis as Record<symbol, Map<string, NodeJS.Timeout> | undefined>;
    // eslint-disable-next-line security/detect-object-injection
    if (!g[CLEANUP_TIMERS_KEY]) {
      // eslint-disable-next-line security/detect-object-injection
      g[CLEANUP_TIMERS_KEY] = new Map<string, NodeJS.Timeout>();
    }
    // eslint-disable-next-line security/detect-object-injection
    return g[CLEANUP_TIMERS_KEY]!;
  };

  let cleanupScheduled = false;
  const scheduleCleanup = () => {
    if (cleanupScheduled) return;
    cleanupScheduled = true;

    if (keepAlive) {
      const timers = getCleanupTimers();
      const existing = timers.get(jobId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        timers.delete(jobId);
        cleanupJobDir(jobId);
        unregisterJobOwner(jobId);
      }, 10 * 60 * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      timers.set(jobId, timer);
      return;
    }

    setTimeout(() => {
      cleanupJobDir(jobId);
      unregisterJobOwner(jobId);
    }, 1000);
  };

  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  // Wrap standard Node.js ReadStream in Web ReadableStream with backpressure flow control
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      fileStream.on('data', (chunk) => {
        const u8 = new Uint8Array(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
        try {
          controller.enqueue(u8);
        } catch {
          if (typeof fileStream.destroy === 'function') {
            fileStream.destroy();
          }
          return;
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          if (typeof fileStream.pause === 'function') {
            fileStream.pause();
          }
        }
      });
      fileStream.on('end', () => {
        try {
          controller.close();
        } catch {}
        scheduleCleanup();
      });
      fileStream.on('close', () => {
        try {
          controller.close();
        } catch {}
        scheduleCleanup();
      });
      fileStream.on('error', (error) => {
        try {
          controller.error(error);
        } catch {}
        scheduleCleanup();
      });
    },
    pull() {
      if (typeof fileStream.isPaused === 'function' && fileStream.isPaused()) {
        fileStream.resume();
      } else if (typeof fileStream.resume === 'function') {
        fileStream.resume();
      }
    },
    cancel() {
      if (typeof fileStream.destroy === 'function') {
        fileStream.destroy();
      }
      scheduleCleanup();
    }
  });

  const handleAbort = () => {
    if (typeof fileStream.destroy === 'function') {
      fileStream.destroy();
    }
    if (streamController) {
      try {
        streamController.close();
      } catch {}
    }
    scheduleCleanup();
  };

  if (req.signal) {
    if (req.signal.aborted) {
      handleAbort();
    } else {
      req.signal.addEventListener('abort', handleAbort, { once: true });
    }
  }

  const contentLength = isPartial ? end - start + 1 : stats.size;
  const responseHeaders: Record<string, string> = {
    // RFC 6266: use filename* with percent-encoding to prevent header injection
    'Content-Disposition': `attachment; filename="${safeFile.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(safeFile)}`,
    'Content-Length': contentLength.toString(),
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
  };
  if (isPartial) {
    responseHeaders['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
  }

  return new NextResponse(stream, {
    status: isPartial ? 206 : 200,
    headers: responseHeaders,
  });
}
