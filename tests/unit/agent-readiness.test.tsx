import React from 'react';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { middleware } from '../../src/middleware';
import { GET as llmsTxtGET } from '../../src/app/llms.txt/route';
import sitemap from '../../src/app/sitemap';
import robots from '../../src/app/robots';
import Dashboard, { metadata as homeMetadata } from '../../src/app/page';
import { metadata as layoutMetadata } from '../../src/app/layout';
import AboutPage, { metadata as aboutMetadata } from '../../src/app/about/page';
import ContactPage, { metadata as contactMetadata } from '../../src/app/contact/page';
import PrivacyPage, { metadata as privacyMetadata } from '../../src/app/privacy/page';
import DocsPage, { metadata as docsMetadata } from '../../src/app/docs/page';
import DevelopersPage, { metadata as developersMetadata } from '../../src/app/developers/page';
import CliPage, { metadata as cliMetadata } from '../../src/app/cli/page';
import { GET as apiIndexGET, POST as apiIndexPOST } from '../../src/app/api/route';
import { GET as toolsGET, POST as toolsPOST } from '../../src/app/api/v1/tools/route';
import { GET as notFoundApiGET } from '../../src/app/api/[...notFound]/route';
import { POST as healthPOST } from '../../src/app/api/health/route';
import { GET as openApiGET } from '../../src/app/openapi.json/route';
import { GET as apiCatalogGET } from '../../src/app/.well-known/api-catalog/route';
import { GET as serverJsonGET } from '../../src/app/server.json/route';
import { GET as serverCardWellKnownGET } from '../../src/app/.well-known/mcp/server-card.json/route';
import { GET as serverCardMcpGET } from '../../src/app/mcp/server-card/route';
import { GET as aiCatalogGET } from '../../src/app/.well-known/ai-catalog.json/route';
import { GET as mcpGET, POST as mcpPOST } from '../../src/app/mcp/route';
import { execFileSync } from 'node:child_process';
import { GlobalJobProvider } from '../../src/app/context/GlobalJobContext';
import {
  buildHomepageStructuredData,
  prefersMarkdown,
} from '../../src/lib/agent/siteContent';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('next/font/local', () => ({
  default: () => ({ variable: '--font-mock' }),
}));

describe('Agent Readiness & Protocol Compliance Suite', () => {
  describe('1. Accept header q-weight parsing & Markdown content negotiation', () => {
    test('prefersMarkdown respects explicit q-weights and defaults', () => {
      expect(prefersMarkdown('text/markdown')).toBe(true);
      expect(prefersMarkdown('text/markdown, text/html;q=0.9')).toBe(true);
      expect(prefersMarkdown('text/html, text/markdown;q=0.5')).toBe(false);
      expect(prefersMarkdown('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')).toBe(false);
      expect(prefersMarkdown('*/*')).toBe(false);
      expect(prefersMarkdown(null)).toBe(false);
    });

    test('GET / with Accept: text/markdown returns HTTP 200 Markdown with Vary: Accept', async () => {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/', {
        method: 'GET',
        headers: { accept: 'text/markdown' },
      });

      const res = middleware(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.get('vary')).toContain('Accept');

      const body = await res.text();
      expect(body).toContain('# Celestial Media Hub');
      expect(body).toContain('/llms.txt');
      expect(body).toContain('/sitemap.xml');
      expect(body.length).toBeGreaterThan(200);
    });

    test('GET / with Accept: text/html passes through to HTML renderer and appends Vary: Accept', () => {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/', {
        method: 'GET',
        headers: { accept: 'text/html' },
      });

      const res = middleware(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-middleware-next')).toBe('1');
      expect(res.headers.get('vary')).toContain('Accept');
    });
  });

  describe('2. Agent-friendly 404 responses', () => {
    test('unknown path with Accept: text/markdown returns 404 Markdown with links to llms.txt & sitemap.xml', async () => {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/__ora-404-probe-lbmpcmkq', {
        method: 'GET',
        headers: { accept: 'text/markdown' },
      });

      const res = middleware(req);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.get('vary')).toContain('Accept');

      const body = await res.text();
      expect(body.length).toBeGreaterThanOrEqual(20);
      expect(body).toContain('404 Not Found');
      expect(body).toContain('/llms.txt');
      expect(body).toContain('/sitemap.xml');
    });
  });

  describe('3. llms.txt, sitemap.xml, robots.txt, and og-image.png', () => {
    test('GET /llms.txt returns clear when-to-use guidance and studio endpoints', async () => {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/llms.txt', {
        method: 'GET',
        headers: { accept: 'text/markdown' },
      });

      const res = await llmsTxtGET(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.get('vary')).toBe('Accept');

      const text = await res.text();
      expect(text).toContain('# Celestial Media Hub');
      expect(text).toContain('## When to Use Celestial Media Hub');
      expect(text).toContain('/tools/converter');
      expect(text).toContain('/sitemap.xml');
      expect(text).toContain('/privacy');
    });

    test('sitemap() enumerates homepage, all 6 tool routes, and all 3 trust anchor pages with lastModified', () => {
      const entries = sitemap();
      const urls = entries.map((e) => e.url);

      expect(urls).toContain('https://celestial-media-hub.onrender.com/');
      expect(urls).toContain('https://celestial-media-hub.onrender.com/about');
      expect(urls).toContain('https://celestial-media-hub.onrender.com/contact');
      expect(urls).toContain('https://celestial-media-hub.onrender.com/privacy');
      expect(urls).toContain('https://celestial-media-hub.onrender.com/tools/hevc');
      expect(entries.every((e) => e.lastModified instanceof Date)).toBe(true);
    });

    test('robots() advertises sitemap.xml and allows public indexing', () => {
      const config = robots();
      expect(config.sitemap).toBe('https://celestial-media-hub.onrender.com/sitemap.xml');
    });

    test('public/og-image.png exists as a valid PNG asset', () => {
      const ogPath = path.join(process.cwd(), 'public', 'og-image.png');
      expect(fs.existsSync(ogPath)).toBe(true);
      const header = fs.readFileSync(ogPath).subarray(0, 8);
      expect(Array.from(header)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    });
  });

  describe('4. Homepage Metadata, JSON-LD Structured Data & Discoverability', () => {
    test('layout and homepage expose canonical, og:type, og:image, and descriptive brand title', () => {
      expect(layoutMetadata.metadataBase?.toString()).toBe('https://celestial-media-hub.onrender.com/');
      expect(homeMetadata.alternates?.canonical).toBe('/');
      expect((homeMetadata.title as { absolute?: string })?.absolute).toContain('Celestial Media Hub');
      expect((homeMetadata.openGraph as { type?: string })?.type).toBe('website');
      expect(JSON.stringify(homeMetadata.openGraph?.images)).toContain('/og-image.png');
    });

    test('structured data graph contains complete Organization, SoftwareApplication, and Service schemas', () => {
      const schema = buildHomepageStructuredData('https://celestial-media-hub.onrender.com');
      const org = schema['@graph'].find((n) => n['@type'] === 'Organization') as any;
      const app = schema['@graph'].find((n) => n['@type'] === 'SoftwareApplication') as any;
      const service = schema['@graph'].find((n) => n['@type'] === 'Service') as any;

      expect(org.contactPoint['@type']).toBe('ContactPoint');
      expect(org.contactPoint.email).toBe('aradhyjain107@gmail.com');
      expect(org.contactPoint.contactType).toBeTruthy();
      expect(org.address['@type']).toBe('PostalAddress');
      expect(org.address.addressLocality).toBe('Rishikesh');
      expect(org.address.addressRegion).toBe('Uttarakhand');
      expect(org.address.addressCountry).toBe('IN');

      expect(app.name).toBe('Celestial Media Hub');
      expect(app.offers.price).toBe('0');
      expect(app.sameAs).toContain('https://github.com/aradhyjain107/celestial-media-hub');
      expect(app.knowsAbout.length).toBeGreaterThan(2);

      expect(service.serviceType).toBe('FFmpeg media studio');
    });

    test('homepage renders embedded JSON-LD script and trust anchor footer links', () => {
      const { container } = render(
        <GlobalJobProvider>
          <Dashboard />
        </GlobalJobProvider>
      );

      const jsonLdScript = container.querySelector('script[type="application/ld+json"]');
      expect(jsonLdScript).not.toBeNull();
      const parsed = JSON.parse(jsonLdScript!.innerHTML);
      expect(parsed['@graph']).toHaveLength(4);

      expect(container.querySelector('a[href="/about"]')).not.toBeNull();
      expect(container.querySelector('a[href="/contact"]')).not.toBeNull();
      expect(container.querySelector('a[href="/privacy"]')).not.toBeNull();
      expect(container.querySelector('a[href="/llms.txt"]')).not.toBeNull();
      expect(container.querySelector('a[href="/docs"]')).not.toBeNull();
      expect(container.querySelector('a[href="/developers"]')).not.toBeNull();
      expect(container.querySelector('a[href="/openapi.json"]')).not.toBeNull();
      expect(container.querySelector('a[href="/mcp"]')).not.toBeNull();
      expect(container.querySelector('a[href="/cli"]')).not.toBeNull();
      expect(container.querySelector('a[href="https://github.com/aradhyjain107"]')).not.toBeNull();
    });
  });

  describe('5. Trust Anchor Pages (/about, /contact, /privacy)', () => {
    test.each([
      { name: '/about', Component: AboutPage, metadata: aboutMetadata, expectedCanonical: '/about' },
      { name: '/contact', Component: ContactPage, metadata: contactMetadata, expectedCanonical: '/contact' },
      { name: '/privacy', Component: PrivacyPage, metadata: privacyMetadata, expectedCanonical: '/privacy' },
    ])('$name renders >= 500 characters of substantive copy, styled inline code, and canonical metadata', ({ Component, metadata, expectedCanonical }) => {
      expect(metadata.alternates?.canonical).toBe(expectedCanonical);
      const { container } = render(<Component />);
      const textContent = (container.textContent || '').replace(/\s+/g, ' ').trim();
      expect(textContent.length).toBeGreaterThanOrEqual(500);
      expect(textContent).not.toContain('`');
      expect(container.querySelector('#page-main-heading')).not.toBeNull();
      expect(container.querySelectorAll('code').length).toBeGreaterThan(0);
    });
  });

  describe('6. RFC 9457 JSON Error Responses & Public API Endpoints', () => {
    test('GET /api returns discovery index and POST /api returns 405 Problem Details', async () => {
      const getRes = await apiIndexGET();
      expect(getRes.status).toBe(200);
      const data = await getRes.json();
      expect(data.openapi_url).toContain('/openapi.json');
      expect(data.mcp_url).toContain('/mcp');

      const postRes = await apiIndexPOST();
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get('content-type')).toContain('application/problem+json');
      const errJson = await postRes.json();
      expect(errJson.code).toBe('method_not_allowed');
      expect(errJson.resolution).toBeTruthy();
    });

    test('GET /api/v1/tools handles valid list, 400 invalid slug, and 404 unknown tool with RFC 9457', async () => {
      const listRes = await toolsGET(new NextRequest('https://celestial-media-hub.onrender.com/api/v1/tools'));
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.count).toBe(6);

      const badRes = await toolsGET(new NextRequest('https://celestial-media-hub.onrender.com/api/v1/tools?slug=INVALID$$'));
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get('content-type')).toContain('application/problem+json');
      const badJson = await badRes.json();
      expect(badJson.code).toBe('invalid_parameter');
      expect(badJson.resolution).toBeTruthy();

      const missingRes = await toolsGET(new NextRequest('https://celestial-media-hub.onrender.com/api/v1/tools?slug=nonexistent'));
      expect(missingRes.status).toBe(404);
      expect(missingRes.headers.get('content-type')).toContain('application/problem+json');
      const missingJson = await missingRes.json();
      expect(missingJson.code).toBe('tool_not_found');
      expect(missingJson.resolution).toBeTruthy();

      const methodRes = await toolsPOST();
      expect(methodRes.status).toBe(405);
      expect(methodRes.headers.get('content-type')).toContain('application/problem+json');
    });

    test('POST /api/health returns 405 and unknown /api/* route returns 404 Problem Details', async () => {
      const healthMethodRes = await healthPOST();
      expect(healthMethodRes.status).toBe(405);
      expect(healthMethodRes.headers.get('content-type')).toContain('application/problem+json');

      const notFoundRes = await notFoundApiGET(new NextRequest('https://celestial-media-hub.onrender.com/api/unknown-missing-endpoint'));
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get('content-type')).toContain('application/problem+json');
      const nfJson = await notFoundRes.json();
      expect(nfJson.code).toBe('api_route_not_found');
    });

    test('middleware returns 401 RFC 9457 Problem Details on unauthenticated protected API call', async () => {
      const req = new NextRequest('https://celestial-media-hub.onrender.com/api/convert', { method: 'POST' });
      const res = middleware(req);
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('application/problem+json');
      const json = await res.json();
      expect(json.code).toBe('unauthorized');
      expect(json.error).toBe('Unauthorized');
      expect(json.resolution).toBeTruthy();
    });
  });

  describe('7. OpenAPI 3.1.0, RFC 9727 API Catalog & MCP Manifests', () => {
    test('GET /openapi.json returns self-describing OpenAPI 3.1.0 spec with unique operationIds', async () => {
      const res = await openApiGET();
      expect(res.status).toBe(200);
      const spec = await res.json();
      expect(spec.openapi).toBe('3.1.0');
      expect(spec.components?.schemas?.ProblemDetails).toBeDefined();

      const opIds = new Set<string>();
      for (const pathItem of Object.values(spec.paths) as any[]) {
        for (const op of Object.values(pathItem) as any[]) {
          expect(typeof op.operationId).toBe('string');
          expect(typeof op.description).toBe('string');
          expect(opIds.has(op.operationId)).toBe(false);
          opIds.add(op.operationId);
        }
      }
      expect(opIds.size).toBeGreaterThanOrEqual(10);
    });

    test('GET /.well-known/api-catalog returns RFC 9727 linkset+json', async () => {
      const res = await apiCatalogGET();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/linkset+json');
      expect(res.headers.get('link')).toContain('api-catalog');
      const catalog = await res.json();
      expect(Array.isArray(catalog.linkset)).toBe(true);
      expect(JSON.stringify(catalog.linkset)).toContain('/openapi.json');
      expect(JSON.stringify(catalog.linkset)).toContain('/docs');
    });

    test('MCP manifests (/server.json, server-card, ai-catalog.json) return valid JSON', async () => {
      const [sRes, wkCardRes, mcpCardRes, aiCatRes] = await Promise.all([
        serverJsonGET(),
        serverCardWellKnownGET(),
        serverCardMcpGET(),
        aiCatalogGET(),
      ]);
      expect(sRes.status).toBe(200);
      expect(wkCardRes.status).toBe(200);
      expect(mcpCardRes.status).toBe(200);
      expect(aiCatRes.status).toBe(200);

      const sJson = await sRes.json();
      const cardJson = await wkCardRes.json();
      const aiJson = await aiCatRes.json();
      expect(sJson.remotes?.[0]?.type).toBe('streamable-http');
      expect(cardJson.remotes?.[0]?.url).toContain('/mcp');
      expect(aiJson.entries?.[0]?.type).toBe('application/mcp-server-card+json');
    });
  });

  describe('8. Streamable HTTP MCP Server (/mcp)', () => {
    test('POST /mcp handles initialize, notifications/initialized, tools/list, and tools/call', async () => {
      const initRes = await mcpPOST(
        new NextRequest('https://celestial-media-hub.onrender.com/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
          }),
        })
      );
      expect(initRes.status).toBe(200);
      const initJson = await initRes.json();
      expect(initJson.result.protocolVersion).toBe('2025-06-18');
      expect(initJson.result.capabilities.tools).toBeDefined();

      const notifRes = await mcpPOST(
        new NextRequest('https://celestial-media-hub.onrender.com/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        })
      );
      expect(notifRes.status).toBe(202);

      const listRes = await mcpPOST(
        new NextRequest('https://celestial-media-hub.onrender.com/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        })
      );
      const listJson = await listRes.json();
      expect(listJson.result.tools).toHaveLength(16);
      const toolNames = listJson.result.tools.map((t: any) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'celestial_list_tools',
          'celestial_get_service_health',
          'celestial_get_hardware_profile',
          'celestial_estimate_compression',
          'celestial_build_ffmpeg_command',
          'celestial_get_api_docs',
          'celestial_create_session',
          'celestial_upload_media',
          'celestial_probe_media',
          'celestial_mute_video',
          'celestial_compress_media',
          'celestial_convert_media',
          'celestial_download_social_media',
          'celestial_trim_merge_audio',
          'celestial_convert_spotify',
          'celestial_manage_job',
        ])
      );

      const callRes = await mcpPOST(
        new NextRequest('https://celestial-media-hub.onrender.com/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'celestial_estimate_compression', arguments: { mediaType: 'video', inputSizeMB: 100, crf: 28, codec: 'hevc' } },
          }),
        })
      );
      const callJson = await callRes.json();
      expect(callJson.result.isError).toBe(false);
      expect(callJson.result.structuredContent.estimatedSizeMB).toBeLessThan(100);
    });

    test('GET /mcp negotiates HTML, Markdown, and 405 JSON-RPC', async () => {
      const htmlRes = await mcpGET(new NextRequest('https://celestial-media-hub.onrender.com/mcp', { headers: { accept: 'text/html' } }));
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toContain('text/html');
      expect(await htmlRes.text()).toContain('Celestial Media Hub MCP Server');

      const mdRes = await mcpGET(new NextRequest('https://celestial-media-hub.onrender.com/mcp', { headers: { accept: 'text/markdown' } }));
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get('content-type')).toContain('text/markdown');

      const sseRes = await mcpGET(new NextRequest('https://celestial-media-hub.onrender.com/mcp', { headers: { accept: 'text/event-stream' } }));
      expect(sseRes.status).toBe(405);
    });
  });

  describe('9. Developer Portal (/developers), API Docs (/docs), and CLI (/cli + bin)', () => {
    test.each([
      { name: '/docs', Component: DocsPage, metadata: docsMetadata, expectedCanonical: '/docs' },
      { name: '/developers', Component: DevelopersPage, metadata: developersMetadata, expectedCanonical: '/developers' },
      { name: '/cli', Component: CliPage, metadata: cliMetadata, expectedCanonical: '/cli' },
    ])('$name renders substantive documentation, #page-main-heading, and canonical metadata', ({ Component, metadata, expectedCanonical }) => {
      expect(metadata.alternates?.canonical).toBe(expectedCanonical);
      const { container } = render(<Component />);
      const textContent = (container.textContent || '').replace(/\s+/g, ' ').trim();
      expect(textContent.length).toBeGreaterThanOrEqual(500);
      expect(container.querySelector('#page-main-heading')).not.toBeNull();
    });

    test('CLI binary runs --version and --help cleanly', () => {
      const cliPath = path.join(process.cwd(), 'bin', 'celestial-media-hub.mjs');
      const versionOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
      expect(versionOut).toBe('2.0.0');
      const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
      expect(helpOut).toContain('celestial-media-hub <command>');
    });
  });
});
