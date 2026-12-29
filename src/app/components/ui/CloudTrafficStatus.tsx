'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  useCloudTrafficTelemetry,
  type PublicLoadTelemetry,
} from '../../../lib/system/clientAdmission';

export interface CloudTrafficStatusProps {
  forcePollInTest?: boolean;
}

function getStatusVisual(traffic: PublicLoadTelemetry): {
  dotColor: string;
  borderColor: string;
  bgColor: string;
  label: string;
  pulse: boolean;
} {
  if (!traffic.constrained) {
    return {
      dotColor: '#22c55e',
      borderColor: 'rgba(34, 197, 94, 0.28)',
      bgColor: 'rgba(34, 197, 94, 0.08)',
      label: 'LOCAL ENGINE • UNRESTRICTED',
      pulse: false,
    };
  }

  if (traffic.queuedTotal > 0) {
    const eta = Math.max(2, traffic.estimatedWaitHeavySec || traffic.estimatedWaitFastSec || 5);
    return {
      dotColor: '#ff5a00',
      borderColor: 'rgba(255, 90, 0, 0.45)',
      bgColor: 'rgba(255, 90, 0, 0.12)',
      label: `CLOUD: ${traffic.queuedTotal} QUEUED • ~${eta}s WAIT`,
      pulse: true,
    };
  }

  if (traffic.loadLevel === 'high' || traffic.memoryPercent >= 80) {
    return {
      dotColor: '#ff5a00',
      borderColor: 'rgba(255, 90, 0, 0.42)',
      bgColor: 'rgba(255, 90, 0, 0.12)',
      label: `CLOUD: HIGH LOAD • ${traffic.memoryPercent}% RAM`,
      pulse: true,
    };
  }

  if (traffic.activeTotal > 0) {
    return {
      dotColor: '#f59e0b',
      borderColor: 'rgba(245, 158, 11, 0.35)',
      bgColor: 'rgba(245, 158, 11, 0.1)',
      label: `CLOUD: ${traffic.activeTotal} ACTIVE • ${traffic.memoryPercent}% RAM`,
      pulse: false,
    };
  }

  return {
    dotColor: '#22c55e',
    borderColor: 'rgba(34, 197, 94, 0.28)',
    bgColor: 'rgba(34, 197, 94, 0.08)',
    label: `CLOUD: IDLE • ${traffic.restrictions.maxUploadMB}MB CAP`,
    pulse: false,
  };
}

export function CloudTrafficStatus({ forcePollInTest = false }: CloudTrafficStatusProps) {
  const traffic = useCloudTrafficTelemetry({ forcePollInTest });
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  if (!traffic) return null;

  const visual = getStatusVisual(traffic);
  const r = traffic.restrictions;
  const barColor =
    traffic.memoryPercent >= 80
      ? '#ff5a00'
      : traffic.memoryPercent >= 60
        ? '#f59e0b'
        : '#22c55e';

  return (
    <div ref={containerRef} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button
        type="button"
        data-testid="cloud-traffic-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        className="tiny-label"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '4px 9px',
          borderRadius: '3px',
          border: `1px solid ${visual.borderColor}`,
          background: visual.bgColor,
          color: 'var(--text-primary, #f4f4f5)',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          fontSize: '10px',
          letterSpacing: '0.06em',
          transition: 'border-color 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '999px',
            backgroundColor: visual.dotColor,
            boxShadow: visual.pulse ? `0 0 8px ${visual.dotColor}` : 'none',
            flexShrink: 0,
          }}
        />
        <span>{visual.label}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Live server load and cloud node restrictions"
          data-testid="cloud-traffic-popover"
          style={{
            position: 'fixed',
            top: '44px',
            right: '16px',
            width: 'min(360px, calc(100vw - 32px))',
            zIndex: 1200,
            background: 'rgba(12, 12, 15, 0.96)',
            backdropFilter: 'blur(12px)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            borderRadius: '6px',
            padding: '14px 16px',
            boxShadow: '0 18px 48px rgba(0, 0, 0, 0.65)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
            textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="tiny-label" style={{ color: 'var(--accent)', fontWeight: 600 }}>
              {traffic.constrained ? 'SHARED CLOUD NODE // LIVE LOAD' : 'LOCAL DESKTOP ENGINE // LIVE'}
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="tiny-label"
              style={{
                background: 'transparent',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                borderRadius: '3px',
                padding: '2px 7px',
                cursor: 'pointer',
                color: 'var(--text-muted)',
              }}
            >
              [ ESC ]
            </button>
          </div>

          {/* Memory Bar */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="tiny-label" style={{ color: 'var(--text-muted)' }}>MEMORY PRESSURE</span>
              <span className="mono-data" style={{ fontSize: '11px', color: barColor }}>
                {traffic.memoryMB} / {traffic.memoryLimitMB} MB ({traffic.memoryPercent}%)
              </span>
            </div>
            <div
              style={{
                height: '5px',
                width: '100%',
                borderRadius: '999px',
                background: 'rgba(255, 255, 255, 0.08)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  height: '100%',
                  width: `${Math.min(100, Math.max(2, traffic.memoryPercent))}%`,
                  background: barColor,
                  transition: 'width 260ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
              />
            </div>
          </div>

          {/* Active & Queue Stats */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '8px',
              padding: '8px 10px',
              borderRadius: '4px',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid rgba(255, 255, 255, 0.07)',
            }}
          >
            <div>
              <div className="tiny-label" style={{ color: 'var(--text-muted)', fontSize: '9px' }}>ACTIVE SLOTS</div>
              <div className="mono-data" style={{ fontSize: '11px', marginTop: '2px' }}>
                H:{traffic.activeHeavy}/{r.heavyConcurrency} • F:{traffic.activeFast}/{r.fastConcurrency}
              </div>
            </div>
            <div>
              <div className="tiny-label" style={{ color: 'var(--text-muted)', fontSize: '9px' }}>WAITING ROOM</div>
              <div className="mono-data" style={{ fontSize: '11px', marginTop: '2px' }}>
                {traffic.queuedTotal}/{traffic.maxQueue} • ~{traffic.estimatedWaitHeavySec}s
              </div>
            </div>
          </div>

          {traffic.constrained ? (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <span className="tiny-label" style={{ color: 'var(--text-muted)' }}>ACTIVE CLOUD RESTRICTIONS</span>
                <div
                  className="mono-data"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr auto',
                    rowGap: '4px',
                    columnGap: '12px',
                    fontSize: '11px',
                    color: 'var(--text-secondary, #d4d4d8)',
                  }}
                >
                  <span>Max Upload / Job</span>
                  <span>{r.maxUploadMB} MB</span>
                  <span>Max Video Encode</span>
                  <span>{r.maxVideoEncodeMin} min</span>
                  <span>YouTube MP4 / 1080p</span>
                  <span>{r.maxYoutubeMp4Min} / {r.maxYoutube1080pMin} min</span>
                  <span>YouTube Audio / Batch</span>
                  <span>{Math.round(r.maxYoutubeAudioMin / 60 * 10) / 10} hr / {r.maxBatchUrls} URLs</span>
                  <span>Spotify Queue / GIF</span>
                  <span>{r.maxSpotifyTracks} tracks / {r.maxGifSec}s</span>
                </div>
              </div>

              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: '4px',
                  background: 'rgba(34, 197, 94, 0.08)',
                  border: '1px solid rgba(34, 197, 94, 0.22)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '3px',
                }}
              >
                <span className="tiny-label" style={{ color: '#4ade80', fontSize: '9px' }}>
                  ZERO-SERVER BROWSER OFFLOAD (NO QUEUE)
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-secondary, #d4d4d8)', lineHeight: 1.4 }}>
                  {traffic.browserOffloadCapabilities.join(' • ')}
                </span>
              </div>

              <span style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                Pre-upload ticket queue holds large files in your browser until a slot opens (0 MB server RAM while waiting). Run locally for unrestricted multi-GB GPU speed.
              </span>
            </>
          ) : (
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Running on unrestricted local workstation resources with full multi-core CPU / GPU acceleration and no cloud upload limits.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface CloudRestrictionBannerProps {
  tool: 'hevc' | 'converter' | 'muter' | 'trimmer' | 'youtube' | 'spotify';
  offloadActive?: boolean;
  preSliceEligible?: boolean;
  forcePollInTest?: boolean;
}

function getToolRestrictionSummary(
  tool: CloudRestrictionBannerProps['tool'],
  traffic: PublicLoadTelemetry
): string {
  const r = traffic.restrictions;
  switch (tool) {
    case 'hevc':
      return `${r.maxUploadMB} MB max • ${r.maxVideoEncodeMin} min video encode`;
    case 'converter':
      return `${r.maxUploadMB} MB max • ${r.maxVideoEncodeMin} min encode • ${r.maxGifSec}s GIF`;
    case 'muter':
      return `${r.maxUploadMB} MB max • Lossless fast lane`;
    case 'trimmer':
      return `${r.maxUploadMB} MB max • Fast lane`;
    case 'youtube':
      return `${r.maxYoutubeMp4Min} min MP4 • ${r.maxYoutube1080pMin} min 1080p • ${r.maxBatchUrls} batch URLs`;
    case 'spotify':
      return `${r.maxSpotifyTracks} tracks max per job`;
    default:
      return `${r.maxUploadMB} MB cloud cap`;
  }
}

export function CloudRestrictionBanner({
  tool,
  offloadActive = false,
  preSliceEligible = false,
  forcePollInTest = false,
}: CloudRestrictionBannerProps) {
  const traffic = useCloudTrafficTelemetry({ forcePollInTest });

  if (!traffic || !traffic.constrained) return null;

  if (offloadActive) {
    return (
      <div
        data-testid="cloud-restriction-banner"
        style={{
          padding: '8px 10px',
          marginBottom: '12px',
          borderRadius: '4px',
          background: 'rgba(34, 197, 94, 0.09)',
          border: '1px solid rgba(34, 197, 94, 0.28)',
          display: 'flex',
          flexDirection: 'column',
          gap: '2px',
        }}
      >
        <span className="tiny-label" style={{ color: '#4ade80', fontSize: '9px', letterSpacing: '0.07em' }}>
          BROWSER GPU OFFLOAD ACTIVE
        </span>
        <span style={{ fontSize: '11px', color: 'var(--text-secondary, #d4d4d8)' }}>
          Runs locally in your browser — 0 MB uploaded &amp; 0s queue wait.
        </span>
      </div>
    );
  }

  const queueNote =
    traffic.queuedTotal > 0
      ? ` • ${traffic.queuedTotal} queued (~${traffic.estimatedWaitHeavySec}s wait)`
      : traffic.activeTotal > 0
        ? ` • ${traffic.activeTotal} active (${traffic.memoryPercent}% RAM)`
        : ' • Queue clear';

  return (
    <div
      data-testid="cloud-restriction-banner"
      style={{
        padding: '8px 10px',
        marginBottom: '12px',
        borderRadius: '4px',
        background: traffic.queuedTotal > 0 ? 'rgba(255, 90, 0, 0.09)' : 'rgba(255, 255, 255, 0.03)',
        border:
          traffic.queuedTotal > 0
            ? '1px solid rgba(255, 90, 0, 0.32)'
            : '1px solid rgba(255, 255, 255, 0.09)',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
      }}
    >
      <span
        className="tiny-label"
        style={{
          color: traffic.queuedTotal > 0 ? 'var(--accent)' : 'var(--text-muted)',
          fontSize: '9px',
          letterSpacing: '0.07em',
        }}
      >
        CLOUD NODE CAP{queueNote.toUpperCase()}
      </span>
      <span style={{ fontSize: '11px', color: 'var(--text-secondary, #d4d4d8)', lineHeight: 1.35 }}>
        {getToolRestrictionSummary(tool, traffic)}
        {preSliceEligible ? ' • Large trims pre-slice locally to cut upload size.' : ' • Pre-upload ticket queue active.'}
      </span>
    </div>
  );
}
