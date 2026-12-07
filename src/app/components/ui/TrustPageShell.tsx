import React from 'react';
import { MasterHeader } from './MasterHeader';
import { StudioFooterLinks } from './StudioFooterLinks';

export function InlineCode({ children }: { children: React.ReactNode }) {
  return (
    <code
      style={{
        fontFamily: 'var(--font-mono)',
        fontSize: '0.82em',
        padding: '2px 6px',
        margin: '0 1px',
        borderRadius: '3px',
        background: 'rgba(255, 90, 0, 0.09)',
        border: '1px solid rgba(255, 90, 0, 0.22)',
        color: '#ffb38a',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </code>
  );
}

export function TrustSection({
  indexLabel,
  heading,
  children,
}: {
  indexLabel: string;
  heading: string;
  children: React.ReactNode;
}) {
  return (
    <section
      className="glass-panel"
      style={{
        padding: 'clamp(24px, 3vw, 36px)',
        border: '1px solid var(--border-subtle)',
        borderRadius: '6px',
        background: 'rgba(14, 14, 18, 0.75)',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
          marginBottom: '20px',
          paddingBottom: '16px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
        }}
      >
        <span className="tiny-label" style={{ color: 'var(--accent)', marginBottom: '8px' }}>
          {indexLabel}
        </span>
        <h2
          style={{
            fontSize: 'clamp(1.125rem, 1.6vw, 1.35rem)',
            fontWeight: 700,
            color: 'var(--text-primary)',
            letterSpacing: '-0.02em',
            margin: 0,
          }}
        >
          {heading}
        </h2>
      </div>
      {children}
    </section>
  );
}

export function TrustProse({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        maxWidth: '68ch',
        margin: '0 auto',
        textAlign: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        color: 'var(--text-secondary)',
        fontSize: '0.90625rem',
        lineHeight: 1.75,
      }}
    >
      {children}
    </div>
  );
}

export function TrustPageShell({
  utilityToolName,
  utilityEngineLabel,
  utilityEngineId,
  utilityStatusText,
  targetId,
  title,
  subtitle,
  children,
}: {
  utilityToolName: string;
  utilityEngineLabel: string;
  utilityEngineId: string;
  utilityStatusText: string;
  targetId: string;
  title: React.ReactNode;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <MasterHeader
        onlyUtilityBar
        toolName={utilityToolName}
        engineLabel={utilityEngineLabel}
        engineId={utilityEngineId}
        hwAccelText={utilityStatusText}
      />

      <div
        className="workspace w-full"
        data-lenis-prevent
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          overflowY: 'auto',
          overflowX: 'hidden',
        }}
      >
        <header
          style={{
            width: '100%',
            borderBottom: '1px solid var(--border)',
            background: 'radial-gradient(ellipse 65% 100% at 50% 0%, rgba(255, 90, 0, 0.06), transparent 75%)',
            flexShrink: 0,
          }}
        >
          <div
            style={{
              maxWidth: '1060px',
              width: '100%',
              margin: '0 auto',
              padding: 'clamp(34px, 4.2vw, 52px) clamp(20px, 3vw, 36px) clamp(30px, 3.6vw, 42px)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
            }}
          >
            <span
              className="tiny-label"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '5px 12px',
                borderRadius: '999px',
                border: '1px solid rgba(255, 90, 0, 0.32)',
                background: 'rgba(255, 90, 0, 0.08)',
                color: 'var(--accent)',
                marginBottom: '18px',
              }}
            >
              {targetId}
            </span>
            <h1
              id="page-main-heading"
              tabIndex={-1}
              className="tool-title"
              style={{
                margin: 0,
                textAlign: 'center',
                fontSize: 'clamp(2.1rem, 3.8vw, 3.6rem)',
                lineHeight: 0.96,
              }}
            >
              {title}
            </h1>
            <p
              style={{
                color: 'var(--text-secondary)',
                fontSize: '0.9375rem',
                lineHeight: 1.68,
                maxWidth: '66ch',
                margin: '16px auto 0',
                textAlign: 'center',
              }}
            >
              {subtitle}
            </p>
          </div>
        </header>

        <div
          style={{
            width: '100%',
            maxWidth: '1060px',
            margin: '0 auto',
            padding: 'clamp(28px, 3.2vw, 40px) clamp(20px, 3vw, 36px) clamp(32px, 4vw, 48px)',
            display: 'flex',
            flexDirection: 'column',
            gap: '24px',
            flexShrink: 0,
          }}
        >
          {children}
          <StudioFooterLinks flush centered />
        </div>
      </div>
    </>
  );
}
