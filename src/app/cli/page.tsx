import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { getSiteIdentity, getSiteUrl } from '@/lib/agent/siteContent';

const siteUrl = getSiteUrl();
const identity = getSiteIdentity(siteUrl);

export const metadata: Metadata = {
  title: {
    absolute: 'Celestial Media Hub CLI — Command-Line FFmpeg & API Tool',
  },
  description:
    'Official Celestial Media Hub CLI tool for inspecting studio tools, checking service health, probing FFmpeg encoders, and listing MCP tools from the terminal.',
  alternates: {
    canonical: '/cli',
  },
  openGraph: {
    type: 'website',
    url: '/cli',
    title: 'Celestial Media Hub CLI',
    description:
      'Zero-dependency CLI tool for Celestial Media Hub API discovery, FFmpeg encoder inspection, and MCP tool invocation.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

export default function CliPage() {
  return (
    <TrustPageShell
      utilityToolName="CLI TOOL"
      utilityEngineLabel="BIN"
      utilityEngineId="V2.0.0"
      utilityStatusText="NODE >= 20"
      targetId="DEVELOPER // CLI"
      title={<>Celestial Media Hub<br />CLI.</>}
      subtitle="Zero-dependency command-line interface for querying Celestial Media Hub studio tools, FFmpeg encoder readiness, OpenAPI schemas, and MCP capabilities from any shell or agent."
    >
      <TrustSection
        indexLabel="01 // RUN WITHOUT INSTALLING"
        heading="Execute Directly from GitHub or Local Clone"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Run the <InlineCode>celestial-media-hub</InlineCode> CLI directly with <InlineCode>npx</InlineCode> from the
            open-source repository, or invoke <InlineCode>node bin/celestial-media-hub.mjs</InlineCode> inside a local
            clone for full local FFmpeg &amp; GPU acceleration workflows.
          </p>
        </TrustProse>
        <pre style={{ margin: '16px auto 0', maxWidth: '68ch', padding: '16px', borderRadius: '6px', background: 'rgba(5,5,8,0.85)', border: '1px solid var(--border-subtle)', overflowX: 'auto', fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: '#e4e4e7' }}>
          <code>{`# Run via npx directly from GitHub
npx --yes github:aradhyjain107/celestial-media-hub tools --json

# Or clone and link locally
git clone ${identity.repoUrl}.git
cd celestial-media-hub
node bin/celestial-media-hub.mjs --help`}</code>
        </pre>
      </TrustSection>

      <TrustSection
        indexLabel="02 // AVAILABLE COMMANDS"
        heading="Subcommands & Machine-Readable Flags"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Every command supports <InlineCode>--json</InlineCode> for deterministic agent parsing and{' '}
            <InlineCode>--url &lt;baseUrl&gt;</InlineCode> to target either{' '}
            <InlineCode>{siteUrl}</InlineCode> or a self-hosted instance (<InlineCode>http://localhost:3000</InlineCode>).
          </p>
        </TrustProse>
        <pre style={{ margin: '16px auto 0', maxWidth: '68ch', padding: '16px', borderRadius: '6px', background: 'rgba(5,5,8,0.85)', border: '1px solid var(--border-subtle)', overflowX: 'auto', fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: '#e4e4e7' }}>
          <code>{`celestial-media-hub tools [slug]     # List tools or inspect muter|hevc|converter|youtube|trimmer|spotify
celestial-media-hub health           # Check service uptime & memory status
celestial-media-hub hardware         # Probe FFmpeg & GPU hardware encoders
celestial-media-hub openapi          # Print OpenAPI 3.1.0 JSON schema
celestial-media-hub mcp-tools        # Query Streamable HTTP MCP tools/list`}</code>
        </pre>
        <div style={{ display: 'flex', justifyContent: 'center', gap: '12px', flexWrap: 'wrap', marginTop: '18px' }}>
          <Link href="/developers" className="tiny-label" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
            DEVELOPER PORTAL &rarr;
          </Link>
          <Link href="/docs" className="tiny-label" style={{ color: 'var(--text-secondary)', textDecoration: 'none' }}>
            API DOCS &rarr;
          </Link>
          <a href={identity.repoUrl} className="tiny-label" style={{ color: 'var(--text-secondary)', textDecoration: 'none' }}>
            GITHUB SOURCE &rarr;
          </a>
        </div>
      </TrustSection>
    </TrustPageShell>
  );
}
