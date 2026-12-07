import { z } from 'zod';

export const SPOTIFY_CREDENTIAL_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

export interface SpotifyCredentials {
  clientId: string;
  clientSecret: string;
}

export function parseCustomSpotifyCredentials(
  rawClientId: unknown,
  rawClientSecret: unknown
): { ok: true; credentials: SpotifyCredentials | null } | { ok: false; error: string } {
  if (
    (rawClientId !== undefined && rawClientId !== null && typeof rawClientId !== 'string') ||
    (rawClientSecret !== undefined && rawClientSecret !== null && typeof rawClientSecret !== 'string')
  ) {
    return { ok: false, error: 'Invalid Spotify API credentials format.' };
  }

  const id = typeof rawClientId === 'string' ? rawClientId.trim() : '';
  const secret = typeof rawClientSecret === 'string' ? rawClientSecret.trim() : '';

  if (!id && !secret) {
    return { ok: true, credentials: null };
  }

  if (Boolean(id) !== Boolean(secret)) {
    return {
      ok: false,
      error: 'Both Spotify Client ID and Client Secret are required when using custom API keys (or leave both blank for free embed mode).',
    };
  }

  if (!SPOTIFY_CREDENTIAL_REGEX.test(id) || !SPOTIFY_CREDENTIAL_REGEX.test(secret)) {
    return { ok: false, error: 'Invalid Spotify Client ID or Client Secret format.' };
  }

  return { ok: true, credentials: { clientId: id, clientSecret: secret } };
}

export const SpotifySettingsSchema = z.object({
  outputFormat: z.enum(['mp3','m4a','wav']).default('mp3'),
  quality: z.enum(['128','192','256','320']).default('320'),
});

export const SpotifyInputSchema = z.object({
  playlistUrl: z.string().url().refine(val => {
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      return parsed.hostname === 'open.spotify.com' || parsed.hostname === 'spotify.com';
    } catch {
      return false;
    }
  }, {
    message: "Must be a valid Spotify URL"
  }),
  outputFormat: z.enum(['mp3','m4a','wav']).default('mp3'),
  quality: z.enum(['128','192','256','320']).default('320'),
  spotifyClientId: z.string().trim().optional(),
  spotifyClientSecret: z.string().trim().optional(),
}).superRefine((val, ctx) => {
  const check = parseCustomSpotifyCredentials(val.spotifyClientId, val.spotifyClientSecret);
  if (!check.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: check.error,
      path: ['spotifyClientId'],
    });
  }
});
