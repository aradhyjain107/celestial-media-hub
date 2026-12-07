import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { STUDIO_TOOLS, getSiteIdentity } from '@/lib/agent/siteContent';

const identity = getSiteIdentity();

export const metadata: Metadata = {
  title: 'About Celestial Media Hub',
  description:
    'Architecture, native FFmpeg and yt-dlp processing pipelines, local GPU hardware acceleration, and security model behind Celestial Media Hub.',
  alternates: {
    canonical: '/about',
  },
  openGraph: {
    type: 'website',
    url: '/about',
    title: 'About Celestial Media Hub — Local & Cloud FFmpeg Media Studio',
    description:
      'Architecture, native FFmpeg and yt-dlp processing pipelines, local GPU hardware acceleration, and security model behind Celestial Media Hub.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

export default function AboutPage() {
  return (
    <TrustPageShell
      utilityToolName="ABOUT STUDIO"
      utilityEngineLabel="DOCS"
      utilityEngineId="VERIFIED"
      utilityStatusText="OPEN-SOURCE MIT"
      targetId="TRUST // ABOUT"
      title={<>About Celestial<br />Media Hub.</>}
      subtitle="Open-source Next.js 14 and FFmpeg media studio built for fast, lossless stream processing, multi-codec batch compression, precision audio editing, and clean extraction — with GPU hardware acceleration unlocked when cloned and run locally."
    >
      <TrustSection
        indexLabel="01 // ARCHITECTURE & PHILOSOPHY"
        heading="Local-First Power Without Browser Sandbox Ceilings"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Celestial Media Hub is an open-source media engineering workbench created by {identity.creatorName}. Unlike
            bloated consumer converters that gate basic bitrates behind monthly subscriptions or push large files through
            in-browser WebAssembly memory limits, Celestial Media Hub dispatches directly to native{' '}
            <InlineCode>ffmpeg</InlineCode>, <InlineCode>ffprobe</InlineCode>, <InlineCode>yt-dlp</InlineCode>, and{' '}
            <InlineCode>cwebp</InlineCode> binaries through isolated Next.js API workers and Server-Sent Events progress
            telemetry.
          </p>
          <p style={{ margin: 0 }}>
            The hosted website runs CPU-based software encoders (<InlineCode>libx265</InlineCode>,{' '}
            <InlineCode>libx264</InlineCode>, <InlineCode>libaom-av1</InlineCode>, <InlineCode>libvpx-vp9</InlineCode>)
            inside a cloud Linux container. Clone the repository and run it locally on your own device to unlock GPU
            hardware acceleration (Apple VideoToolbox on macOS, NVIDIA NVENC and Intel QSV on Windows/Linux), native
            macOS PDF rasterization, and zero upload latency.
          </p>
        </TrustProse>
      </TrustSection>

      <TrustSection
        indexLabel="02 // CORE MEDIA STUDIO MODULES"
        heading="Six Specialized Workflows Under One Obsidian Workspace"
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(270px, 1fr))', gap: '16px' }}>
          {STUDIO_TOOLS.map((tool) => (
            <Link key={tool.path} href={tool.path} className="trust-module-card">
              <div className="tiny-label" style={{ color: 'var(--accent)' }}>
                {`${tool.num} // ${tool.name.toUpperCase()}`}
              </div>
              <p style={{ color: 'var(--text-secondary)', fontSize: '13px', lineHeight: 1.6, margin: 0 }}>
                {tool.summary}
              </p>
            </Link>
          ))}
        </div>
      </TrustSection>

      <TrustSection
        indexLabel="03 // SECURITY & OPEN-SOURCE GOVERNANCE"
        heading="Hardened Against Argument Injection, BOLA, and SSRF"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Processing untrusted filenames and media URLs requires strict systems hygiene. Celestial Media Hub uses
            argument-vector process execution (never shell interpolation), path traversal confinement inside scoped job
            directories, HS256 JWT per-session ownership enforcement (BOLA protection), Fetch Metadata cross-site
            isolation, and public IP resolution validation on external extractors. Full source code and automated security
            suites are publicly auditable at{' '}
            <a href={identity.repoUrl} style={{ color: 'var(--accent)', wordBreak: 'break-word' }}>
              {identity.repoUrl}
            </a>
            .
          </p>
        </TrustProse>
      </TrustSection>
    </TrustPageShell>
  );
}
