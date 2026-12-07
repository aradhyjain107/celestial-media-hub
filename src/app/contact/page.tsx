import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { getSiteIdentity } from '@/lib/agent/siteContent';

const identity = getSiteIdentity();

export const metadata: Metadata = {
  title: 'Contact & Maintainer Support',
  description:
    'Official maintainer contact details, GitHub issue tracker, bug report template, and security disclosure channel for Celestial Media Hub.',
  alternates: {
    canonical: '/contact',
  },
  openGraph: {
    type: 'website',
    url: '/contact',
    title: 'Contact Celestial Media Hub — Support & Maintainer Channels',
    description:
      'Official maintainer contact details, GitHub issue tracker, bug report template, and security disclosure channel for Celestial Media Hub.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

export default function ContactPage() {
  return (
    <TrustPageShell
      utilityToolName="CONTACT & SUPPORT"
      utilityEngineLabel="MAINTAINER"
      utilityEngineId="ACTIVE"
      utilityStatusText="DIRECT CHANNELS"
      targetId="TRUST // CONTACT"
      title={<>Contact &amp;<br />Support.</>}
      subtitle="Direct maintainer contact email, open-source issue tracker, security reporting workflow, and studio operating region for Celestial Media Hub."
    >
      <TrustSection
        indexLabel="01 // MAINTAINER IDENTITY & CONTACT POINT"
        heading="Official Project Channels"
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: '16px' }}>
          <div
            style={{
              padding: '20px 18px',
              background: 'rgba(255,255,255,0.02)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '6px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <div className="tiny-label" style={{ color: 'var(--text-muted)' }}>PRIMARY MAINTAINER</div>
            <div style={{ color: 'var(--text-primary)', fontWeight: 600, fontSize: '15px' }}>{identity.creatorName}</div>
            <div className="mono-data" style={{ color: 'var(--text-secondary)', fontSize: '12px' }}>
              {identity.address.addressLocality}, {identity.address.addressRegion}, {identity.address.addressCountry}
            </div>
          </div>

          <div
            style={{
              padding: '20px 18px',
              background: 'rgba(255,255,255,0.02)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '6px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <div className="tiny-label" style={{ color: 'var(--text-muted)' }}>TECHNICAL SUPPORT EMAIL</div>
            <a
              href={`mailto:${identity.contactEmail}`}
              className="mono-data"
              style={{ color: 'var(--accent)', fontSize: '13px', wordBreak: 'break-all', textDecoration: 'none' }}
            >
              {identity.contactEmail}
            </a>
            <p style={{ color: 'var(--text-secondary)', fontSize: '12px', margin: '4px 0 0', lineHeight: 1.5 }}>
              For security disclosures, integration questions, or enterprise deployment guidance.
            </p>
          </div>

          <div
            style={{
              padding: '20px 18px',
              background: 'rgba(255,255,255,0.02)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '6px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <div className="tiny-label" style={{ color: 'var(--text-muted)' }}>GITHUB ISSUES &amp; SOURCE</div>
            <a
              href={`${identity.repoUrl}/issues`}
              className="mono-data"
              style={{ color: 'var(--accent)', fontSize: '13px', wordBreak: 'break-all', textDecoration: 'none' }}
            >
              github.com/aradhyjain107/celestial-media-hub
            </a>
            <p style={{ color: 'var(--text-secondary)', fontSize: '12px', margin: '4px 0 0', lineHeight: 1.5 }}>
              Public bug reports, pull requests, and codec feature requests.
            </p>
          </div>
        </div>
      </TrustSection>

      <TrustSection
        indexLabel="02 // HOW TO REPORT MEDIA PIPELINE ISSUES"
        heading="Faster Diagnostics for FFmpeg, yt-dlp, and Self-Hosted Setups"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            When opening an issue or emailing technical support, please share your operating system (macOS, Windows, or
            Linux), target container/codec selection (for example HEVC VideoToolbox vs libx265 software fallback), the
            exact API route or Studio tool card you triggered, and sanitized terminal output from{' '}
            <InlineCode>npm test</InlineCode> or <InlineCode>GET /api/system/hardware</InlineCode>.
          </p>
          <p style={{ margin: 0 }}>
            For private vulnerability reports involving JWT session handling, SSRF filtering, or temporary job storage
            isolation, please use email rather than posting exploits in a public GitHub thread so a coordinated patch can
            be tested and deployed first. Review our{' '}
            <Link href="/privacy" style={{ color: 'var(--accent)' }}>Privacy Policy</Link> or return to the{' '}
            <Link href="/" style={{ color: 'var(--accent)' }}>Studio Dashboard</Link> at any time.
          </p>
        </TrustProse>
      </TrustSection>
    </TrustPageShell>
  );
}
