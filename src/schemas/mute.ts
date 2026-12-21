import { z } from 'zod';
import { FileUploadSchema, GDriveSourceSchema } from './shared';

export const MuteInputSchema = z.object({
  files: z.array(FileUploadSchema).min(0).max(20).default([]),
  gdriveUrls: z.array(GDriveSourceSchema).max(20).optional(),
  mode: z.enum(['remove', 'silence']), // remove track or replace with silence
}).refine(
  (data) => data.files.length + (data.gdriveUrls?.length ?? 0) >= 1,
  {
    message: 'At least one file or Google Drive URL is required',
    path: ['files'],
  }
);
