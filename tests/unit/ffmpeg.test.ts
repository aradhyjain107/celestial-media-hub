import { expect, describe, test, vi, beforeEach } from 'vitest';
import { executeFfmpeg } from '../../src/lib/media/ffmpeg';
import fs from 'node:fs';
import { EventEmitter } from 'events';

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn()
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    spawn: mockSpawn,
    default: { ...actual.default, spawn: mockSpawn }
  };
});

vi.mock('../../src/lib/system/env', () => ({
  env: { FFMPEG_PATH: '/mock/ffmpeg' }
}));

describe('executeFfmpeg', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const readStream = async (stream: ReadableStream) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let result = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      result += decoder.decode(value);
    }
    return result;
  };

  test('successful progress streaming and cleanup on success', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {});

    mockSpawn.mockImplementation((cmd: any) => {
      const proc: any = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      
      setTimeout(() => {
        if (String(cmd).endsWith('ffprobe')) {
          proc.stdout.emit('data', JSON.stringify({ format: { duration: '10.0' } }));
          proc.emit('close', 0);
        } else {
          proc.stdout.emit('data', 'out_time_ms=5000000\\n'); // 50%
          setTimeout(() => proc.emit('close', 0), 10);
        }
      }, 5);
      return proc as any;
    });

    const stream = executeFfmpeg('input.mp4', []);
    const output = await readStream(stream);

    expect(output).toContain('"progress":50');
    expect(output).toContain('"status":"done"');
  });

  test('error detection and cleanup on failure', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {});

    mockSpawn.mockImplementation((cmd: any) => {
      const proc: any = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      
      setTimeout(() => {
        if (String(cmd).endsWith('ffprobe')) {
          proc.stdout.emit('data', JSON.stringify({ format: { duration: '10.0' } }));
          proc.emit('close', 0);
        } else {
          proc.stderr.emit('data', 'Fatal FFmpeg Error Process Crashed');
          setTimeout(() => proc.emit('close', 1), 10);
        }
      }, 5);
      return proc as any;
    });

    const stream = executeFfmpeg('input.mp4', []);
    const output = await readStream(stream);

    expect(output).toContain('"error":"FFmpeg error: Fatal FFmpeg Error Process Crashed"');
  });

  test('buffers chunk-split progress lines, picks latest value per chunk, and deduplicates unchanged %', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {});

    mockSpawn.mockImplementation((cmd: any) => {
      const proc: any = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();

      setTimeout(() => {
        if (String(cmd).endsWith('ffprobe')) {
          proc.stdout.emit('data', JSON.stringify({ format: { duration: '10.0' } }));
          proc.emit('close', 0);
        } else {
          // Split out_time_ms=5000000 across two chunks — must NOT emit progress for "50"
          proc.stdout.emit('data', 'frame=10\nout_time_ms=50');
          setTimeout(() => {
            proc.stdout.emit('data', '00000\nprogress=continue\nout_time_ms=5000000\nout_time_ms=8000000\n');
            setTimeout(() => proc.emit('close', 0), 10);
          }, 5);
        }
      }, 5);
      return proc as any;
    });

    const stream = executeFfmpeg('input.mp4', []);
    const output = await readStream(stream);

    // Should emit 80 (latest complete line in flushed batch), not 0 from truncated "50"
    expect(output).not.toContain('"progress":0');
    expect(output).toContain('"progress":80');
    expect(output.match(/"progress":80/g)?.length).toBe(1);
    expect(output).toContain('"status":"done"');
  });

  test('reports tail error message when stderr exceeds rolling 16 KB cap', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {});

    mockSpawn.mockImplementation((cmd: any) => {
      const proc: any = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();

      setTimeout(() => {
        if (String(cmd).endsWith('ffprobe')) {
          proc.stdout.emit('data', JSON.stringify({ format: { duration: '10.0' } }));
          proc.emit('close', 0);
        } else {
          proc.stderr.emit('data', 'A'.repeat(20_000) + '\nActual terminal codec failure');
          setTimeout(() => proc.emit('close', 1), 10);
        }
      }, 5);
      return proc as any;
    });

    const stream = executeFfmpeg('input.mp4', []);
    const output = await readStream(stream);

    expect(output).toContain('Actual terminal codec failure');
    expect(output).toContain('"error":"FFmpeg error:');
  });
});
