import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { getSiteIdentity } from '@/lib/agent/siteContent';

const identity = getSiteIdentity();

export const metadata: Metadata = {
  title: 'Privacy & Data Handling Policy',
  description:
    'Ephemeral file handling, zero third-party ad tracking, HS256 JWT per-session job ownership isolation, and SSRF protections on Celestial Media Hub.',
  alternates: {
    canonical: '/privacy',
  },
  openGraph: {
    type: 'website',
    url: '/privacy',
    title: 'Privacy Policy — Celestial Media Hub',
    description:
      'Ephemeral file handling, zero third-party ad tracking, HS256 JWT per-session job ownership isolation, and SSRF protections on Celestial Media Hub.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

export default function PrivacyPage() {
  return (
    <TrustPageShell
      utilityToolName="PRIVACY POLICY"
      utilityEngineLabel="SECURITY"
      utilityEngineId="HARDENED"
      utilityStatusText="ZERO AD TRACKERS"
      targetId="TRUST // PRIVACY"
      title={<>Privacy &amp;<br />Data Policy.</>}
      subtitle="Local-first execution, ephemeral job scratch isolation, zero behavioral tracking cookies, and strict session ownership enforcement."
    >
      <TrustSection
        indexLabel="01 // EPHEMERAL MEDIA PROCESSING"
        heading="No Permanent Media Retention or Training Reuse"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Celestial Media Hub processes audio, video, and image inputs strictly to fulfill the transformation requested
            during your active session. When you clone and run Celestial Media Hub locally on macOS, Windows, or Linux,
            media never leaves your computer at all.
          </p>
          <p style={{ margin: 0 }}>
            When using the hosted web demonstration at{' '}
            <a href={identity.siteUrl} style={{ color: 'var(--accent)', wordBreak: 'break-word' }}>
              {identity.siteUrl}
            </a>
            , uploaded source files and transpiled outputs are stored exclusively inside ephemeral temporary working
            directories scoped to your active session and are discarded on container recycle or job cleanup. We never
            sell, broker, or repurpose user media for model training or advertising.
          </p>
        </TrustProse>
      </TrustSection>

      <TrustSection
        indexLabel="02 // SESSION COOKIES, BOLA ISOLATION & TELEMETRY"
        heading="Strictly Necessary Security Cookies Only"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            To prevent unauthorized access to active transcoding jobs, <InlineCode>/api/auth/session</InlineCode> issues
            a signed HS256 JWT session cookie used exclusively for authentication and Broken Object Level Authorization
            (BOLA) ownership verification across job progress streams and file downloads. Celestial Media Hub does not
            embed third-party marketing pixels, fingerprinting scripts, or cross-site ad trackers.
          </p>
          <p style={{ margin: 0 }}>
            Standard infrastructure server logs (request path, HTTP status code, rate-limit bucket timing, and sanitized
            errors without filesystem paths) are used purely to maintain uptime and enforce abuse rate limits. Questions
            about data handling can be directed via our{' '}
            <Link href="/contact" style={{ color: 'var(--accent)' }}>Contact page</Link>.
          </p>
        </TrustProse>
      </TrustSection>
    </TrustPageShell>
  );
}
