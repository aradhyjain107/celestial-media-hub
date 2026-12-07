import type { Metadata } from 'next';
import Link from 'next/link';
import { TrustPageShell, TrustSection, TrustProse, InlineCode } from '../components/ui/TrustPageShell';
import { getSiteIdentity, getSiteUrl } from '@/lib/agent/siteContent';

const siteUrl = getSiteUrl();
const identity = getSiteIdentity(siteUrl);

export const metadata: Metadata = {
  title: {
    absolute: 'Celestial Media Hub API Documentation — OpenAPI 3.1, Auth & Endpoints',
  },
  description:
    'Official Celestial Media Hub API documentation covering OpenAPI 3.1.0 schema, HS256 JWT authentication, media endpoints, Streamable HTTP MCP, and RFC 9457 JSON errors.',
  alternates: {
    canonical: '/docs',
  },
  openGraph: {
    type: 'website',
    url: '/docs',
    title: 'Celestial Media Hub API Documentation',
    description:
      'Official Celestial Media Hub API documentation covering OpenAPI 3.1.0 schema, HS256 JWT authentication, media endpoints, and RFC 9457 JSON errors.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: identity.headline }],
  },
};

const ENDPOINT_ROWS = [
  { method: 'GET', path: '/api', opId: 'getApiDiscoveryIndex', auth: 'Public', desc: 'Machine-readable API discovery links, OpenAPI, MCP, and developer portal URLs.' },
  { method: 'GET', path: '/api/v1/tools', opId: 'listStudioToolsV1', auth: 'Public', desc: 'List all 6 media tools or query ?slug=muter|hevc|converter|youtube|trimmer|spotify.' },
  { method: 'GET', path: '/api/health', opId: 'getServiceHealth', auth: 'Public', desc: 'Live service uptime, RSS memory telemetry, and route readiness.' },
  { method: 'GET', path: '/api/system/hardware', opId: 'getHardwareCapabilities', auth: 'Public', desc: 'Inspect host FFmpeg and hardware encoder availability.' },
  { method: 'GET', path: '/api/auth/session', opId: 'issueAnonymousSession', auth: 'Public', desc: 'Bootstrap a scoped HS256 JWT Bearer token and HttpOnly cookie.' },
  { method: 'POST', path: '/api/convert', opId: 'convertMedia', auth: 'Bearer JWT', desc: 'Convert containers or synthesize Audio-to-Video with SSE progress.' },
  { method: 'POST', path: '/api/compress', opId: 'compressMedia', auth: 'Bearer JWT', desc: 'Batch compress video, audio, or photos with CRF/quality targets.' },
  { method: 'POST', path: '/api/compress/estimate', opId: 'estimateCompressionSavings', auth: 'Bearer JWT', desc: 'Predict compressed byte size and savings percentage before upload.' },
  { method: 'POST', path: '/api/mute', opId: 'muteVideo', auth: 'Bearer JWT', desc: 'Strip or replace audio tracks losslessly without video re-encoding.' },
  { method: 'POST', path: '/api/audio-trim', opId: 'trimAudio', auth: 'Bearer JWT', desc: 'Trim, fade, or crossfade-merge audio segments.' },
  { method: 'POST', path: '/api/youtube', opId: 'extractYoutubeMedia', auth: 'Bearer JWT', desc: 'Extract public YouTube or Instagram media via yt-dlp.' },
  { method: 'POST', path: '/api/spotify-convert', opId: 'extractSpotifyTracks', auth: 'Bearer JWT', desc: 'Resolve Spotify metadata (with optional user API keys) and extract audio.' },
  { method: 'GET', path: '/api/download', opId: 'downloadJobArtifact', auth: 'Bearer JWT', desc: 'Download finished output media or batch ZIP scoped to job owner.' },
] as const;

export default function DocsPage() {
  return (
    <TrustPageShell
      utilityToolName="API DOCUMENTATION"
      utilityEngineLabel="OPENAPI"
      utilityEngineId="3.1.0"
      utilityStatusText="RFC 9457 + MCP"
      targetId="DEVELOPER // API DOCS"
      title={<>Celestial Media Hub<br />API Documentation.</>}
      subtitle="Self-describing OpenAPI 3.1.0 REST & SSE media processing API, RFC 9457 structured JSON error responses, Streamable HTTP MCP server, and scoped JWT session authentication."
    >
      <TrustSection
        indexLabel="01 // AUTHENTICATION & PUBLIC DISCOVERY"
        heading="Public Read-Only Catalog vs. Scoped JWT Media Workers"
      >
        <TrustProse>
          <p style={{ margin: 0 }}>
            Discovery and telemetry routes (<InlineCode>GET /api</InlineCode>, <InlineCode>GET /api/v1/tools</InlineCode>,{' '}
            <InlineCode>GET /api/health</InlineCode>, <InlineCode>GET /api/system/hardware</InlineCode>,{' '}
            <InlineCode>GET /openapi.json</InlineCode>, <InlineCode>GET /.well-known/api-catalog</InlineCode>, and{' '}
            <InlineCode>POST /mcp</InlineCode>) are public, CORS-enabled, and require no API key.
          </p>
          <p style={{ margin: 0 }}>
            Media processing routes (<InlineCode>/api/convert</InlineCode>, <InlineCode>/api/compress</InlineCode>,{' '}
            <InlineCode>/api/mute</InlineCode>, <InlineCode>/api/audio-trim</InlineCode>,{' '}
            <InlineCode>/api/youtube</InlineCode>, <InlineCode>/api/spotify-convert</InlineCode>, and{' '}
            <InlineCode>/api/download</InlineCode>) require an HS256 JWT obtained from{' '}
            <InlineCode>GET /api/auth/session</InlineCode> and sent via{' '}
            <InlineCode>Authorization: Bearer &lt;token&gt;</InlineCode> to enforce per-session BOLA isolation.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '12px', marginTop: '6px' }}>
            <a href="/openapi.json" className="tiny-label" style={{ color: 'var(--accent)', textDecoration: 'none', border: '1px solid rgba(255,90,0,0.35)', padding: '6px 12px', borderRadius: '4px' }}>
              OPENAPI 3.1 SPEC &rarr;
            </a>
            <Link href="/developers" className="tiny-label" style={{ color: 'var(--text-primary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
              INTERACTIVE SANDBOX &rarr;
            </Link>
            <a href="/.well-known/api-catalog" className="tiny-label" style={{ color: 'var(--text-primary)', textDecoration: 'none', border: '1px solid var(--border-subtle)', padding: '6px 12px', borderRadius: '4px' }}>
              RFC 9727 API CATALOG &rarr;
            </a>
          </div>
        </TrustProse>
      </TrustSection>

      <TrustSection
        indexLabel="02 // REST & SSE ENDPOINT REFERENCE"
        heading="Typed Operations with Unique OpenAPI Operation IDs"
      >
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8125rem', textAlign: 'left' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <th style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--text-muted)' }}>METHOD</th>
                <th style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--text-muted)' }}>PATH</th>
                <th style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--text-muted)' }}>OPERATION ID</th>
                <th style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--text-muted)' }}>AUTH</th>
                <th style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--text-muted)' }}>DESCRIPTION</th>
              </tr>
            </thead>
            <tbody>
              {ENDPOINT_ROWS.map((row) => (
                <tr key={row.opId} style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', color: 'var(--accent)', fontWeight: 700 }}>{row.method}</td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>{row.path}</td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', color: '#ffb38a', whiteSpace: 'nowrap' }}>{row.opId}</td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{row.auth}</td>
                  <td style={{ padding: '10px 12px', color: 'var(--text-secondary)' }}>{row.desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </TrustSection>

      <TrustSection
        indexLabel="03 // EXAMPLE REQUESTS (CURL)"
        heading="Quick API & MCP Invocations"
      >
        <div style={{ display: 'grid', gap: '16px' }}>
          <pre style={{ margin: 0, padding: '16px', borderRadius: '6px', background: 'rgba(5,5,8,0.85)', border: '1px solid var(--border-subtle)', overflowX: 'auto', fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: '#e4e4e7' }}>
            <code>{`# 1. List all public media tools
curl -sS ${siteUrl}/api/v1/tools

# 2. Bootstrap a session JWT and run a lossless container remux
TOKEN=$(curl -sS ${siteUrl}/api/auth/session | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.token)")
curl -N -X POST ${siteUrl}/api/convert \\
  -H "Authorization: Bearer $TOKEN" \\
  -F "outputFormat=mp4" -F "preset=remux" -F "file=@clip.mkv"

# 3. Call the Streamable HTTP MCP endpoint
curl -sS -X POST ${siteUrl}/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`}</code>
          </pre>
        </div>
      </TrustSection>

      <TrustSection
        indexLabel="04 // RFC 9457 STRUCTURED JSON ERRORS"
        heading="Machine-Readable Problem Details (application/problem+json)"
      >
        <div id="errors">
          <TrustProse>
            <p style={{ margin: 0 }}>
              Every <InlineCode>4xx</InlineCode> and <InlineCode>5xx</InlineCode> API error returns{' '}
              <InlineCode>application/problem+json</InlineCode> with stable <InlineCode>code</InlineCode>,{' '}
              <InlineCode>title</InlineCode>, <InlineCode>status</InlineCode>, <InlineCode>detail</InlineCode>, and{' '}
              <InlineCode>resolution</InlineCode> hints so agents can recover deterministically without scraping HTML.
            </p>
          </TrustProse>
          <pre style={{ margin: '16px auto 0', maxWidth: '68ch', padding: '16px', borderRadius: '6px', background: 'rgba(5,5,8,0.85)', border: '1px solid var(--border-subtle)', overflowX: 'auto', fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: '#e4e4e7' }}>
            <code>{`{
  "type": "${siteUrl}/docs#errors-tool_not_found",
  "title": "Studio Tool Not Found",
  "status": 404,
  "detail": "No studio tool matches slug \\"unknown\\".",
  "instance": "/api/v1/tools?slug=unknown",
  "code": "tool_not_found",
  "resolution": "Call GET /api/v1/tools without slug to list all available tool slugs.",
  "documentation_url": "${siteUrl}/docs#errors"
}`}</code>
          </pre>
        </div>
      </TrustSection>

      <TrustSection
        indexLabel="05 // RATE LIMITS, VERSIONING & DEPRECATION"
        heading="Quota Policy and v1 Lifecycle"
      >
        <div id="versioning-and-deprecation">
          <TrustProse>
            <p style={{ margin: 0 }}>
              Public discovery endpoints (<InlineCode>/api</InlineCode>, <InlineCode>/api/v1/tools</InlineCode>,{' '}
              <InlineCode>/api/health</InlineCode>, <InlineCode>/api/system/hardware</InlineCode>) allow 120 requests per
              minute per IP. Media processing routes allow 10–60 requests per minute depending on compute weight and return{' '}
              <InlineCode>Retry-After</InlineCode> and <InlineCode>X-RateLimit-*</InlineCode> headers.
            </p>
            <p style={{ margin: 0 }}>
              The <InlineCode>/api/v1/*</InlineCode> namespace follows additive backwards compatibility; breaking changes
              will introduce <InlineCode>/api/v2/*</InlineCode> with at least 90 days advance notice.
            </p>
          </TrustProse>
        </div>
      </TrustSection>
    </TrustPageShell>
  );
}
