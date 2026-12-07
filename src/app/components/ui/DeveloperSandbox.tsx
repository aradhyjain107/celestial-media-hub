'use client';

import React, { useState } from 'react';

interface SandboxPreset {
  id: string;
  label: string;
  method: 'GET' | 'POST';
  path: string;
  body?: string;
}

const PRESETS: SandboxPreset[] = [
  { id: 'tools', label: 'GET /api/v1/tools — List all 6 studio tools', method: 'GET', path: '/api/v1/tools' },
  { id: 'tool-converter', label: 'GET /api/v1/tools?slug=converter — Inspect converter', method: 'GET', path: '/api/v1/tools?slug=converter' },
  { id: 'tool-404', label: 'GET /api/v1/tools?slug=invalid-demo — Test RFC 9457 404 JSON error', method: 'GET', path: '/api/v1/tools?slug=invalid-demo' },
  { id: 'health', label: 'GET /api/health — Live service health & memory', method: 'GET', path: '/api/health' },
  { id: 'hardware', label: 'GET /api/system/hardware — FFmpeg encoder profile', method: 'GET', path: '/api/system/hardware' },
  {
    id: 'mcp-tools',
    label: 'POST /mcp — JSON-RPC 2.0 tools/list',
    method: 'POST',
    path: '/mcp',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, null, 2),
  },
];

export function DeveloperSandbox() {
  const [token, setToken] = useState<string>('');
  const [userId, setUserId] = useState<string>('');
  const [tokenLoading, setTokenLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const [selectedPresetId, setSelectedPresetId] = useState<string>('tools');
  const [running, setRunning] = useState(false);
  const [statusLine, setStatusLine] = useState<string>('READY');
  const [responseText, setResponseText] = useState<string>('Select an endpoint preset and click EXECUTE REQUEST.');

  const activePreset = PRESETS.find((p) => p.id === selectedPresetId) ?? PRESETS[0];

  const handleGenerateKey = async () => {
    setTokenLoading(true);
    setCopied(false);
    try {
      const res = await fetch('/api/auth/session', { cache: 'no-store' });
      const data = await res.json();
      setToken(data.token || '');
      setUserId(data.userId || '');
    } catch (err: any) {
      setToken('');
      setUserId(`Error: ${err?.message || 'Failed to generate session token'}`);
    } finally {
      setTokenLoading(false);
    }
  };

  const handleCopyToken = async () => {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  const handleExecute = async () => {
    setRunning(true);
    setStatusLine('EXECUTING...');
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (activePreset.method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(activePreset.path, {
        method: activePreset.method,
        headers,
        body: activePreset.body,
      });
      const contentType = res.headers.get('content-type') || 'application/json';
      const raw = await res.text();
      setStatusLine(`HTTP ${res.status} (${contentType})`);
      try {
        setResponseText(JSON.stringify(JSON.parse(raw), null, 2));
      } catch {
        setResponseText(raw);
      }
    } catch (err: any) {
      setStatusLine('REQUEST FAILED');
      setResponseText(err?.message || 'Network error');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: '20px' }}>
      {/* Scoped Session API Key Generator */}
      <div
        style={{
          padding: '18px',
          borderRadius: '6px',
          border: '1px solid var(--border-subtle)',
          background: 'rgba(255, 255, 255, 0.02)',
          display: 'grid',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <div className="tiny-label" style={{ color: 'var(--accent)' }}>SCOPED SESSION BEARER KEY</div>
            <div style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
              Mint an ephemeral HS256 JWT via <code style={{ fontFamily: 'var(--font-mono)', color: '#ffb38a' }}>GET /api/auth/session</code> for authenticated media endpoints.
            </div>
          </div>
          <button
            type="button"
            onClick={handleGenerateKey}
            disabled={tokenLoading}
            data-testid="generate-session-key-btn"
            style={{
              padding: '8px 14px',
              minHeight: '38px',
              borderRadius: '4px',
              border: '1px solid var(--accent)',
              background: 'rgba(255, 90, 0, 0.14)',
              color: 'var(--accent)',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.75rem',
              fontWeight: 700,
              cursor: tokenLoading ? 'not-allowed' : 'pointer',
            }}
          >
            {tokenLoading ? 'ISSUING...' : 'ISSUE SESSION KEY'}
          </button>
        </div>

        {token && (
          <div style={{ display: 'grid', gap: '8px' }}>
            <div className="tiny-label" style={{ color: 'var(--text-muted)' }}>
              SCOPED USER ID: <span style={{ color: 'var(--text-primary)' }}>{userId}</span>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <input
                type="text"
                readOnly
                value={token}
                aria-label="Generated Bearer JWT"
                data-testid="session-key-output"
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: '8px 10px',
                  borderRadius: '4px',
                  border: '1px solid var(--border-subtle)',
                  background: 'rgba(5, 5, 8, 0.85)',
                  color: 'var(--text-main)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '0.75rem',
                }}
              />
              <button
                type="button"
                onClick={handleCopyToken}
                style={{
                  padding: '8px 12px',
                  borderRadius: '4px',
                  border: '1px solid var(--border-subtle)',
                  background: 'rgba(15, 15, 18, 0.8)',
                  color: 'var(--text-primary)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '0.6875rem',
                  cursor: 'pointer',
                }}
              >
                {copied ? 'COPIED' : 'COPY'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Interactive API & MCP Sandbox */}
      <div
        style={{
          padding: '18px',
          borderRadius: '6px',
          border: '1px solid var(--border-subtle)',
          background: 'rgba(255, 255, 255, 0.02)',
          display: 'grid',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <span className="tiny-label" style={{ color: 'var(--accent)' }}>LIVE API &amp; MCP SANDBOX</span>
          <span className="mono-data" data-testid="sandbox-status">{statusLine}</span>
        </div>

        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          <select
            value={selectedPresetId}
            onChange={(e) => setSelectedPresetId(e.target.value)}
            aria-label="Select API Sandbox Preset"
            data-testid="sandbox-preset-select"
            style={{
              flex: 1,
              minWidth: '240px',
              padding: '8px 10px',
              minHeight: '38px',
              borderRadius: '4px',
              border: '1px solid var(--border-subtle)',
              background: 'rgba(5, 5, 8, 0.9)',
              color: 'var(--text-main)',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.75rem',
            }}
          >
            {PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleExecute}
            disabled={running}
            data-testid="sandbox-execute-btn"
            style={{
              padding: '8px 16px',
              minHeight: '38px',
              borderRadius: '4px',
              border: '1px solid var(--accent)',
              background: 'rgba(255, 90, 0, 0.14)',
              color: 'var(--accent)',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.75rem',
              fontWeight: 700,
              cursor: running ? 'not-allowed' : 'pointer',
            }}
          >
            {running ? 'RUNNING...' : 'EXECUTE REQUEST'}
          </button>
        </div>

        <pre
          data-testid="sandbox-response"
          style={{
            margin: 0,
            padding: '14px',
            maxHeight: '300px',
            overflow: 'auto',
            borderRadius: '4px',
            border: '1px solid var(--border-subtle)',
            background: 'rgba(5, 5, 8, 0.9)',
            fontFamily: 'var(--font-mono)',
            fontSize: '0.75rem',
            color: '#e4e4e7',
          }}
        >
          <code>{responseText}</code>
        </pre>
      </div>
    </div>
  );
}
