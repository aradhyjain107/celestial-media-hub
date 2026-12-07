import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, test, vi, beforeEach, expect } from 'vitest';
import SpotifyConverter from '../../src/app/tools/spotify/page';
import { GlobalJobProvider, resetGlobalJobStore } from '../../src/app/context/GlobalJobContext';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock EventSource with instance tracking
class MockEventSource {
  static instances: MockEventSource[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }
  close() {}
  // Helper to emit messages
  emit(data: any) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(data) } as MessageEvent);
    }
  }
}

// @ts-ignore – replace global EventSource
global.EventSource = MockEventSource as any;

// Mock clipboard
Object.assign(navigator, {
  clipboard: { readText: vi.fn().mockResolvedValue('https://open.spotify.com/playlist/12345'), writeText: vi.fn() },
});

describe('Spotify Converter Component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // reset mock fetch implementations
    mockFetch.mockReset();
    MockEventSource.instances = [];
    resetGlobalJobStore();
  });

  test('URL validation shows error for invalid input', async () => {
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    const urlInput = screen.getByTestId('url-input');
    fireEvent.change(urlInput, { target: { value: 'invalid-url' } });
    fireEvent.click(screen.getByTestId('extract-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('url-error')).toBeInTheDocument();
    });
  });

  test('Successful extraction renders playlist info and track list', async () => {
    const mockPlaylist = {
      name: 'My Playlist',
      tracks: [
        { id: 't1', name: 'Track One' },
        { id: 't2', name: 'Track Two' },
      ],
    };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist: mockPlaylist }) });

    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    const urlInput = screen.getByTestId('url-input');
    fireEvent.change(urlInput, { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.click(screen.getByTestId('extract-btn'));

    await waitFor(() => {
      const info = screen.getByTestId('playlist-info');
      expect(info).toBeInTheDocument();
      expect(info).toHaveTextContent('My Playlist');
      expect(info).toHaveTextContent(/2 tracks/i);
    });

    const trackItems = screen.getAllByTestId(/^track-item-/);
    expect(trackItems).toHaveLength(2);
    trackItems.forEach(item => {
      expect(item.querySelector('[data-testid^="badge-"]')).toBeInTheDocument();
    });
  });

  test('Select all / deselect all functionality', async () => {
    const mockPlaylist = {
      name: 'Playlist',
      tracks: [{ id: 't1', name: 'A' }, { id: 't2', name: 'B' }],
    };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist: mockPlaylist }) });
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/xyz' } });
    fireEvent.click(screen.getByTestId('extract-btn'));
    await waitFor(() => screen.getByTestId('track-list'));

    // By default, all should be selected (background is rgba(255, 90, 0, 0.04))
    const track1 = screen.getByTestId('track-item-t1');
    expect(track1.style.background).toContain('rgba(255, 90, 0, 0.04)');

    fireEvent.click(screen.getByTestId('deselect-all'));
    // Background becomes transparent
    expect(track1.style.background).toBe('transparent');

    fireEvent.click(screen.getByTestId('select-all'));
    expect(track1.style.background).toContain('rgba(255, 90, 0, 0.04)');
  });

  test('Format and quality selection updates state', async () => {
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.click(screen.getByTestId('format-m4a'));
    fireEvent.click(screen.getByTestId('quality-256'));
    // For style we can just test if the colors have changed or assume it works
    expect(screen.getByTestId('format-m4a').style.color).toBe('var(--accent)');
    expect(screen.getByTestId('quality-256').style.color).toBe('var(--accent)');
  });

  test('Initialize conversion sets up SSE and updates track status', async () => {
    const mockPlaylist = {
      name: 'List',
      tracks: [{ id: 't1', name: 'One' }],
    };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist: mockPlaylist }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ jobId: 'job-123' }) });

    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.click(screen.getByTestId('extract-btn'));
    await waitFor(() => screen.getByTestId('track-list'));

    fireEvent.click(screen.getByTestId('initialize-btn'));
    await waitFor(() => {
      const postCall = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/api/spotify-convert'));
      expect(postCall).toBeDefined();
      const sentBody = JSON.parse(String((postCall?.[1] as any)?.body || '{}'));
      expect(sentBody.tracks).toEqual([{ id: 't1', name: 'One' }]);
      const esInstance = (global.EventSource as any).instances[0] as MockEventSource;
      esInstance.emit({ trackId: 't1', status: 'processing' });
      esInstance.emit({ trackId: 't1', status: 'done' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('badge-done')).toBeInTheDocument();
    });
  });

  test('Retry button appears on error and triggers retry fetch', async () => {
    const mockPlaylist = { name: 'List', tracks: [{ id: 't1', name: 'One' }] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist: mockPlaylist }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ jobId: 'job-1' }) });
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.click(screen.getByTestId('extract-btn'));
    await waitFor(() => screen.getByTestId('track-list'));
    fireEvent.click(screen.getByTestId('initialize-btn'));
    await waitFor(() => {
      const es = (global.EventSource as any).instances[0] as MockEventSource;
      es.emit({ trackId: 't1', status: 'error' });
    });
    const retryBtn = screen.getByTestId('retry-t1');
    expect(retryBtn).toBeInTheDocument();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    fireEvent.click(retryBtn);
    expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/api/spotify-convert/retry'), expect.any(Object));
  });

  test('Progress bar reaches 100% when all selected tracks are done', async () => {
    const mockPlaylist = { name: 'List', tracks: [{ id: 't1', name: 'One' }, { id: 't2', name: 'Two' }] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist: mockPlaylist }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ jobId: 'job-99' }) });
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.click(screen.getByTestId('extract-btn'));
    await waitFor(() => screen.getByTestId('track-list'));
    fireEvent.click(screen.getByTestId('initialize-btn'));
    await waitFor(() => {
      const es = (global.EventSource as any).instances[0] as MockEventSource;
      es.emit({ trackId: 't1', status: 'done' });
      es.emit({ trackId: 't2', status: 'done' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('progress-fill')).toHaveAttribute('value', '100');
    });
  });

  test('Renders optional Spotify API key fields and fallback drawback note, and extracts without keys', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ playlist: { name: 'Embed List', tracks: [{ id: 't1', name: 'One' }], source: 'embed' } }),
    });

    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    expect(screen.getByTestId('spotify-client-id-input')).toBeInTheDocument();
    expect(screen.getByTestId('spotify-client-secret-input')).toHaveAttribute('type', 'password');
    const note = screen.getByTestId('spotify-api-key-note');
    expect(note).toBeInTheDocument();
    expect(note.textContent).toMatch(/100 TRACKS/i);

    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.click(screen.getByTestId('extract-btn'));

    await waitFor(() => {
      const extractCall = mockFetch.mock.calls.find(([u]) => String(u).includes('action=extract'));
      expect(extractCall).toBeDefined();
      const sentBody = JSON.parse(String((extractCall?.[1] as any)?.body || '{}'));
      expect(sentBody).toEqual({ url: 'https://open.spotify.com/playlist/abc' });
      expect(screen.getByTestId('extraction-source-badge')).toHaveTextContent(/PUBLIC EMBED/i);
    });
  });

  test('Shows validation error when only Client ID is entered without Client Secret', async () => {
    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.change(screen.getByTestId('spotify-client-id-input'), { target: { value: 'my_client_id_1234' } });
    fireEvent.click(screen.getByTestId('extract-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('url-error')).toHaveTextContent(/Both Spotify Client ID and Client Secret/i);
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('Forwards optional Spotify API keys when provided, toggles secret visibility, and clears keys', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ playlist: { name: 'API List', tracks: [{ id: 't1', name: 'One' }], source: 'api' } }),
    });

    render(<GlobalJobProvider><SpotifyConverter /></GlobalJobProvider>);
    const idInput = screen.getByTestId('spotify-client-id-input') as HTMLInputElement;
    const secretInput = screen.getByTestId('spotify-client-secret-input') as HTMLInputElement;

    fireEvent.change(screen.getByTestId('url-input'), { target: { value: 'https://open.spotify.com/playlist/abc' } });
    fireEvent.change(idInput, { target: { value: 'my_client_id_1234' } });
    fireEvent.change(secretInput, { target: { value: 'my_client_secret_5678' } });

    fireEvent.click(screen.getByTestId('toggle-client-secret-visibility'));
    expect(secretInput).toHaveAttribute('type', 'text');

    fireEvent.click(screen.getByTestId('extract-btn'));

    await waitFor(() => {
      const extractCall = mockFetch.mock.calls.find(([u]) => String(u).includes('action=extract'));
      expect(extractCall).toBeDefined();
      const sentBody = JSON.parse(String((extractCall?.[1] as any)?.body || '{}'));
      expect(sentBody).toEqual({
        url: 'https://open.spotify.com/playlist/abc',
        spotifyClientId: 'my_client_id_1234',
        spotifyClientSecret: 'my_client_secret_5678',
      });
      expect(screen.getByTestId('extraction-source-badge')).toHaveTextContent(/SPOTIFY WEB API/i);
    });

    fireEvent.click(screen.getByTestId('clear-spotify-keys'));
    expect(idInput.value).toBe('');
    expect(secretInput.value).toBe('');
  });
});
