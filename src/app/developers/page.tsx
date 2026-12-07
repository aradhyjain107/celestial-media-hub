import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { DeveloperSandbox } from '../components/ui/DeveloperSandbox';
import { getSiteIdentity, getSiteUrl } from '@/lib/agent/siteContent';

const siteUrl = getSiteUrl();
const identity = getSiteIdentity(siteUrl);

export const metadata: Metadata = {
  title: {
    absolute: 'Celestial Media Hub Developer Portal — API Keys, Quickstart & Sandbox',
  },
  description:
    'Celestial Media Hub Developer Portal with scoped JWT session keys, interactive REST & MCP sandbox, OpenAPI 3.1.0 schema, and CLI quickstarts.',
  alternates: {
    canonical: '/developers',
  },
  openGraph: {
    type: 'website',
    url: '/developers',
    title: 'Celestial Media Hub Developer Portal',
    description:
      'Scoped JWT session keys, interactive REST & MCP sandbox, OpenAPI 3.1.0 specification, and CLI quickstart guides.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

export default function DevelopersPage() {
  return (
    <TrustPageShell
      utilityToolName="DEVELOPER PORTAL"
      utilityEngineLabel="API + MCP"
      utilityEngineId="V2.0.0"
      utilityStatusText="SANDBOX READY"
      targetId="DEVELOPER // PORTAL"
      title={<>Celestial Media Hub<br />Developer Portal.</>}
      subtitle="Issue scoped JWT session keys, test public REST & Streamable HTTP MCP endpoints in the live sandbox, and integrate Celestial Media Hub into AI agents or CI workflows."
    >
      <TrustSection
        indexLabel="01 // API KEYS & INTERACTIVE SANDBOX"
        heading="Test Live Endpoints and Issue Scoped JWT Credentials"
      >
        <DeveloperSandbox />
      </TrustSection>

      <TrustSection
        indexLabel="02 // 3-MINUTE QUICKSTARTS"
        heading="Connect via REST API, Streamable HTTP MCP, or CLI"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            <strong>MCP Host Integration:</strong> Add Celestial Media Hub to Claude Code, Cursor, or any Streamable
            HTTP MCP client using <InlineCode>{`${siteUrl}/mcp`}</InlineCode>:
          </p>
        </TrustProse>
        <pre style={{ margin: '12px auto 0', maxWidth: '68ch', padding: '14px 16px', borderRadius: '6px', background: 'rgba(5,5,8,0.85)', border: '1px solid var(--border-subtle)', overflowX: 'auto', fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: '#e4e4e7' }}>
          <code>{`claude mcp add --transport http celestial-media-hub ${siteUrl}/mcp`}</code>
        </pre>
        <TrustProse>
          <p style={{ margin: '16px 0 0' }}>
            <strong>CLI Execution:</strong> Query tool capabilities, server health, or OpenAPI specs directly from your
            terminal via <InlineCode>npx --yes github:aradhyjain107/celestial-media-hub tools --json</InlineCode>.
          </p>
        </TrustProse>
      </TrustSection>

      <TrustSection
        indexLabel="03 // MACHINE-READABLE SPECIFICATIONS"
        heading="Standards & Discovery Surfaces"
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px' }}>
          <Link href="/docs" className="trust-module-card">
            <span className="tiny-label" style={{ color: 'var(--accent)' }}>API DOCUMENTATION</span>
            <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>Full endpoint reference, auth guide, and RFC 9457 error codes.</span>
          </Link>
          <a href="/openapi.json" className="trust-module-card">
            <span className="tiny-label" style={{ color: 'var(--accent)' }}>OPENAPI 3.1.0 SPEC</span>
            <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>Self-describing schema with unique operationIds and flat types.</span>
          </a>
          <a href="/mcp" className="trust-module-card">
            <span className="tiny-label" style={{ color: 'var(--accent)' }}>STREAMABLE HTTP MCP</span>
            <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>JSON-RPC 2.0 MCP endpoint + server card &amp; registry manifest.</span>
          </a>
          <Link href="/cli" className="trust-module-card">
            <span className="tiny-label" style={{ color: 'var(--accent)' }}>OFFICIAL CLI</span>
            <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>Zero-dependency Node CLI for scripting and agent automation.</span>
          </Link>
        </div>
      </TrustSection>
    </TrustPageShell>
  );
}
