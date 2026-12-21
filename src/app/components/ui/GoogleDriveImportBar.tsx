'use client';

import React, { useState } from 'react';
import { authenticatedFetch } from '../../../lib/security/clientAuth';
import {
  createGDriveVirtualFile,
  type GDriveResolvedMeta,
  type GDriveVirtualFile,
} from '../../../lib/utils/gdriveClient';

interface GoogleDriveImportBarProps {
  onImported: (file: GDriveVirtualFile, meta: GDriveResolvedMeta) => void;
  disabled?: boolean;
  compact?: boolean;
}

export function GoogleDriveImportBar({
  onImported,
  disabled = false,
  compact = false,
}: GoogleDriveImportBarProps) {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text && text.trim()) {
        setUrl(text.trim());
        setError(null);
      }
    } catch {
      // Silently ignore clipboard permission errors
    }
  };

  const handleImport = async () => {
    const trimmed = url.trim();
    if (!trimmed || loading || disabled) return;

    setLoading(true);
    setError(null);
    try {
      const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';
      const res = await authenticatedFetch(`${apiBase}/api/gdrive/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = [
          json.detail || json.error || 'Failed to resolve Google Drive link',
          json.resolution,
        ]
          .filter(Boolean)
          .join(' ');
        setError(msg);
        return;
      }

      const meta = json as GDriveResolvedMeta;
      onImported(createGDriveVirtualFile(meta), meta);
      setUrl('');
      setError(null);
    } catch (err: any) {
      setError(err?.message || 'Network error while resolving Google Drive link.');
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleImport();
    }
  };

  return (
    <div
      data-testid="gdrive-import-bar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '6px' : '8px',
        padding: compact ? '10px 12px' : '12px 14px',
        background: 'rgba(15, 15, 18, 0.72)',
        border: '1px solid rgba(255, 255, 255, 0.09)',
        borderRadius: '4px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <span
          className="tiny-label"
          style={{
            color: 'var(--accent)',
            fontFamily: 'var(--font-mono)',
            letterSpacing: '0.08em',
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          DRIVE //
        </span>

        <input
          type="url"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={handleKeyDown}
          disabled={loading || disabled}
          placeholder="https://drive.google.com/file/d/.../view (Public Google Drive link)"
          data-testid="gdrive-url-input"
          aria-label="Public Google Drive file URL"
          style={{
            flex: 1,
            minWidth: '180px',
            background: 'rgba(0, 0, 0, 0.45)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            borderRadius: '3px',
            padding: compact ? '6px 10px' : '8px 10px',
            color: '#f5f5f5',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.6875rem',
            outline: 'none',
          }}
        />

        <button
          type="button"
          onClick={() => void handlePaste()}
          disabled={loading || disabled}
          className="tiny-label"
          style={{
            background: 'rgba(255, 255, 255, 0.04)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            borderRadius: '3px',
            padding: compact ? '6px 10px' : '8px 10px',
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-muted)',
            cursor: loading || disabled ? 'not-allowed' : 'pointer',
            flexShrink: 0,
          }}
        >
          PASTE
        </button>

        <button
          type="button"
          onClick={() => void handleImport()}
          disabled={!url.trim() || loading || disabled}
          data-testid="gdrive-import-btn"
          className="tiny-label"
          style={{
            background:
              !url.trim() || loading || disabled
                ? 'rgba(255, 90, 0, 0.08)'
                : 'rgba(255, 90, 0, 0.18)',
            border: '1px solid var(--accent)',
            borderRadius: '3px',
            padding: compact ? '6px 12px' : '8px 14px',
            fontFamily: 'var(--font-mono)',
            fontWeight: 700,
            letterSpacing: '0.06em',
            color: 'var(--accent)',
            cursor: !url.trim() || loading || disabled ? 'not-allowed' : 'pointer',
            opacity: !url.trim() || loading || disabled ? 0.55 : 1,
            flexShrink: 0,
          }}
        >
          {loading ? 'RESOLVING STREAM...' : 'IMPORT DRIVE LINK'}
        </button>
      </div>

      {!compact && (
        <span
          className="tiny-label"
          style={{
            fontSize: '0.5625rem',
            letterSpacing: '0.06em',
            color: 'var(--text-muted)',
            fontFamily: 'var(--font-mono)',
          }}
        >
          ZERO LOCAL DISK INPUT — STREAMED DIRECTLY TO FFMPEG // CLOUD CONTAINER LIMITS APPLY ON HOSTED WEBSITE; 15–50 GB UNLOCKED LOCALLY
        </span>
      )}

      {error && (
        <div
          role="alert"
          data-testid="gdrive-error"
          style={{
            fontSize: '0.6875rem',
            fontFamily: 'var(--font-mono)',
            color: '#ff6b6b',
            background: 'rgba(255, 59, 48, 0.1)',
            border: '1px solid rgba(255, 59, 48, 0.35)',
            borderRadius: '3px',
            padding: '6px 10px',
            lineHeight: 1.4,
          }}
        >
          {error}
        </div>
      )}
    </div>
  );
}
