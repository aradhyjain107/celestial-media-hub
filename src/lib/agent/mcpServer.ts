import { STUDIO_TOOLS, getSiteIdentity, getSiteUrl, renderLlmsTxt } from './siteContent';
import { buildOpenApiSpec } from './openapiSpec';
import { getServerHardwareProfile } from '../system/serverHardwareProfiler';
import { readMemoryTelemetry } from '../system/workloadGovernor';

export const SUPPORTED_MCP_PROTOCOLS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOLS = [
  {
    name: 'celestial_list_tools',
    title: 'List Celestial Media Hub Tools',
    description:
      'List all six Celestial Media Hub media tools (muter, hevc, converter, youtube, trimmer, spotify) or inspect one tool by slug.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slug: {
          type: 'string',
          enum: ['muter', 'hevc', 'converter', 'youtube', 'trimmer', 'spotify'],
          description: 'Optional lowercase tool slug to inspect.',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_get_service_health',
    title: 'Get Service Health',
    description: 'Read live server uptime, RSS memory status, runtime versions, and tool route readiness.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_get_hardware_profile',
    title: 'Get Hardware Encoder Profile',
    description:
      'Inspect host FFmpeg encoders and GPU acceleration availability (VideoToolbox, NVENC, QSV vs CPU software fallback).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_estimate_compression',
    title: 'Estimate Media Compression Size',
    description:
      'Estimate compressed output size and savings percentage for video, audio, or photo compression settings.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaType', 'inputSizeMB'],
      properties: {
        mediaType: {
          type: 'string',
          enum: ['video', 'audio', 'image'],
          description: 'Media category.',
        },
        inputSizeMB: {
          type: 'number',
          minimum: 0.01,
          maximum: 50000,
          description: 'Input file size in megabytes.',
        },
        codec: {
          type: 'string',
          enum: ['hevc', 'h264', 'av1', 'vp9', 'mp3', 'aac', 'ogg', 'flac', 'webp', 'jpeg', 'png', 'avif'],
          description: 'Target codec or image format.',
        },
        crf: {
          type: 'integer',
          minimum: 18,
          maximum: 35,
          description: 'Video Constant Rate Factor (18 = highest quality, 35 = smallest file).',
        },
        audioBitrateKbps: {
          type: 'integer',
          enum: [64, 96, 128, 192, 256, 320],
          description: 'Target lossy audio bitrate in kbps.',
        },
        imageQuality: {
          type: 'integer',
          minimum: 10,
          maximum: 100,
          description: 'Target image quality percentage (10-100).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_build_ffmpeg_command',
    title: 'Build Safe FFmpeg Command',
    description:
      'Generate a safe argument-vector FFmpeg command for convert, compress, mute, or trim workflows.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['workflow', 'inputFilename'],
      properties: {
        workflow: {
          type: 'string',
          enum: ['convert', 'compress', 'mute', 'trim'],
          description: 'Target media workflow.',
        },
        inputFilename: {
          type: 'string',
          minLength: 1,
          maxLength: 180,
          description: 'Input filename (basename only, no path traversal).',
        },
        outputFormat: {
          type: 'string',
          enum: ['mp4', 'mkv', 'mov', 'webm', 'mp3', 'aac', 'm4a', 'flac', 'wav', 'webp', 'png', 'jpg'],
          description: 'Target output container/extension.',
        },
        videoCodec: {
          type: 'string',
          enum: ['hevc', 'h264', 'av1', 'vp9'],
          description: 'Video codec for compress workflow.',
        },
        crf: {
          type: 'integer',
          minimum: 18,
          maximum: 35,
          description: 'CRF value for compress workflow.',
        },
        startTimeSec: {
          type: 'number',
          minimum: 0,
          description: 'Optional start offset in seconds for trim workflow.',
        },
        endTimeSec: {
          type: 'number',
          minimum: 0,
          description: 'Optional end timestamp in seconds for trim workflow.',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_get_api_docs',
    title: 'Get API & Integration Docs',
    description:
      'Retrieve Celestial Media Hub API authentication, endpoints, RFC 9457 error handling, MCP, or CLI integration docs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: {
          type: 'string',
          enum: ['overview', 'authentication', 'endpoints', 'errors', 'mcp', 'cli'],
          description: 'Documentation section to return.',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

function sanitizeBasename(raw: string): string {
  const trimmed = raw.trim().replace(/^.*[\\/]/, '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return trimmed || 'input.mp4';
}

function estimateCompressionTool(args: Record<string, any>) {
  const mediaType = args.mediaType;
  const inputSizeMB = Number(args.inputSizeMB);
  if (!['video', 'audio', 'image'].includes(mediaType) || !Number.isFinite(inputSizeMB) || inputSizeMB <= 0) {
    return {
      ok: false as const,
      error: 'mediaType must be video|audio|image and inputSizeMB must be > 0.',
    };
  }

  let ratio = 0.55;
  if (mediaType === 'video') {
    const crf = Number.isFinite(Number(args.crf)) ? Math.min(35, Math.max(18, Number(args.crf))) : 28;
    const codec = typeof args.codec === 'string' ? args.codec : 'hevc';
    const baseRatio = Math.max(0.18, Math.min(0.88, 1 - (crf - 16) * 0.032));
    const codecFactor = codec === 'av1' ? 0.82 : codec === 'hevc' ? 0.9 : codec === 'vp9' ? 0.94 : 1.05;
    ratio = Math.max(0.15, Math.min(0.95, baseRatio * codecFactor));
  } else if (mediaType === 'audio') {
    const codec = typeof args.codec === 'string' ? args.codec : 'mp3';
    if (codec === 'flac') {
      ratio = 0.65;
    } else {
      const kbps = Number.isFinite(Number(args.audioBitrateKbps)) ? Number(args.audioBitrateKbps) : 128;
      ratio = Math.max(0.12, Math.min(0.9, kbps / 320));
    }
  } else {
    const codec = typeof args.codec === 'string' ? args.codec : 'webp';
    const quality = Number.isFinite(Number(args.imageQuality)) ? Math.min(100, Math.max(10, Number(args.imageQuality))) : 80;
    ratio = codec === 'png' ? 0.85 : Math.max(0.15, Math.min(0.92, (quality / 100) * (codec === 'avif' ? 0.5 : 0.72)));
  }

  const estimatedSizeMB = Number((inputSizeMB * ratio).toFixed(2));
  const savingsPercent = Math.round((1 - ratio) * 100);
  return {
    ok: true as const,
    data: {
      mediaType,
      inputSizeMB,
      estimatedSizeMB,
      savingsPercent,
      note: 'Heuristic estimate; actual output depends on source entropy and motion complexity.',
    },
  };
}

function buildFfmpegCommandTool(args: Record<string, any>) {
  const workflow = args.workflow;
  const rawName = typeof args.inputFilename === 'string' ? args.inputFilename : '';
  if (!['convert', 'compress', 'mute', 'trim'].includes(workflow) || !rawName.trim()) {
    return {
      ok: false as const,
      error: 'workflow (convert|compress|mute|trim) and inputFilename are required.',
    };
  }

  const safeInput = sanitizeBasename(rawName);
  const dotIdx = safeInput.lastIndexOf('.');
  const stem = dotIdx > 0 ? safeInput.slice(0, dotIdx) : safeInput;
  const origExt = dotIdx > 0 ? safeInput.slice(dotIdx + 1).toLowerCase() : 'mp4';
  const outExt = typeof args.outputFormat === 'string' ? args.outputFormat : workflow === 'trim' ? 'mp3' : origExt;
  const outName = `${workflow}_${stem}.${outExt}`;

  let argv: string[] = [];
  if (workflow === 'mute') {
    argv = ['ffmpeg', '-i', safeInput, '-map', '0:v:0?', '-c:v', 'copy', '-an', '-movflags', '+faststart', '-y', outName];
  } else if (workflow === 'compress') {
    const crf = Number.isFinite(Number(args.crf)) ? Math.min(35, Math.max(18, Number(args.crf))) : 28;
    const codec = typeof args.videoCodec === 'string' ? args.videoCodec : 'hevc';
    const encoder = codec === 'h264' ? 'libx264' : codec === 'av1' ? 'libaom-av1' : codec === 'vp9' ? 'libvpx-vp9' : 'libx265';
    argv = ['ffmpeg', '-i', safeInput, '-c:v', encoder, '-crf', String(crf), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', `${stem}_compressed.mp4`];
  } else if (workflow === 'trim') {
    argv = ['ffmpeg', '-i', safeInput];
    if (args.startTimeSec !== undefined) argv.push('-ss', String(Number(args.startTimeSec)));
    if (args.endTimeSec !== undefined) argv.push('-to', String(Number(args.endTimeSec)));
    argv.push('-c:a', outExt === 'flac' ? 'flac' : outExt === 'wav' ? 'pcm_s16le' : 'libmp3lame', '-y', outName);
  } else {
    argv = ['ffmpeg', '-i', safeInput, '-c:v', 'libx264', '-preset', 'medium', '-c:a', 'aac', '-movflags', '+faststart', '-y', outName];
  }

  return {
    ok: true as const,
    data: {
      workflow,
      argv,
      shellPreview: argv.join(' '),
    },
  };
}

function getDocsSection(section: string | undefined, siteUrl: string) {
  const id = getSiteIdentity(siteUrl);
  const sections: Record<string, any> = {
    overview: {
      title: `${id.name} API Overview`,
      docsUrl: `${siteUrl}/docs`,
      developerPortalUrl: `${siteUrl}/developers`,
      openApiUrl: `${siteUrl}/openapi.json`,
      apiCatalogUrl: `${siteUrl}/.well-known/api-catalog`,
      mcpUrl: `${siteUrl}/mcp`,
    },
    authentication: {
      scheme: 'HS256 Bearer JWT or auth_token cookie',
      bootstrapEndpoint: `GET ${siteUrl}/api/auth/session`,
      publicEndpoints: ['/api', '/api/v1/tools', '/api/health', '/api/system/hardware', '/openapi.json', '/mcp'],
    },
    endpoints: {
      discovery: `${siteUrl}/api`,
      tools: `${siteUrl}/api/v1/tools`,
      health: `${siteUrl}/api/health`,
      hardware: `${siteUrl}/api/system/hardware`,
      mediaProcessing: ['/api/convert', '/api/compress', '/api/compress/estimate', '/api/mute', '/api/audio-trim', '/api/youtube', '/api/spotify-convert', '/api/download'],
    },
    errors: {
      format: 'RFC 9457 application/problem+json',
      requiredFields: ['type', 'title', 'status', 'detail', 'instance', 'code', 'resolution'],
    },
    mcp: {
      transport: 'Streamable HTTP',
      endpoint: `${siteUrl}/mcp`,
      serverCard: `${siteUrl}/.well-known/mcp/server-card.json`,
      registryManifest: `${siteUrl}/server.json`,
    },
    cli: {
      pageUrl: `${siteUrl}/cli`,
      binary: 'celestial-media-hub',
      localUsage: 'node bin/celestial-media-hub.mjs tools --json',
      npxUsage: `npx --yes github:aradhyjain107/celestial-media-hub tools --url ${siteUrl} --json`,
    },
  };

  if (section && Object.prototype.hasOwnProperty.call(sections, section)) {
    // eslint-disable-next-line security/detect-object-injection
    return sections[section];
  }
  return sections;
}

export async function handleMcpJsonRpc(
  payload: JsonRpcRequest,
  siteUrl = getSiteUrl()
): Promise<JsonRpcResponse | null> {
  if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: payload?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' },
    };
  }

  const isNotification = payload.id === undefined || payload.id === null && payload.method.startsWith('notifications/');
  if (payload.method === 'notifications/initialized' || (payload.id === undefined && payload.method.startsWith('notifications/'))) {
    return null;
  }

  const id = payload.id ?? null;
  const params = payload.params && typeof payload.params === 'object' ? payload.params : {};

  if (payload.method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
    const negotiated = (SUPPORTED_MCP_PROTOCOLS as readonly string[]).includes(requestedVersion)
      ? requestedVersion
      : '2025-06-18';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: 'io.github.aradhyjain107/celestial-media-hub',
          title: 'Celestial Media Hub MCP Server',
          version: '2.0.0',
        },
        instructions:
          'Use celestial_list_tools to discover FFmpeg/yt-dlp tools, celestial_get_hardware_profile to check host encoders, celestial_estimate_compression for target savings, celestial_build_ffmpeg_command for argument vectors, and celestial_get_api_docs for integration details.',
      },
    };
  }

  if (payload.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (payload.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (payload.method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    if (toolName === 'celestial_list_tools') {
      const slug = typeof args.slug === 'string' ? args.slug : undefined;
      if (slug) {
        const found = STUDIO_TOOLS.find((t) => t.slug === slug);
        if (!found) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Unknown tool slug "${slug}". Valid slugs: muter, hevc, converter, youtube, trimmer, spotify.` }],
              isError: true,
            },
          };
        }
        const payloadObj = { tool: { ...found, url: `${siteUrl}${found.path}` } };
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payloadObj, null, 2) }],
            structuredContent: payloadObj,
            isError: false,
          },
        };
      }
      const payloadObj = { count: STUDIO_TOOLS.length, tools: STUDIO_TOOLS.map((t) => ({ ...t, url: `${siteUrl}${t.path}` })) };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payloadObj, null, 2) }],
          structuredContent: payloadObj,
          isError: false,
        },
      };
    }

    if (toolName === 'celestial_get_service_health') {
      const mem = readMemoryTelemetry();
      const memWarn = mem.constrained
        ? (mem.usageRatio > 0.82 || mem.rssMB > Math.round(mem.limitMB * 0.82))
        : mem.rssMB > 1200;
      const payloadObj = {
        status: memWarn ? 'degraded' : 'ok',
        uptime: Math.round(process.uptime() * 10) / 10,
        memoryMB: mem.rssMB,
        memoryLimitMB: mem.limitMB,
        constrained: mem.constrained,
        nodeVersion: process.version,
        timestamp: new Date().toISOString(),
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payloadObj, null, 2) }],
          structuredContent: payloadObj,
          isError: false,
        },
      };
    }

    if (toolName === 'celestial_get_hardware_profile') {
      const profile = await getServerHardwareProfile();
      const payloadObj = { profile, timestamp: new Date().toISOString() };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payloadObj, null, 2) }],
          structuredContent: payloadObj,
          isError: false,
        },
      };
    }

    if (toolName === 'celestial_estimate_compression') {
      const est = estimateCompressionTool(args);
      if (!est.ok) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: est.error }], isError: true },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(est.data, null, 2) }],
          structuredContent: est.data,
          isError: false,
        },
      };
    }

    if (toolName === 'celestial_build_ffmpeg_command') {
      const cmd = buildFfmpegCommandTool(args);
      if (!cmd.ok) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: cmd.error }], isError: true },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(cmd.data, null, 2) }],
          structuredContent: cmd.data,
          isError: false,
        },
      };
    }

    if (toolName === 'celestial_get_api_docs') {
      const section = typeof args.section === 'string' ? args.section : undefined;
      const docs = getDocsSection(section, siteUrl);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(docs, null, 2) }],
          structuredContent: docs,
          isError: false,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown tool: ${toolName}` },
    };
  }

  if (payload.method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: 'celestial://docs/llms.txt',
            name: 'llms.txt',
            description: 'Celestial Media Hub agent instructions and tool directory.',
            mimeType: 'text/markdown',
          },
          {
            uri: 'celestial://api/openapi.json',
            name: 'OpenAPI 3.1.0 Spec',
            description: 'Self-describing OpenAPI 3.1 specification for Celestial Media Hub.',
            mimeType: 'application/json',
          },
          {
            uri: 'celestial://docs/api-reference',
            name: 'API Reference Summary',
            description: 'Authentication, endpoint summary, and RFC 9457 error codes.',
            mimeType: 'application/json',
          },
        ],
      },
    };
  }

  if (payload.method === 'resources/read') {
    const uri = typeof params.uri === 'string' ? params.uri : '';
    if (uri === 'celestial://docs/llms.txt') {
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'text/markdown', text: renderLlmsTxt(siteUrl) }] },
      };
    }
    if (uri === 'celestial://api/openapi.json') {
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(buildOpenApiSpec(siteUrl), null, 2) }] },
      };
    }
    if (uri === 'celestial://docs/api-reference') {
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(getDocsSection(undefined, siteUrl), null, 2) }] },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    };
  }

  if (isNotification) {
    return null;
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${payload.method}` },
  };
}

export function renderMcpMarkdown(siteUrl = getSiteUrl()): string {
  return [
    '# Celestial Media Hub MCP Server',
    '',
    '> Streamable HTTP Model Context Protocol (MCP) endpoint for discovering Celestial Media Hub FFmpeg tools, inspecting host encoders, estimating compression savings, and generating safe FFmpeg commands.',
    '',
    '## Transport & Manifests',
    '',
    `- **Streamable HTTP Endpoint**: \`${siteUrl}/mcp\` (JSON-RPC 2.0 via \`POST\`)`,
    `- **MCP Server Card**: [${siteUrl}/.well-known/mcp/server-card.json](${siteUrl}/.well-known/mcp/server-card.json)`,
    `- **MCP Registry Manifest**: [${siteUrl}/server.json](${siteUrl}/server.json)`,
    `- **AI Catalog**: [${siteUrl}/.well-known/ai-catalog.json](${siteUrl}/.well-known/ai-catalog.json)`,
    '',
    '## Available MCP Tools',
    '',
    ...MCP_TOOLS.map((t) => `- \`${t.name}\`: ${t.description}`),
    '',
    '## Quick Connect',
    '',
    '```bash',
    `claude mcp add --transport http celestial-media-hub ${siteUrl}/mcp`,
    '```',
    '',
  ].join('\n');
}

export function renderMcpHtmlPage(siteUrl = getSiteUrl()): string {
  const toolsHtml = MCP_TOOLS.map(
    (t) => `<li><code>${t.name}</code> &mdash; ${t.description}</li>`
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Celestial Media Hub MCP Server — Streamable HTTP Model Context Protocol</title>
  <meta name="description" content="Connect Claude, ChatGPT, Cursor, or custom AI agents to Celestial Media Hub via Streamable HTTP MCP at /mcp." />
  <link rel="canonical" href="${siteUrl}/mcp" />
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #050505; color: #f4f4f5; line-height: 1.65; }
    main { max-width: 860px; margin: 0 auto; padding: 48px 24px; }
    h1 { font-size: 2.25rem; margin-bottom: 12px; color: #fff; }
    h2 { font-size: 1.25rem; margin-top: 32px; color: #ff5a00; }
    code, pre { font-family: ui-monospace, SFMono-Regular, monospace; background: #111115; border: 1px solid #27272a; border-radius: 4px; }
    code { padding: 2px 6px; color: #ffb38a; }
    pre { padding: 14px 16px; overflow-x: auto; }
    a { color: #ff5a00; }
    ul { padding-left: 20px; }
    li { margin-bottom: 8px; }
  </style>
</head>
<body>
  <main>
    <h1>Celestial Media Hub MCP Server</h1>
    <p>Streamable HTTP Model Context Protocol (MCP) server exposing Celestial Media Hub tool discovery, FFmpeg hardware inspection, compression estimation, and safe command generation.</p>
    <h2>Transport &amp; Discovery</h2>
    <ul>
      <li>Streamable HTTP POST endpoint: <code>${siteUrl}/mcp</code></li>
      <li>Server Card: <a href="${siteUrl}/.well-known/mcp/server-card.json">${siteUrl}/.well-known/mcp/server-card.json</a></li>
      <li>MCP Registry: <a href="${siteUrl}/server.json">${siteUrl}/server.json</a></li>
      <li>API Docs &amp; Sandbox: <a href="${siteUrl}/docs">${siteUrl}/docs</a> | <a href="${siteUrl}/developers">${siteUrl}/developers</a></li>
    </ul>
    <h2>Exposed Read-Only MCP Tools</h2>
    <ul>${toolsHtml}</ul>
    <h2>Connect via CLI</h2>
    <pre><code>claude mcp add --transport http celestial-media-hub ${siteUrl}/mcp</code></pre>
  </main>
</body>
</html>`;
}
