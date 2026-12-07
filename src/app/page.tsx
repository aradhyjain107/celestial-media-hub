import { Metadata } from 'next';
import { DashboardGrid } from './components/DashboardGrid';
import { MasterHeader } from './components/ui/MasterHeader';
import { SpeedRecommendationMeter } from './components/ui/SpeedRecommendationMeter';
import { SupportDonateFooter } from './components/ui/SupportDonate';
import { StudioFooterLinks } from './components/ui/StudioFooterLinks';
import {
  PRODUCT_KEYWORDS,
  buildHomepageStructuredData,
  getSiteIdentity,
  getSiteUrl,
} from '@/lib/agent/siteContent';

export const dynamic = 'force-dynamic';

const siteUrl = getSiteUrl();
const identity = getSiteIdentity(siteUrl);

export const metadata: Metadata = {
  title: {
    absolute: identity.headline,
  },
  description: identity.description,
  keywords: [...PRODUCT_KEYWORDS],
  alternates: {
    canonical: '/',
  },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: '/',
    siteName: identity.name,
    title: identity.headline,
    description: identity.description,
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: identity.headline,
      },
    ],
  },
};

export default function Dashboard() {
  const tools = [
    { num: '02', name: 'Video Muter', desc: 'Instantly strip audio tracks or replace with silent audio channels.', path: '/tools/muter' },
    { num: '03', name: 'Universal Compressor', desc: 'Video, audio, and image batch compressor with smart CRF estimation (GPU acceleration available when cloned and run locally).', path: '/tools/hevc' },
    { num: '04', name: 'Universal Converter', desc: 'Universal video, audio, and photo converter with smart stream remuxing & A2V studio.', path: '/tools/converter' },
    { num: '05', name: 'YouTube Downloader', desc: 'High-speed YouTube & Instagram video/audio extractor supporting Reels, 1080p, 320kbps audio, and playlists.', path: '/tools/youtube' },
    { num: '06', name: 'Audio Trimmer', desc: 'Precision waveform audio trimmer with sub-second cue points and multi-track concatenation.', path: '/tools/trimmer' },
    { num: '07', name: 'Spotify Converter', desc: 'Extract high-bitrate audio from Spotify playlists, albums, and single tracks.', path: '/tools/spotify' }
  ];

  const structuredData = buildHomepageStructuredData(getSiteUrl());

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(structuredData).replace(/</g, '\\u003c'),
        }}
      />
      <MasterHeader
        onlyUtilityBar
        toolName="SYSTEM DASHBOARD"
        engineLabel="SYSTEM"
        engineId="READY"
        hwAccelText="STATUS: ONLINE ●"
      />

      <div className="workspace overflow-y-auto w-full" data-lenis-prevent>
        <div className="w-full">
          <MasterHeader
            onlyToolHeader
            targetId="TARGET // 01"
            title={<>System<br/>Overview.</>}
            subtitle="Celestial Media Hub — open-source FFmpeg media studio for universal media conversion, HEVC video compression, lossless video muting, precision audio trimming, and YouTube & Spotify audio extraction."
          />
          
          <SpeedRecommendationMeter />
          <DashboardGrid tools={tools} />

          <section
            aria-label="Developer platform and API resources"
            style={{ padding: '0 24px 24px' }}
          >
            <div
              className="glass-panel"
              style={{
                padding: '20px 24px',
                border: '1px solid var(--border-subtle)',
                borderRadius: '4px',
                background: 'rgba(14, 14, 18, 0.72)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px 24px',
                  marginBottom: '12px',
                }}
              >
                <div>
                  <span className="tiny-label" style={{ color: 'var(--accent)', display: 'block', marginBottom: '4px' }}>
                    DEVELOPER &amp; AGENT PLATFORM // OPENAPI 3.1 + MCP + CLI
                  </span>
                  <h2 style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
                    Celestial Media Hub — FFmpeg Media Studio, Universal Media Converter &amp; Public API
                  </h2>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  <a href="/developers" className="tiny-label" style={{ color: 'var(--accent)', textDecoration: 'none', border: '1px solid rgba(255,90,0,0.4)', padding: '6px 12px', borderRadius: '4px' }}>
                    DEVELOPER PORTAL &rarr;
                  </a>
                  <a href="/docs" className="tiny-label" style={{ color: 'var(--text-primary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
                    API DOCS &rarr;
                  </a>
                  <a href="/openapi.json" className="tiny-label" style={{ color: 'var(--text-secondary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
                    OPENAPI 3.1 &rarr;
                  </a>
                  <a href="/mcp" className="tiny-label" style={{ color: 'var(--text-secondary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
                    MCP SERVER &rarr;
                  </a>
                  <a href="/cli" className="tiny-label" style={{ color: 'var(--text-secondary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
                    CLI TOOL &rarr;
                  </a>
                </div>
              </div>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8125rem', lineHeight: 1.6, margin: 0 }}>
                Explore our FFmpeg media studio, universal media converter, HEVC video compressor, lossless video muter,
                and precision audio trimmer programmatically via{' '}
                <a href="/api/v1/tools" style={{ color: 'var(--accent)' }}>/api/v1/tools</a>,{' '}
                <a href="/.well-known/api-catalog" style={{ color: 'var(--accent)' }}>RFC 9727 API catalog</a>, or{' '}
                <a href="https://github.com/aradhyjain107" style={{ color: 'var(--accent)' }}>github.com/aradhyjain107</a>{' '}
                (<a href={identity.repoUrl} style={{ color: 'var(--text-primary)' }}>source repository</a>).
              </p>
            </div>
          </section>

          <SupportDonateFooter />
          <StudioFooterLinks />
        </div>
      </div>
    </>
  );
}
