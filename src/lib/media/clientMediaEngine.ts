'use client';

import { isGDriveVirtualFile } from '../utils/gdriveClient';

const BROWSER_IMAGE_INPUT_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp']);
const BROWSER_IMAGE_OUTPUT_MIME = new Map<string, { mime: string; ext: string }>([
  ['webp', { mime: 'image/webp', ext: 'webp' }],
  ['jpeg', { mime: 'image/jpeg', ext: 'jpg' }],
  ['jpg', { mime: 'image/jpeg', ext: 'jpg' }],
  ['png', { mime: 'image/png', ext: 'png' }],
]);

export function isBrowserMediaOffloadAvailable(): boolean {
  if (typeof process !== 'undefined' && process.env?.VITEST) return false;
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof createImageBitmap === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

function getFileExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function getFileStem(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

export function canOffloadImagesInBrowser(files: File[], targetFormat: string): boolean {
  if (!isBrowserMediaOffloadAvailable() || files.length === 0) return false;
  if (!BROWSER_IMAGE_OUTPUT_MIME.has(targetFormat.toLowerCase())) return false;
  const MAX_SINGLE_BYTES = 40 * 1024 * 1024;
  return files.every((f) => {
    if (isGDriveVirtualFile(f)) return false;
    if (f.size <= 0 || f.size > MAX_SINGLE_BYTES) return false;
    return BROWSER_IMAGE_INPUT_EXTS.has(getFileExt(f.name));
  });
}

// ── Minimal Stored (Uncompressed) PKZIP 2.0 Builder for Multi-Image Blobs ─────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.set([c >>> 0], i);
  }
  return table;
})();

function crc32Bytes(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    const byteVal = data.at(i) ?? 0;
    const tableVal = CRC32_TABLE.at((crc ^ byteVal) & 0xff) ?? 0;
    crc = tableVal ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBlob(entries: Array<{ filename: string; data: Uint8Array }>): Blob {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.filename);
    const data = entry.data;
    const crc = crc32Bytes(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.byteLength + data.byteLength;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd] as BlobPart[], { type: 'application/zip' });
}

export async function processImagesInBrowser(
  files: File[],
  opts: {
    targetFormat: string;
    quality?: number;
    maxDimension?: string;
    prefix?: string;
    onProgress?: (pct: number) => void;
  }
): Promise<{
  primaryUrl: string;
  primaryFilename: string;
  generatedFiles: Array<{ name: string; downloadUrl: string; size: number }>;
}> {
  const spec = BROWSER_IMAGE_OUTPUT_MIME.get(opts.targetFormat.toLowerCase());
  if (!spec) throw new Error(`Unsupported browser image format: ${opts.targetFormat}`);

  const quality = Math.min(1, Math.max(0.1, (opts.quality ?? 85) / 100));
  const maxDim =
    opts.maxDimension && opts.maxDimension !== 'original' && /^\d+$/.test(opts.maxDimension)
      ? Number.parseInt(opts.maxDimension, 10)
      : 0;
  const prefix = opts.prefix || 'celestial';

  const results: Array<{ filename: string; url: string; size: number; bytes: Uint8Array }> = new Array(files.length);
  let completed = 0;
  let nextIdx = 0;
  const workers = Math.min(4, files.length);

  const worker = async () => {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      const file = files.at(idx)!;
      const bitmap = await createImageBitmap(file);
      try {
        let w = bitmap.width;
        let h = bitmap.height;
        if (maxDim > 0 && Math.max(w, h) > maxDim) {
          const scale = maxDim / Math.max(w, h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        }

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');
        if (spec.mime === 'image/jpeg') {
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(bitmap, 0, 0, w, h);

        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob((b) => resolve(b), spec.mime, spec.mime === 'image/png' ? undefined : quality)
        );
        if (!blob || blob.type !== spec.mime) {
          throw new Error(`Browser does not support encoding ${spec.mime}`);
        }

        const bytes = new Uint8Array(await blob.arrayBuffer());
        const filename = `${prefix}_${getFileStem(file.name)}${files.length > 1 ? `_${idx + 1}` : ''}.${spec.ext}`;
        const url = URL.createObjectURL(blob);
        results.splice(idx, 1, { filename, url, size: blob.size, bytes });
      } finally {
        bitmap.close?.();
      }
      completed += 1;
      opts.onProgress?.(Math.round((completed / files.length) * 100));
    }
  };

  await Promise.all(Array.from({ length: workers }, () => worker()));

  const generatedFiles = results.map((r) => ({ name: r.filename, downloadUrl: r.url, size: r.size }));
  if (results.length === 1) {
    return {
      primaryUrl: results[0].url,
      primaryFilename: results[0].filename,
      generatedFiles,
    };
  }

  const zipBlob = buildZipBlob(results.map((r) => ({ filename: r.filename, data: r.bytes })));
  return {
    primaryUrl: URL.createObjectURL(zipBlob),
    primaryFilename: `${prefix}_images.zip`,
    generatedFiles,
  };
}

// ── Browser-Native Lossless WAV Trim & Merge via Web Audio API ────────────────

export function canOffloadWavTrimInBrowser(files: File[], outputFormat: string): boolean {
  if (!isBrowserMediaOffloadAvailable() || files.length === 0) return false;
  if (outputFormat.toLowerCase() !== 'wav') return false;
  if (typeof AudioContext === 'undefined' || typeof OfflineAudioContext === 'undefined') return false;
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes <= 0 || totalBytes > 80 * 1024 * 1024) return false;
  return files.every((f) => !isGDriveVirtualFile(f));
}

function encodeAudioBufferToWavBlob(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const sampleRate = buffer.sampleRate;
  const length = buffer.length;
  const blockAlign = numChannels * 2;
  const dataSize = length * blockAlign;
  const wavBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(wavBuffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels.at(c)?.at(i) ?? 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([wavBuffer], { type: 'audio/wav' });
}

export async function processWavTrimOrMergeInBrowser(
  files: File[],
  opts: {
    mode: 'trim' | 'merge';
    startTime?: number;
    endTime?: number;
    fadeIn?: number;
    fadeOut?: number;
    crossfade?: number;
  }
): Promise<{ url: string; filename: string; size: number }> {
  const audioCtx = new AudioContext();
  try {
    const decoded: AudioBuffer[] = [];
    for (const f of files) {
      const buf = await f.arrayBuffer();
      decoded.push(await audioCtx.decodeAudioData(buf.slice(0)));
    }

    const sampleRate = decoded[0].sampleRate;
    const channels = Math.min(2, Math.max(1, decoded[0].numberOfChannels));

    if (opts.mode === 'trim') {
      const src = decoded[0];
      const start = Math.max(0, opts.startTime ?? 0);
      const end = opts.endTime && opts.endTime > start ? Math.min(src.duration, opts.endTime) : src.duration;
      const clipDur = Math.max(0.05, end - start);
      const frameCount = Math.max(1, Math.round(clipDur * sampleRate));

      const offline = new OfflineAudioContext(channels, frameCount, sampleRate);
      const source = offline.createBufferSource();
      source.buffer = src;
      const gain = offline.createGain();
      gain.gain.setValueAtTime(1, 0);

      const fadeIn = Math.max(0, Math.min(clipDur / 2, opts.fadeIn ?? 0));
      const fadeOut = Math.max(0, Math.min(clipDur / 2, opts.fadeOut ?? 0));
      if (fadeIn > 0) {
        gain.gain.setValueAtTime(0, 0);
        gain.gain.linearRampToValueAtTime(1, fadeIn);
      }
      if (fadeOut > 0) {
        gain.gain.setValueAtTime(1, Math.max(0, clipDur - fadeOut));
        gain.gain.linearRampToValueAtTime(0, clipDur);
      }

      source.connect(gain);
      gain.connect(offline.destination);
      source.start(0, start, clipDur);
      const rendered = await offline.startRendering();
      const wavBlob = encodeAudioBufferToWavBlob(rendered);
      return {
        url: URL.createObjectURL(wavBlob),
        filename: `trimmed_${getFileStem(files[0].name)}.wav`,
        size: wavBlob.size,
      };
    }

    const cf = Math.max(0, opts.crossfade ?? 0);
    let totalDur = 0;
    const starts: number[] = [];
    for (let i = 0; i < decoded.length; i++) {
      const d = decoded.at(i)!.duration;
      if (i === 0) {
        starts.push(0);
        totalDur = d;
      } else {
        const overlap = Math.min(cf, d / 2, totalDur / 2);
        const startAt = Math.max(0, totalDur - overlap);
        starts.push(startAt);
        totalDur = startAt + d;
      }
    }

    const frameCount = Math.max(1, Math.round(totalDur * sampleRate));
    const offline = new OfflineAudioContext(channels, frameCount, sampleRate);
    for (let i = 0; i < decoded.length; i++) {
      const buf = decoded.at(i)!;
      const startAt = starts.at(i) ?? 0;
      const source = offline.createBufferSource();
      source.buffer = buf;
      source.connect(offline.destination);
      source.start(startAt);
    }

    const rendered = await offline.startRendering();
    const wavBlob = encodeAudioBufferToWavBlob(rendered);
    return {
      url: URL.createObjectURL(wavBlob),
      filename: 'merged_audio.wav',
      size: wavBlob.size,
    };
  } finally {
    await audioCtx.close().catch(() => {});
  }
}

/**
 * Slices and fades a trimmed window from a large local audio file inside the browser
 * before uploading for server-side MP3/AAC/FLAC/OGG encoding. Returns null if the
 * slice would not strictly reduce upload bytes by at least 25%.
 */
export async function tryPreSliceAudioForUpload(
  file: File,
  opts: {
    startTime: number;
    endTime: number;
    fadeIn?: number;
    fadeOut?: number;
  }
): Promise<{ file: File; duration: number; savedBytes: number } | null> {
  if (!isBrowserMediaOffloadAvailable() || isGDriveVirtualFile(file)) return null;
  if (typeof AudioContext === 'undefined' || typeof OfflineAudioContext === 'undefined') return null;

  const MIN_FILE_BYTES = 8 * 1024 * 1024;
  const MAX_FILE_BYTES = 60 * 1024 * 1024;
  if (file.size < MIN_FILE_BYTES || file.size > MAX_FILE_BYTES) return null;

  const clipDur = opts.endTime - opts.startTime;
  if (!Number.isFinite(clipDur) || clipDur <= 0.2 || clipDur > 180) return null;

  const audioCtx = new AudioContext();
  try {
    const rawBuf = await file.arrayBuffer();
    const decoded = await audioCtx.decodeAudioData(rawBuf.slice(0));
    const start = Math.max(0, Math.min(decoded.duration - 0.1, opts.startTime));
    const end = Math.max(start + 0.1, Math.min(decoded.duration, opts.endTime));
    const actualDur = end - start;
    if (actualDur >= decoded.duration * 0.85) return null;

    const sampleRate = Math.min(decoded.sampleRate, 44100);
    const channels = Math.min(2, Math.max(1, decoded.numberOfChannels));
    const frameCount = Math.max(1, Math.round(actualDur * sampleRate));

    const offline = new OfflineAudioContext(channels, frameCount, sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    const gain = offline.createGain();
    gain.gain.setValueAtTime(1, 0);

    const fadeIn = Math.max(0, Math.min(actualDur / 2, opts.fadeIn ?? 0));
    const fadeOut = Math.max(0, Math.min(actualDur / 2, opts.fadeOut ?? 0));
    if (fadeIn > 0) {
      gain.gain.setValueAtTime(0, 0);
      gain.gain.linearRampToValueAtTime(1, fadeIn);
    }
    if (fadeOut > 0) {
      gain.gain.setValueAtTime(1, Math.max(0, actualDur - fadeOut));
      gain.gain.linearRampToValueAtTime(0, actualDur);
    }

    source.connect(gain);
    gain.connect(offline.destination);
    source.start(0, start, actualDur);

    const rendered = await offline.startRendering();
    const wavBlob = encodeAudioBufferToWavBlob(rendered);
    if (wavBlob.size >= file.size * 0.75) return null;

    const slicedFile = new File([wavBlob], `presliced_${getFileStem(file.name)}.wav`, {
      type: 'audio/wav',
      lastModified: Date.now(),
    });
    return {
      file: slicedFile,
      duration: actualDur,
      savedBytes: file.size - wavBlob.size,
    };
  } catch {
    return null;
  } finally {
    await audioCtx.close().catch(() => {});
  }
}
