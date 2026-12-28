import {
  SpotifyInputSchema,
  type SpotifyCredentials,
} from '../../schemas/spotify';

export interface ResolvedSpotifyTrack {
  id: string;
  name: string;
  artist?: string;
  durationSec?: number;
}

export interface ResolvedSpotifyCollection {
  title: string;
  type: 'track' | 'album' | 'playlist';
  tracks: ResolvedSpotifyTrack[];
}

function extractSpotifyId(url: string): { type: 'playlist' | 'album' | 'track'; id: string } | null {
  const match = url.match(/(playlist|album|track)\/([a-zA-Z0-9]+)/);
  if (!match) return null;
  return { type: match[1] as 'playlist' | 'album' | 'track', id: match[2] };
}

async function getSpotifyAccessToken(customCreds?: SpotifyCredentials | null): Promise<string | null> {
  const isCustom = Boolean(customCreds?.clientId && customCreds?.clientSecret);
  const clientId = isCustom ? customCreds!.clientId : process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = isCustom ? customCreds!.clientSecret : process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
    },
    body: 'grant_type=client_credentials',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });

  if (!res.ok) {
    if (isCustom) {
      throw new Error('Invalid Spotify Client ID or Client Secret.');
    }
    return null;
  }

  const data = (await res.json()) as { access_token?: string };
  return data.access_token || null;
}

async function fetchViaWebApi(
  type: 'playlist' | 'album' | 'track',
  id: string,
  token: string
): Promise<ResolvedSpotifyCollection> {
  const tracks: ResolvedSpotifyTrack[] = [];
  let title = type === 'playlist' ? 'Spotify Playlist' : type === 'album' ? 'Spotify Album' : 'Spotify Track';

  if (type === 'playlist') {
    const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${id}?fields=name`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as { name?: string };
      if (meta.name) title = meta.name;
    }

    let nextUrl: string | null = `https://api.spotify.com/v1/playlists/${id}/tracks?limit=100`;
    let page = 0;
    let idx = 1;
    while (nextUrl && page < 5) {
      page += 1;
      const res = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) break;
      const data = (await res.json()) as { items?: any[]; next?: string | null };
      for (const item of data.items || []) {
        const track = item?.track;
        if (!track?.name) continue;
        const artist = track.artists?.[0]?.name || undefined;
        tracks.push({
          id: track.id || `t-${idx++}`,
          name: artist ? `${artist} - ${track.name}` : track.name,
          artist,
          durationSec: typeof track.duration_ms === 'number' ? Math.round(track.duration_ms / 1000) : undefined,
        });
      }
      nextUrl = data.next || null;
    }
  } else if (type === 'album') {
    const res = await fetch(`https://api.spotify.com/v1/albums/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`Spotify album lookup failed (HTTP ${res.status})`);
    const data = (await res.json()) as any;
    if (data.name) title = data.name;
    const albumArtist = data.artists?.[0]?.name || undefined;
    let idx = 1;
    for (const item of data.tracks?.items || []) {
      if (!item?.name) continue;
      const artist = item.artists?.[0]?.name || albumArtist;
      tracks.push({
        id: item.id || `t-${idx++}`,
        name: artist ? `${artist} - ${item.name}` : item.name,
        artist,
        durationSec: typeof item.duration_ms === 'number' ? Math.round(item.duration_ms / 1000) : undefined,
      });
    }
  } else {
    const res = await fetch(`https://api.spotify.com/v1/tracks/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`Spotify track lookup failed (HTTP ${res.status})`);
    const data = (await res.json()) as any;
    const artist = data.artists?.[0]?.name || undefined;
    const name = artist ? `${artist} - ${data.name || 'Track'}` : (data.name || 'Track');
    title = name;
    tracks.push({
      id: data.id || id,
      name,
      artist,
      durationSec: typeof data.duration_ms === 'number' ? Math.round(data.duration_ms / 1000) : undefined,
    });
  }

  return { title, type, tracks };
}

async function fetchViaPublicEmbed(
  type: 'playlist' | 'album' | 'track',
  id: string,
  originalUrl: string
): Promise<ResolvedSpotifyCollection> {
  const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;
  const res = await fetch(embedUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 CelestialMediaHub/2.0' },
    signal: AbortSignal.timeout(12_000),
  });

  if (res.ok) {
    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (match?.[1]) {
      try {
        const parsed = JSON.parse(match[1]) as any;
        const entity = parsed?.props?.pageProps?.state?.data?.entity;
        if (entity) {
          const title = String(entity.title || entity.name || `Spotify ${type}`);
          const trackList = Array.isArray(entity.trackList) ? entity.trackList : [];
          if (trackList.length > 0) {
            const tracks: ResolvedSpotifyTrack[] = trackList.map((item: any, idx: number) => {
              const rawTitle = String(item?.title || item?.name || `Track ${idx + 1}`);
              const rawSubtitle = typeof item?.subtitle === 'string' ? item.subtitle.replace(/\u00a0/g, ' ').trim() : '';
              const artist = rawSubtitle || undefined;
              return {
                id: String(item?.uri?.split(':').pop() || `t-${idx + 1}`),
                name: artist ? `${artist} - ${rawTitle}` : rawTitle,
                artist,
                durationSec: typeof item?.duration === 'number' ? Math.round(item.duration / 1000) : undefined,
              };
            });
            return { title, type, tracks };
          }

          if (type === 'track' && (entity.title || entity.name)) {
            const artist = Array.isArray(entity.artists) && entity.artists[0]?.name
              ? String(entity.artists[0].name)
              : undefined;
            const trackName = artist ? `${artist} - ${title}` : title;
            return {
              title: trackName,
              type,
              tracks: [
                {
                  id,
                  name: trackName,
                  artist,
                  durationSec: typeof entity.duration === 'number' ? Math.round(entity.duration / 1000) : undefined,
                },
              ],
            };
          }
        }
      } catch {
        // Fall through to oEmbed fallback
      }
    }
  }

  const oembedRes = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(originalUrl)}`, {
    signal: AbortSignal.timeout(12_000),
  });
  if (oembedRes.ok) {
    const oembed = (await oembedRes.json()) as { title?: string; author_name?: string };
    const title = oembed.title || `Spotify ${type}`;
    const artist = oembed.author_name || undefined;
    const name = artist ? `${artist} - ${title}` : title;
    return {
      title: name,
      type,
      tracks: [{ id, name, artist }],
    };
  }

  throw new Error('Could not resolve Spotify track metadata from public embed or oEmbed.');
}

export async function resolveSpotifyTracks(
  rawUrl: string,
  customCreds?: SpotifyCredentials | null
): Promise<ResolvedSpotifyCollection> {
  const validated = SpotifyInputSchema.safeParse({ playlistUrl: rawUrl });
  if (!validated.success) {
    throw new Error('Invalid Spotify URL. Expected an https://open.spotify.com/track|album|playlist/... URL.');
  }

  const extracted = extractSpotifyId(validated.data.playlistUrl);
  if (!extracted) {
    throw new Error('Could not extract Spotify resource ID from URL.');
  }

  const token = await getSpotifyAccessToken(customCreds);
  if (token) {
    return await fetchViaWebApi(extracted.type, extracted.id, token);
  }

  return await fetchViaPublicEmbed(extracted.type, extracted.id, validated.data.playlistUrl);
}
