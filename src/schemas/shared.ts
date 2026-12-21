import { z } from 'zod';

export const FileUploadSchema = z.object({
  filename: z.string().min(1),
  size: z.number().positive().max(5 * 1024 * 1024 * 1024), // 5GB max
  mimetype: z.string(),
});

export const GDriveSourceSchema = z.object({
  url: z.string().url().max(2048),
  filename: z.string().min(1).max(255).optional(),
  size: z.number().nonnegative().max(52 * 1024 * 1024 * 1024).optional(),
  mimetype: z.string().max(128).optional(),
});
