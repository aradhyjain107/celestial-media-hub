import { getSiteIdentity, getSiteUrl } from './siteContent';

const OPENAPI_SPEC_CACHE = new Map<string, ReturnType<typeof buildOpenApiSpecUncached>>();

export function buildOpenApiSpec(siteUrl = getSiteUrl()) {
  const cached = OPENAPI_SPEC_CACHE.get(siteUrl);
  if (cached) return cached;
  const spec = buildOpenApiSpecUncached(siteUrl);
  if (OPENAPI_SPEC_CACHE.size >= 8) {
    const firstKey = OPENAPI_SPEC_CACHE.keys().next().value;
    if (firstKey !== undefined) OPENAPI_SPEC_CACHE.delete(firstKey);
  }
  OPENAPI_SPEC_CACHE.set(siteUrl, spec);
  return spec;
}

function buildOpenApiSpecUncached(siteUrl = getSiteUrl()) {
  const id = getSiteIdentity(siteUrl);

  const problemErrorResponse = (description: string) => ({
    description,
    content: {
      'application/problem+json': {
        schema: {
          $ref: '#/components/schemas/ProblemDetails',
        },
      },
    },
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Celestial Media Hub Media Processing & Tool Catalog API',
      version: '2.0.0',
      description:
        'Self-describing REST, Server-Sent Events (SSE), and RFC 9457 Problem Details API for Celestial Media Hub — an open-source FFmpeg and yt-dlp media studio.',
      license: {
        name: 'MIT',
        url: `${id.repoUrl}/blob/main/LICENSE`,
      },
      contact: {
        name: `${id.name} Support`,
        url: `${siteUrl}/contact`,
        email: id.contactEmail,
      },
    },
    externalDocs: {
      description: 'Celestial Media Hub API Documentation, Authentication, and Error Reference',
      url: `${siteUrl}/docs`,
    },
    servers: [
      {
        url: siteUrl,
        description: 'Celestial Media Hub production server',
      },
    ],
    tags: [
      { name: 'Discovery', description: 'API index and machine-readable catalog discovery.' },
      { name: 'Tools', description: 'Public read-only studio tool catalog and capabilities.' },
      { name: 'System', description: 'Service health and FFmpeg encoder capability telemetry.' },
      { name: 'Authentication', description: 'Scoped HS256 JWT session bootstrap.' },
      { name: 'Media Processing', description: 'Authenticated FFmpeg and yt-dlp media pipelines.' },
    ],
    paths: {
      '/api': {
        get: {
          operationId: 'getApiDiscoveryIndex',
          summary: 'Get API discovery index',
          description:
            'Returns canonical discovery links for the Celestial Media Hub REST API, OpenAPI 3.1 specification, RFC 9727 API catalog, developer portal, MCP endpoint, and CLI.',
          tags: ['Discovery'],
          security: [],
          responses: {
            '200': {
              description: 'API discovery metadata',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiDiscoveryIndex' },
                },
              },
            },
            '405': problemErrorResponse('Method not allowed'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/v1/media/upload': {
        post: {
          operationId: 'uploadAgentMediaV1',
          summary: 'Stage a media file for agent REST or MCP processing',
          description:
            'Accepts multipart/form-data ("file") or application/octet-stream (with X-File-Name header) and returns a scoped mediaId and ffprobe stream metadata.',
          tags: ['Media Processing'],
          security: [{ BearerAuth: [] }],
          responses: {
            '201': { description: 'Staged media metadata including mediaId' },
            '400': problemErrorResponse('Missing or empty upload'),
            '401': problemErrorResponse('Authentication required'),
            '413': problemErrorResponse('Upload exceeds container limit'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/v1/jobs': {
        post: {
          operationId: 'createAgentMediaJobV1',
          summary: 'Execute any Celestial Media Hub video or audio tool as a managed job',
          description:
            'Dispatches mute, compress, convert (including Audio-to-Video visualizers and overlays), youtube/instagram, trim/merge, or spotify jobs with optional synchronous wait.',
          tags: ['Media Processing'],
          security: [{ BearerAuth: [] }],
          responses: {
            '200': { description: 'Job completed synchronously with authenticated download URLs' },
            '202': { description: 'Job still processing; poll GET /api/v1/jobs?jobId=...' },
            '400': problemErrorResponse('Invalid tool or parameters'),
            '401': problemErrorResponse('Authentication required'),
            '429': problemErrorResponse('Rate limit or workload limit exceeded'),
          },
        },
        get: {
          operationId: 'getAgentMediaJobsV1',
          summary: 'List or inspect managed agent media jobs',
          description:
            'Returns all jobs owned by the caller, or a single job snapshot when the optional jobId query parameter is supplied (BOLA-protected).',
          tags: ['Media Processing'],
          security: [{ BearerAuth: [] }],
          responses: {
            '200': { description: 'Job snapshot or list of owned jobs' },
            '401': problemErrorResponse('Authentication required'),
            '403': problemErrorResponse('Forbidden — job owned by another session'),
            '404': problemErrorResponse('Job not found or expired'),
          },
        },
        delete: {
          operationId: 'cancelAgentMediaJobV1',
          summary: 'Cancel a running managed media job',
          description:
            'Aborts the running FFmpeg or yt-dlp process for the specified jobId owned by the caller.',
          tags: ['Media Processing'],
          security: [{ BearerAuth: [] }],
          responses: {
            '200': { description: 'Job cancelled' },
            '401': problemErrorResponse('Authentication required'),
            '403': problemErrorResponse('Forbidden — job owned by another session'),
            '404': problemErrorResponse('Job not found or expired'),
          },
        },
      },
      '/api/v1/tools': {
        get: {
          operationId: 'listStudioToolsV1',
          summary: 'List or lookup Celestial Media Hub studio tools',
          description:
            'Public read-only endpoint returning all six FFmpeg/yt-dlp studio workflows, or a single tool matching the optional slug query parameter.',
          tags: ['Tools'],
          security: [],
          parameters: [
            {
              in: 'query',
              name: 'slug',
              required: false,
              description: 'Optional lowercase tool slug to filter by.',
              schema: {
                type: 'string',
                enum: ['muter', 'hevc', 'converter', 'youtube', 'trimmer', 'spotify'],
              },
            },
            {
              in: 'query',
              name: 'limit',
              required: false,
              description: 'Maximum number of tools to return when slug is omitted.',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
              },
            },
          ],
          responses: {
            '200': {
              description: 'List of matching studio tools',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ToolsCatalogResponse' },
                },
              },
            },
            '400': problemErrorResponse('Invalid query parameter'),
            '404': problemErrorResponse('Tool slug not found'),
            '405': problemErrorResponse('Method not allowed'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/health': {
        get: {
          operationId: 'getServiceHealth',
          summary: 'Get live service health and memory status',
          description:
            'Returns current uptime, RSS memory usage, Node/Next.js versions, and registered tool route readiness.',
          tags: ['System'],
          security: [],
          responses: {
            '200': {
              description: 'Live service health payload',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthStatus' },
                },
              },
            },
            '405': problemErrorResponse('Method not allowed'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/system/hardware': {
        get: {
          operationId: 'getHardwareCapabilities',
          summary: 'Inspect server FFmpeg and GPU encoder capabilities',
          description:
            'Probes the host environment for available FFmpeg hardware encoders (VideoToolbox, NVENC, QSV) versus CPU software fallback.',
          tags: ['System'],
          security: [],
          responses: {
            '200': {
              description: 'Server hardware encoder profile',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HardwareProfileResponse' },
                },
              },
            },
            '405': problemErrorResponse('Method not allowed'),
            '500': problemErrorResponse('Internal error probing hardware encoders'),
          },
        },
      },
      '/api/auth/session': {
        get: {
          operationId: 'issueAnonymousSession',
          summary: 'Issue or reuse a scoped HS256 JWT session',
          description:
            'Bootstraps a scoped user session token (returned in JSON and set as an HttpOnly cookie) required for BOLA-isolated media processing endpoints.',
          tags: ['Authentication'],
          security: [],
          responses: {
            '200': {
              description: 'Session JWT and scoped user identifier',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SessionResponse' },
                },
              },
            },
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/compress/estimate': {
        post: {
          operationId: 'estimateCompressionSavings',
          summary: 'Estimate compressed media output size',
          description:
            'Calculates estimated output byte size and savings percentage for video, audio, or photo compression settings without uploading the full payload.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CompressEstimateRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Estimated output size and compression ratio',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CompressEstimateResponse' },
                },
              },
            },
            '400': problemErrorResponse('Invalid estimation parameters'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/convert': {
        post: {
          operationId: 'convertMedia',
          summary: 'Convert media containers or synthesize Audio-to-Video',
          description:
            'Converts uploaded video, audio, image, or PDF inputs with automatic lossless stream-copy remuxing (-c copy) when compatible, streaming progress over SSE.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/ConvertMultipartRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events conversion progress and download URL',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': problemErrorResponse('Invalid conversion parameters'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/compress': {
        post: {
          operationId: 'compressMedia',
          summary: 'Batch compress video, audio, or images',
          description:
            'Compresses one or more uploaded media files into HEVC, H.264, AV1, VP9, MP3, AAC, OGG, FLAC, WebP, JPEG, PNG, or AVIF, streaming progress over SSE.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/CompressMultipartRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events compression progress and download URL',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': problemErrorResponse('Invalid compression parameters'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/mute': {
        post: {
          operationId: 'muteVideo',
          summary: 'Strip or silence audio tracks in video files',
          description:
            'Losslessly copies video streams while stripping audio (-an -c:v copy) or replacing the audio channel with silence, streaming progress over SSE.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/MuteMultipartRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events muting progress and download URL',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': problemErrorResponse('Invalid mute parameters'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/audio-trim': {
        post: {
          operationId: 'trimAudio',
          summary: 'Trim, fade, or concatenate audio clips',
          description:
            'Applies sub-second start/end cuts, fade-in/out envelopes, or crossfaded multi-track merging via FFmpeg, streaming progress over SSE.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/AudioTrimMultipartRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events audio trim progress and download URL',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': problemErrorResponse('Invalid trim parameters'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/youtube': {
        post: {
          operationId: 'extractYoutubeMedia',
          summary: 'Extract video or audio from public YouTube or Instagram URLs',
          description:
            'Validates public media URLs against SSRF rules and delegates extraction/transcoding to yt-dlp and FFmpeg, streaming progress over SSE.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/YoutubeExtractRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events download progress and artifact URL',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': problemErrorResponse('Invalid or unsafe URL'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/spotify-convert': {
        post: {
          operationId: 'extractSpotifyTracks',
          summary: 'Extract metadata or audio for public Spotify links',
          description:
            'Resolves public Spotify playlist, album, or track metadata (via optional user Spotify API keys or public embed fallback) and converts matched audio.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SpotifyConvertRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Extracted playlist JSON or SSE conversion stream',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SpotifyExtractResponse' },
                },
              },
            },
            '400': problemErrorResponse('Invalid Spotify URL or credentials'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '429': problemErrorResponse('Rate limit exceeded'),
          },
        },
      },
      '/api/download': {
        get: {
          operationId: 'downloadJobArtifact',
          summary: 'Download a completed job output file',
          description:
            'Streams a processed media file or ZIP archive produced by an authenticated job owned by the calling session.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'query',
              name: 'jobId',
              required: true,
              description: 'UUID of the completed job owned by the current session.',
              schema: { type: 'string' },
            },
            {
              in: 'query',
              name: 'file',
              required: true,
              description: 'Output filename inside the scoped job directory.',
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'Binary media or ZIP download stream',
              content: {
                'application/octet-stream': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
            '400': problemErrorResponse('Missing or invalid jobId or filename'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '403': problemErrorResponse('Job belongs to a different session'),
            '404': problemErrorResponse('Job artifact not found or expired'),
          },
        },
      },
      '/api/gdrive/resolve': {
        post: {
          operationId: 'resolveGoogleDriveLink',
          summary: 'Resolve a public Google Drive file link for zero-disk streaming',
          description:
            'Validates a public Google Drive file URL, bypasses large-file confirmation interstitials using a 1-byte Range probe, and returns filename, byte size, stream metadata, and host hardware limits.',
          tags: ['Media Processing'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['url'],
                  properties: {
                    url: { type: 'string', format: 'uri' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Resolved Google Drive metadata and host hardware limits',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
            '400': problemErrorResponse('Invalid or private Google Drive link'),
            '401': problemErrorResponse('Missing or invalid Bearer JWT'),
            '405': problemErrorResponse('Method not allowed'),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Scoped HS256 JWT obtained from GET /api/auth/session.',
        },
      },
      schemas: {
        ApiDiscoveryIndex: {
          type: 'object',
          required: ['name', 'version', 'documentation_url', 'openapi_url', 'api_catalog_url', 'mcp_url'],
          properties: {
            name: { type: 'string' },
            version: { type: 'string' },
            documentation_url: { type: 'string', format: 'uri' },
            developer_portal_url: { type: 'string', format: 'uri' },
            openapi_url: { type: 'string', format: 'uri' },
            api_catalog_url: { type: 'string', format: 'uri' },
            mcp_url: { type: 'string', format: 'uri' },
            cli_url: { type: 'string', format: 'uri' },
          },
        },
        StudioTool: {
          type: 'object',
          required: ['num', 'name', 'slug', 'path', 'url', 'summary', 'capabilities', 'whenToUse', 'apiEndpoint'],
          properties: {
            num: { type: 'string' },
            name: { type: 'string' },
            slug: { type: 'string' },
            path: { type: 'string' },
            url: { type: 'string', format: 'uri' },
            summary: { type: 'string' },
            capabilities: { type: 'array', items: { type: 'string' } },
            whenToUse: { type: 'string' },
            apiEndpoint: { type: 'string' },
          },
        },
        ToolsCatalogResponse: {
          type: 'object',
          required: ['version', 'count', 'tools'],
          properties: {
            version: { type: 'string' },
            count: { type: 'integer' },
            tools: { type: 'array', items: { $ref: '#/components/schemas/StudioTool' } },
          },
        },
        HealthStatus: {
          type: 'object',
          required: ['status', 'uptime', 'memoryMB', 'memStatus', 'nodeVersion', 'nextVersion', 'timestamp'],
          properties: {
            status: { type: 'string', enum: ['ok', 'degraded'] },
            uptime: { type: 'number' },
            memoryMB: { type: 'integer' },
            memStatus: { type: 'string', enum: ['ok', 'warn'] },
            nodeVersion: { type: 'string' },
            nextVersion: { type: 'string' },
            timestamp: { type: 'string', format: 'date-time' },
          },
        },
        HardwareProfileResponse: {
          type: 'object',
          required: ['success', 'timestamp'],
          properties: {
            success: { type: 'boolean' },
            timestamp: { type: 'string', format: 'date-time' },
            profile: {
              type: 'object',
              properties: {
                isHardwareAccelerated: { type: 'boolean' },
                encoderLabel: { type: 'string' },
              },
            },
          },
        },
        SessionResponse: {
          type: 'object',
          required: ['token', 'userId'],
          properties: {
            token: { type: 'string' },
            userId: { type: 'string' },
          },
        },
        CompressEstimateRequest: {
          type: 'object',
          required: ['mediaType', 'inputSizeBytes'],
          properties: {
            mediaType: { type: 'string', enum: ['video', 'audio', 'image'] },
            inputSizeBytes: { type: 'integer', minimum: 1 },
            videoCodec: { type: 'string', enum: ['hevc', 'h264', 'av1', 'vp9'] },
            videoCrf: { type: 'integer', minimum: 18, maximum: 35 },
            audioFormat: { type: 'string', enum: ['mp3', 'aac', 'ogg', 'flac'] },
            audioBitrate: { type: 'string', enum: ['64k', '96k', '128k', '192k', '256k', '320k'] },
            imageFormat: { type: 'string', enum: ['webp', 'jpeg', 'png', 'avif'] },
            imageQuality: { type: 'integer', minimum: 10, maximum: 100 },
          },
        },
        CompressEstimateResponse: {
          type: 'object',
          required: ['estimatedBytes', 'savingsPercent'],
          properties: {
            estimatedBytes: { type: 'integer' },
            savingsPercent: { type: 'number' },
          },
        },
        ConvertMultipartRequest: {
          type: 'object',
          required: ['outputFormat', 'file'],
          properties: {
            outputFormat: { type: 'string', enum: ['mp4', 'mkv', 'mov', 'webm', 'gif', 'mp3', 'wav', 'aac', 'm4a', 'flac', 'png', 'jpg', 'webp'] },
            preset: { type: 'string', enum: ['auto', 'remux', 'high', 'twitter', 'discord', 'whatsapp', 'instagram', 'tiktok', 'email'] },
            file: { type: 'string', format: 'binary' },
          },
        },
        CompressMultipartRequest: {
          type: 'object',
          required: ['files'],
          properties: {
            videoCodec: { type: 'string', enum: ['hevc', 'h264', 'av1', 'vp9'] },
            videoCrf: { type: 'integer', minimum: 18, maximum: 35 },
            files: { type: 'string', format: 'binary' },
          },
        },
        MuteMultipartRequest: {
          type: 'object',
          required: ['files'],
          properties: {
            mode: { type: 'string', enum: ['remove', 'silence'] },
            files: { type: 'string', format: 'binary' },
          },
        },
        AudioTrimMultipartRequest: {
          type: 'object',
          required: ['mode', 'outputFormat', 'files'],
          properties: {
            mode: { type: 'string', enum: ['trim', 'merge'] },
            outputFormat: { type: 'string', enum: ['mp3', 'wav', 'aac', 'm4a', 'flac'] },
            startTime: { type: 'number', minimum: 0 },
            endTime: { type: 'number', minimum: 0 },
            files: { type: 'string', format: 'binary' },
          },
        },
        YoutubeExtractRequest: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', format: 'uri' },
            format: { type: 'string', enum: ['mp4', 'mp3', 'm4a', 'wav'] },
            quality: { type: 'string', enum: ['best', '1080', '720', '480', '320'] },
          },
        },
        SpotifyConvertRequest: {
          type: 'object',
          required: ['playlistUrl'],
          properties: {
            playlistUrl: { type: 'string', format: 'uri' },
            outputFormat: { type: 'string', enum: ['mp3', 'm4a', 'wav'] },
            quality: { type: 'string', enum: ['128', '192', '256', '320'] },
            spotifyClientId: { type: 'string' },
            spotifyClientSecret: { type: 'string' },
          },
        },
        SpotifyExtractResponse: {
          type: 'object',
          required: ['playlist'],
          properties: {
            playlist: {
              type: 'object',
              required: ['name', 'tracks'],
              properties: {
                name: { type: 'string' },
                source: { type: 'string', enum: ['api', 'embed'] },
                tracks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['id', 'name'],
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
        ProblemDetails: {
          type: 'object',
          additionalProperties: true,
          required: ['type', 'title', 'status', 'detail', 'instance', 'code', 'resolution'],
          properties: {
            type: { type: 'string', format: 'uri' },
            title: { type: 'string' },
            status: { type: 'integer', minimum: 400, maximum: 599 },
            detail: { type: 'string' },
            instance: { type: 'string' },
            code: {
              type: 'string',
              enum: [
                'invalid_parameter',
                'missing_parameter',
                'tool_not_found',
                'api_route_not_found',
                'method_not_allowed',
                'unauthorized',
                'forbidden',
                'cors_origin_forbidden',
                'cross_site_request_forbidden',
                'rate_limit_exceeded',
                'internal_error',
              ],
            },
            resolution: { type: 'string' },
            documentation_url: { type: 'string', format: 'uri' },
            error: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
    'x-rate-limit-policy': {
      public_discovery: { quota: 120, window_seconds: 60, partition: 'client IP address' },
      heavy_media_routes: { quota: 10, window_seconds: 60, partition: 'client IP address' },
      standard_routes: { quota: 60, window_seconds: 60, partition: 'client IP address' },
    },
    'x-api-lifecycle': {
      current_major_version: 'v1',
      deprecation_policy_url: `${siteUrl}/docs#versioning-and-deprecation`,
    },
  };
}

export function buildApiCatalog(siteUrl = getSiteUrl()) {
  return {
    linkset: [
      {
        anchor: `${siteUrl}/api/v1/tools`,
        'service-desc': [
          {
            href: `${siteUrl}/openapi.json`,
            type: 'application/vnd.oai.openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${siteUrl}/docs`,
            type: 'text/html',
          },
        ],
        status: [
          {
            href: `${siteUrl}/api/health`,
            type: 'application/json',
          },
        ],
      },
      {
        anchor: `${siteUrl}/api`,
        'service-desc': [
          {
            href: `${siteUrl}/openapi.json`,
            type: 'application/vnd.oai.openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${siteUrl}/docs`,
            type: 'text/html',
          },
        ],
      },
    ],
  };
}

export function buildMcpServerCard(siteUrl = getSiteUrl()) {
  const id = getSiteIdentity(siteUrl);
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'io.github.aradhyjain107/celestial-media-hub',
    title: id.name,
    description:
      'Execute all six Celestial Media Hub video & audio tools (mute, compress, convert/A2V, youtube/instagram, trim/merge, spotify), stage/probe media, estimate real compression savings, and stream SSE progress over stateful Streamable HTTP MCP.',
    version: '2.0.0',
    websiteUrl: `${siteUrl}/`,
    repository: {
      source: 'github',
      url: id.repoUrl,
    },
    remotes: [
      {
        type: 'streamable-http',
        url: `${siteUrl}/mcp`,
        supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'],
      },
    ],
  };
}

export function buildMcpRegistryManifest(siteUrl = getSiteUrl()) {
  const id = getSiteIdentity(siteUrl);
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.aradhyjain107/celestial-media-hub',
    title: id.name,
    description:
      'Execute all six Celestial Media Hub video & audio tools, stage/probe media, estimate real compression savings, and track live jobs over stateful Streamable HTTP MCP.',
    version: '2.0.0',
    websiteUrl: `${siteUrl}/`,
    remotes: [
      {
        type: 'streamable-http',
        url: `${siteUrl}/mcp`,
      },
    ],
  };
}

export function buildAiCatalog(siteUrl = getSiteUrl()) {
  const host = new URL(siteUrl).hostname;
  return {
    specVersion: '1.0',
    entries: [
      {
        identifier: `urn:air:${host}:mcp:celestial-media-hub`,
        type: 'application/mcp-server-card+json',
        url: `${siteUrl}/mcp/server-card`,
      },
    ],
  };
}
