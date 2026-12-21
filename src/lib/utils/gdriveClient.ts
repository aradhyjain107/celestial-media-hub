export type GDriveWorkload = 'videoEncode' | 'videoRemux' | 'audio' | 'photo';

export interface GDriveResolvedMeta {
  fileId: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  sourceUrl: string;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  isConstrainedContainer: boolean;
  tierLabel: string;
  limitsMB: Record<GDriveWorkload, number>;
}

export interface GDriveVirtualFile extends File {
  isGDrive: true;
  gdriveUrl: string;
  gdriveMeta: GDriveResolvedMeta;
}

export function createGDriveVirtualFile(meta: GDriveResolvedMeta): GDriveVirtualFile {
  const file = new File([], meta.filename, {
    type: meta.mimeType || 'video/mp4',
  }) as GDriveVirtualFile;

  Object.defineProperty(file, 'size', {
    value: meta.sizeBytes,
    configurable: true,
  });

  file.isGDrive = true;
  file.gdriveUrl = meta.sourceUrl;
  file.gdriveMeta = meta;
  return file;
}

export function isGDriveVirtualFile(file: unknown): file is GDriveVirtualFile {
  return Boolean(
    file &&
      typeof file === 'object' &&
      (file as GDriveVirtualFile).isGDrive === true &&
      typeof (file as GDriveVirtualFile).gdriveUrl === 'string'
  );
}

export function appendFilesAndGDriveToFormData(
  formData: FormData,
  files: File[],
  fileField = 'files'
): void {
  for (const f of files) {
    if (isGDriveVirtualFile(f)) {
      formData.append(
        'gdriveUrls',
        JSON.stringify({
          url: f.gdriveUrl,
          filename: f.name,
          size: f.size,
          mimetype: f.type,
        })
      );
    } else {
      formData.append(fileField, f);
    }
  }
}

function getLimitMB(meta: GDriveResolvedMeta, workload: GDriveWorkload): number {
  switch (workload) {
    case 'videoEncode':
      return meta.limitsMB.videoEncode;
    case 'videoRemux':
      return meta.limitsMB.videoRemux;
    case 'audio':
      return meta.limitsMB.audio;
    case 'photo':
      return meta.limitsMB.photo;
  }
}

function formatMBLabel(mb: number): string {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB`;
  }
  return `${mb} MB`;
}

function formatBytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function getWorkloadLabel(workload: GDriveWorkload): string {
  switch (workload) {
    case 'videoEncode':
      return 'video encoding/compression';
    case 'videoRemux':
      return 'lossless video remuxing/muting';
    case 'audio':
      return 'audio extraction/trimming';
    case 'photo':
      return 'image processing';
  }
}

export function checkClientGDriveLimits(
  files: File[],
  workload: GDriveWorkload
): string | null {
  for (const f of files) {
    if (!isGDriveVirtualFile(f)) continue;
    const limitMB = getLimitMB(f.gdriveMeta, workload);
    if (f.size > limitMB * 1024 * 1024) {
      const actualLabel = formatBytesLabel(f.size);
      const limitLabel = formatMBLabel(limitMB);
      const workloadLabel = getWorkloadLabel(workload);
      const advice = f.gdriveMeta.isConstrainedContainer
        ? 'Switch to Audio extraction (up to 2 GB) or Lossless Remux (up to 500 MB), or clone and run Celestial Media Hub locally for 15 GB–50 GB zero-disk Google Drive streaming.'
        : 'Select a smaller file or switch to lossless remux/audio extraction.';
      return `Google Drive file "${f.name}" (${actualLabel}) exceeds this host's ${limitLabel} limit for ${workloadLabel} (${f.gdriveMeta.tierLabel}). ${advice}`;
    }
  }
  return null;
}
