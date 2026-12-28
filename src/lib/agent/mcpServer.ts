import type { AuthSession } from '../security/auth';
import { sanitizeError } from '../security/errors';
import { getServerHardwareProfile } from '../system/serverHardwareProfiler';
import { readMemoryTelemetry, WorkloadLimitError } from '../system/workloadGovernor';
import { AgentInputError, type AgentMediaInput } from '../media/remoteMedia';
import { buildOpenApiSpec } from './openapiSpec';
import { STUDIO_TOOLS, getSiteIdentity, getSiteUrl, renderLlmsTxt } from './siteContent';
import {
  createMcpSession,
  resolveMcpRequestAuth,
  type McpSessionRecord,
} from './mcpSessions';
import {
  cancelAgentJob,
  estimateAgentCompression,
  getAgentJobSnapshot,
  listAgentJobSnapshots,
  probeAgentMedia,
  runOrStartSocialMediaTool,
  runOrStartSpotifyTool,
  stageBase64MediaUpload,
  startAudioTrimMergeJob,
  startCompressMediaJob,
  startConvertMediaJob,
  startMuteVideoJob,
} from './mediaExecutor';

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

export interface McpRequestContext {
  req?: Request;
  mcpSession?: McpSessionRecord | null;
  authSession?: AuthSession | null;
  onSessionCreated?: (session: McpSessionRecord) => void;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const EXEC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const REMOTE_EXEC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const MEDIA_INPUT_PROPERTIES = {
  inputMediaId: {
    type: 'string',
    description: 'mediaId returned by celestial_upload_media or POST /api/v1/media/upload.',
  },
  sourceJobId: {
    type: 'string',
    description: 'jobId from a previous completed MCP/REST job to chain its output.',
  },
  sourceFile: {
    type: 'string',
    description: 'Optional specific filename inside sourceJobId or inputMediaId.',
  },
  sourceUrl: {
    type: 'string',
    description: 'Public HTTPS direct media URL or Google Drive share link (SSRF-validated).',
  },
};

export const MCP_EXECUTION_TOOL_NAMES = new Set([
  'celestial_upload_media',
  'celestial_probe_media',
  'celestial_mute_video',
  'celestial_compress_media',
  'celestial_convert_media',
  'celestial_download_social_media',
  'celestial_trim_merge_audio',
  'celestial_convert_spotify',
  'celestial_manage_job',
]);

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
    description: 'Read live server uptime, RSS/container memory telemetry, constrained status, and runtime version.',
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
      'Inspect host FFmpeg encoders and GPU acceleration availability (VideoToolbox, NVENC, AMF, QSV, VAAPI, MF vs CPU software fallback).',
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
      'Estimate compressed output size and savings %. Uses a real measured FFmpeg sample slice when inputMediaId, sourceJobId, or sourceUrl is provided; otherwise uses heuristic math.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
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
          description: 'Input file size in megabytes (required for heuristic mode).',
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
        ...MEDIA_INPUT_PROPERTIES,
        authToken: {
          type: 'string',
          description: 'Optional Bearer JWT (required only when measuring a staged/chained input without Mcp-Session-Id header).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_build_ffmpeg_command',
    title: 'Build Safe FFmpeg or yt-dlp Command',
    description:
      'Generate a safe argument-vector command for convert, compress, mute, trim, a2v_overlay, a2v_visualizer, batch_merge, or ytdlp workflows.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['workflow', 'inputFilename'],
      properties: {
        workflow: {
          type: 'string',
          enum: ['convert', 'compress', 'mute', 'trim', 'a2v_overlay', 'a2v_visualizer', 'batch_merge', 'ytdlp'],
          description: 'Target media workflow.',
        },
        inputFilename: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Input filename (basename only) or YouTube/Instagram URL when workflow is ytdlp.',
        },
        secondaryFilename: {
          type: 'string',
          maxLength: 180,
          description: 'Optional companion video or second audio file for a2v_overlay or batch_merge.',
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
        useHardwareEncoder: {
          type: 'boolean',
          description: 'When true, emits OS-native hardware encoder flags if available on this host.',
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
  {
    name: 'celestial_create_session',
    title: 'Create Scoped Agent Session',
    description:
      'Create a stateful MCP session and return a scoped 24h HS256 Bearer JWT + Mcp-Session-Id for executing authenticated media tools.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_upload_media',
    title: 'Stage Inline Base64 Media File',
    description:
      'Stage a small media file (base64, up to 15 MB cloud / 50 MB local) for processing and receive a mediaId + probed stream metadata. For larger files, use POST /api/v1/media/upload.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['filename', 'base64Data'],
      properties: {
        filename: { type: 'string', minLength: 1, maxLength: 180 },
        base64Data: { type: 'string', minLength: 4 },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_probe_media',
    title: 'Probe Media Streams (ffprobe)',
    description: 'Inspect real video/audio codecs, duration, container format, file size, and approximate bitrate via ffprobe.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...MEDIA_INPUT_PROPERTIES,
        authToken: { type: 'string' },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'celestial_mute_video',
    title: 'Mute Video (Tool 02)',
    description: 'Losslessly strip audio tracks (-c:v copy -an) or replace with silent AAC across 1–20 videos.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...MEDIA_INPUT_PROPERTIES,
        inputs: {
          type: 'array',
          maxItems: 20,
          items: { type: 'object', properties: MEDIA_INPUT_PROPERTIES },
          description: 'Batch input array (use instead of top-level input fields for multiple files).',
        },
        mode: { type: 'string', enum: ['remove', 'silence'], default: 'remove' },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_compress_media',
    title: 'Compress Video, Audio, or Images (Tool 03)',
    description:
      'Compress 1–20 videos (HEVC/H.264/AV1/VP9 with optional GPU acceleration), audio (MP3/AAC/OGG/FLAC), or images (WebP/JPEG/PNG/AVIF).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...MEDIA_INPUT_PROPERTIES,
        inputs: {
          type: 'array',
          maxItems: 20,
          items: { type: 'object', properties: MEDIA_INPUT_PROPERTIES },
        },
        videoCodec: { type: 'string', enum: ['hevc', 'h264', 'av1', 'vp9'], default: 'hevc' },
        crf: { type: 'integer', minimum: 18, maximum: 35, default: 28 },
        videoPreset: { type: 'string', enum: ['ultrafast', 'fast', 'medium', 'slow'], default: 'medium' },
        resolution: { type: 'string', enum: ['original', '1080p', '720p', '480p'], default: 'original' },
        hardwareAccel: { type: 'boolean', default: false },
        audioFormat: { type: 'string', enum: ['mp3', 'aac', 'ogg', 'flac'], default: 'mp3' },
        audioBitrate: { type: 'string', enum: ['64k', '96k', '128k', '192k', '256k', '320k'], default: '128k' },
        imageFormat: { type: 'string', enum: ['webp', 'jpeg', 'png', 'avif'], default: 'webp' },
        imageQuality: { type: 'integer', minimum: 10, maximum: 100, default: 80 },
        maxDimension: { type: 'string' },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_convert_media',
    title: 'Convert Media & Audio-to-Video Studio (Tool 04)',
    description:
      'Convert video, audio, image, or PDF files (with smart lossless remux), or synthesize Audio-to-Video MP4s using visualizers or a companion background video.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['outputFormat'],
      properties: {
        ...MEDIA_INPUT_PROPERTIES,
        inputs: {
          type: 'array',
          maxItems: 20,
          items: { type: 'object', properties: MEDIA_INPUT_PROPERTIES },
        },
        outputFormat: {
          type: 'string',
          enum: ['mp4', 'mkv', 'mov', 'webm', 'gif', 'mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'avif'],
        },
        preset: {
          type: 'string',
          enum: ['auto', 'high', 'web', 'twitter', 'instagram', 'tiktok', 'whatsapp', 'discord', 'email'],
          default: 'auto',
        },
        startTime: { type: 'number', minimum: 0 },
        endTime: { type: 'number', minimum: 0 },
        stripAudio: { type: 'boolean' },
        stripMetadata: { type: 'boolean' },
        visualizerStyle: {
          type: 'string',
          enum: ['none', 'waveform', 'frequency', 'circular', 'minimal', 'obsidian_pulse', 'cyber_bars', 'nebula_spectrum', 'minimal_wave'],
        },
        visualizerColor: { type: 'string', description: 'Hex accent color, e.g. #FF5A00.' },
        visualizerBg: { type: 'string', description: 'Hex background color, e.g. #050505.' },
        companionInput: { type: 'object', properties: MEDIA_INPUT_PROPERTIES },
        audioSyncMode: { type: 'string', enum: ['fit-audio', 'fit-video', 'loop-video', 'trim-audio'] },
        videoStartTime: { type: 'number', minimum: 0 },
        videoEndTime: { type: 'number', minimum: 0 },
        resolution: { type: 'string', enum: ['original', '1080p', '720p', '480p', '360p'] },
        speed: { type: 'number', minimum: 0.25, maximum: 4.0 },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_download_social_media',
    title: 'YouTube & Instagram Downloader (Tool 05)',
    description: 'Inspect metadata or download single/batch/playlist YouTube and Instagram videos or audio via yt-dlp.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['info', 'playlist_info', 'download'] },
        url: { type: 'string' },
        urls: { type: 'array', maxItems: 20, items: { type: 'string' } },
        format: { type: 'string', enum: ['mp4', 'mp3', 'm4a', 'wav'], default: 'mp4' },
        quality: { type: 'string', enum: ['best', '1080p', '720p', '480p', '128', '192', '256', '320'] },
        isPlaylist: { type: 'boolean', default: false },
        selectedIndices: { type: 'array', items: { type: 'integer', minimum: 0 } },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: REMOTE_EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_trim_merge_audio',
    title: 'Audio Trimmer & Merger (Tool 06)',
    description: 'Trim audio with fade-in/out curves, or concatenate/crossfade 2–20 mixed-format audio clips cleanly.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['trim', 'merge'] },
        ...MEDIA_INPUT_PROPERTIES,
        inputs: {
          type: 'array',
          maxItems: 20,
          items: { type: 'object', properties: MEDIA_INPUT_PROPERTIES },
        },
        outputFormat: { type: 'string', enum: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg'], default: 'mp3' },
        startTime: { type: 'number', minimum: 0 },
        endTime: { type: 'number', minimum: 0 },
        fadeIn: { type: 'number', minimum: 0 },
        fadeOut: { type: 'number', minimum: 0 },
        crossfade: { type: 'number', minimum: 0 },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_convert_spotify',
    title: 'Spotify Converter (Tool 07)',
    description: 'Inspect Spotify track/album/playlist metadata or convert selected tracks into tagged MP3/M4A/WAV files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'url'],
      properties: {
        action: { type: 'string', enum: ['inspect', 'download'] },
        url: { type: 'string' },
        format: { type: 'string', enum: ['mp3', 'm4a', 'wav'], default: 'mp3' },
        quality: { type: 'string', enum: ['128', '192', '256', '320'], default: '320' },
        selectedTrackIndices: { type: 'array', items: { type: 'integer', minimum: 0 } },
        maxTracks: { type: 'integer', minimum: 1, maximum: 25 },
        spotifyClientId: { type: 'string' },
        spotifyClientSecret: { type: 'string' },
        waitForCompletion: { type: 'boolean', default: true },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 55000, default: 25000 },
        authToken: { type: 'string' },
      },
    },
    annotations: REMOTE_EXEC_ANNOTATIONS,
  },
  {
    name: 'celestial_manage_job',
    title: 'Manage Media Processing Jobs',
    description: 'Check status/progress/download URLs of a job, list your active/recent jobs, or cancel a running job (BOLA-protected).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'list', 'cancel'] },
        jobId: { type: 'string' },
        authToken: { type: 'string' },
      },
    },
    annotations: EXEC_ANNOTATIONS,
  },
] as const;

const MCP_PROMPTS = [
  {
    name: 'social-video-workflow',
    description: 'Inspect, download, and optionally compress/mute a YouTube or Instagram video.',
    arguments: [{ name: 'url', description: 'YouTube or Instagram URL', required: true }],
  },
  {
    name: 'audio-to-visualizer-video',
    description: 'Convert an uploaded or remote audio file into a stylized visualizer MP4 video.',
    arguments: [
      { name: 'source', description: 'mediaId or HTTPS URL of the audio track', required: true },
      { name: 'style', description: 'obsidian_pulse, cyber_bars, nebula_spectrum, or minimal_wave', required: false },
    ],
  },
  {
    name: 'compress-with-verified-savings',
    description: 'Probe a video, measure real sample-slice compression savings, and compress it.',
    arguments: [{ name: 'source', description: 'mediaId or HTTPS URL of the video', required: true }],
  },
] as const;

function sanitizeBasename(raw: string): string {
  const trimmed = raw.trim().replace(/^.*[\\/]/, '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return trimmed || 'input.mp4';
}

function collectInputs(args: Record<string, any>): AgentMediaInput[] {
  if (Array.isArray(args.inputs) && args.inputs.length > 0) {
    return args.inputs
      .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        inputMediaId: typeof item.inputMediaId === 'string' ? item.inputMediaId : undefined,
        sourceJobId: typeof item.sourceJobId === 'string' ? item.sourceJobId : undefined,
        sourceFile: typeof item.sourceFile === 'string' ? item.sourceFile : undefined,
        sourceUrl: typeof item.sourceUrl === 'string' ? item.sourceUrl : undefined,
      }));
  }
  if (args.inputMediaId || args.sourceJobId || args.sourceUrl) {
    return [
      {
        inputMediaId: typeof args.inputMediaId === 'string' ? args.inputMediaId : undefined,
        sourceJobId: typeof args.sourceJobId === 'string' ? args.sourceJobId : undefined,
        sourceFile: typeof args.sourceFile === 'string' ? args.sourceFile : undefined,
        sourceUrl: typeof args.sourceUrl === 'string' ? args.sourceUrl : undefined,
      },
    ];
  }
  return [];
}

function toolJsonResult(id: string | number | null, data: unknown, isError: boolean = false): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
      ...(typeof data === 'object' && data !== null ? { structuredContent: data } : {}),
      isError,
    },
  };
}

function unauthErrorResult(id: string | number | null): JsonRpcResponse {
  return toolJsonResult(
    id,
    'Authentication required. Call `initialize` (and send the returned `Mcp-Session-Id` header), call `celestial_create_session`, or pass `Authorization: Bearer <jwt>` from GET /api/auth/session.',
    true
  );
}

async function buildFfmpegCommandTool(args: Record<string, any>) {
  const workflow = args.workflow;
  const rawName = typeof args.inputFilename === 'string' ? args.inputFilename : '';
  const validWorkflows = ['convert', 'compress', 'mute', 'trim', 'a2v_overlay', 'a2v_visualizer', 'batch_merge', 'ytdlp'];
  if (!validWorkflows.includes(workflow) || !rawName.trim()) {
    return {
      ok: false as const,
      error: `workflow (${validWorkflows.join('|')}) and inputFilename are required.`,
    };
  }

  if (workflow === 'ytdlp') {
    const fmt = typeof args.outputFormat === 'string' ? args.outputFormat : 'mp4';
    const argv = ['yt-dlp', '--no-playlist', '--trim-filenames', '160'];
    if (['mp3', 'm4a', 'wav'].includes(fmt)) {
      argv.push('-x', '--audio-format', fmt, '-f', fmt === 'm4a' ? 'bestaudio[ext=m4a]/bestaudio/best' : 'bestaudio/best');
    } else {
      argv.push('-f', 'bestvideo[height<=1080]+bestaudio/best', '--merge-output-format', 'mp4');
    }
    argv.push('--', rawName.trim());
    return { ok: true as const, data: { workflow, argv, shellPreview: argv.join(' ') } };
  }

  const safeInput = sanitizeBasename(rawName);
  const safeSecondary = typeof args.secondaryFilename === 'string' ? sanitizeBasename(args.secondaryFilename) : 'secondary.mp4';
  const dotIdx = safeInput.lastIndexOf('.');
  const stem = dotIdx > 0 ? safeInput.slice(0, dotIdx) : safeInput;
  const origExt = dotIdx > 0 ? safeInput.slice(dotIdx + 1).toLowerCase() : 'mp4';
  const outExt = typeof args.outputFormat === 'string' ? args.outputFormat : workflow === 'trim' || workflow === 'batch_merge' ? 'mp3' : origExt;
  const outName = `${workflow}_${stem}.${outExt}`;

  let argv: string[] = [];
  if (workflow === 'mute') {
    argv = ['ffmpeg', '-i', safeInput, '-map', '0:v:0?', '-c:v', 'copy', '-an', '-movflags', '+faststart', '-y', outName];
  } else if (workflow === 'compress') {
    const crf = Number.isFinite(Number(args.crf)) ? Math.min(35, Math.max(18, Number(args.crf))) : 28;
    const codec = (typeof args.videoCodec === 'string' ? args.videoCodec : 'hevc') as 'hevc' | 'h264' | 'av1' | 'vp9';
    let encoder = codec === 'h264' ? 'libx264' : codec === 'av1' ? 'libaom-av1' : codec === 'vp9' ? 'libvpx-vp9' : 'libx265';
    if (args.useHardwareEncoder) {
      const { resolveBestHardwareEncoder } = await import('../media/ffmpeg');
      const hw = await resolveBestHardwareEncoder(codec).catch(() => null);
      if (hw) encoder = hw;
    }
    argv = ['ffmpeg', '-i', safeInput, '-c:v', encoder, '-crf', String(crf), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', `${stem}_compressed.mp4`];
  } else if (workflow === 'trim') {
    argv = ['ffmpeg', '-i', safeInput];
    if (args.startTimeSec !== undefined) argv.push('-ss', String(Number(args.startTimeSec)));
    if (args.endTimeSec !== undefined) argv.push('-to', String(Number(args.endTimeSec)));
    argv.push('-c:a', outExt === 'flac' ? 'flac' : outExt === 'wav' ? 'pcm_s16le' : 'libmp3lame', '-y', outName);
  } else if (workflow === 'a2v_overlay') {
    argv = ['ffmpeg', '-i', safeInput, '-stream_loop', '-1', '-i', safeSecondary, '-map', '1:v:0', '-map', '0:a:0', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', '-y', `${stem}_a2v.mp4`];
  } else if (workflow === 'a2v_visualizer') {
    argv = ['ffmpeg', '-i', safeInput, '-filter_complex', '[0:a]showwaves=s=1280x720:mode=cline:colors=0xFF5A00[v]', '-map', '[v]', '-map', '0:a:0', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', '-y', `${stem}_visualizer.mp4`];
  } else if (workflow === 'batch_merge') {
    argv = ['ffmpeg', '-i', safeInput, '-i', safeSecondary, '-filter_complex', '[0:a]aformat=sample_rates=44100:channel_layouts=stereo[a0];[1:a]aformat=sample_rates=44100:channel_layouts=stereo[a1];[a0][a1]concat=n=2:v=0:a=1[outa]', '-map', '[outa]', '-c:a', 'libmp3lame', '-y', outName];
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
  const sections = new Map<string, Record<string, unknown>>([
    ['overview', {
      title: `${id.name} API Overview`,
      docsUrl: `${siteUrl}/docs`,
      developerPortalUrl: `${siteUrl}/developers`,
      openApiUrl: `${siteUrl}/openapi.json`,
      apiCatalogUrl: `${siteUrl}/.well-known/api-catalog`,
      mcpUrl: `${siteUrl}/mcp`,
    }],
    ['authentication', {
      scheme: 'HS256 Bearer JWT, X-API-Key, or stateful Mcp-Session-Id (cookies ignored on /mcp for CSRF safety)',
      bootstrapEndpoint: `GET ${siteUrl}/api/auth/session`,
      mcpSessionTool: 'celestial_create_session',
      publicEndpoints: ['/api', '/api/v1/tools', '/api/health', '/api/system/hardware', '/openapi.json', '/mcp'],
    }],
    ['endpoints', {
      discovery: `${siteUrl}/api`,
      tools: `${siteUrl}/api/v1/tools`,
      health: `${siteUrl}/api/health`,
      hardware: `${siteUrl}/api/system/hardware`,
      agentUpload: `POST ${siteUrl}/api/v1/media/upload`,
      agentJobs: `GET|POST|DELETE ${siteUrl}/api/v1/jobs`,
      mediaProcessing: ['/api/convert', '/api/compress', '/api/compress/estimate', '/api/mute', '/api/audio-trim', '/api/youtube', '/api/spotify-convert', '/api/download'],
    }],
    ['errors', {
      format: 'RFC 9457 application/problem+json',
      requiredFields: ['type', 'title', 'status', 'detail', 'instance', 'code', 'resolution'],
    }],
    ['mcp', {
      transport: 'Streamable HTTP (stateful Mcp-Session-Id + authenticated GET SSE notifications)',
      endpoint: `${siteUrl}/mcp`,
      toolCount: MCP_TOOLS.length,
      serverCard: `${siteUrl}/.well-known/mcp/server-card.json`,
      registryManifest: `${siteUrl}/server.json`,
    }],
    ['cli', {
      pageUrl: `${siteUrl}/cli`,
      binary: 'celestial-media-hub',
      localUsage: 'node bin/celestial-media-hub.mjs tools --json',
      npxUsage: `npx --yes github:aradhyjain107/celestial-media-hub tools --url ${siteUrl} --json`,
    }],
  ]);

  if (section && sections.has(section)) {
    return sections.get(section)!;
  }
  return Object.fromEntries(sections.entries());
}

export async function handleMcpJsonRpc(
  payload: JsonRpcRequest,
  siteUrl = getSiteUrl(),
  context: McpRequestContext = {}
): Promise<JsonRpcResponse | null> {
  if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: payload?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' },
    };
  }

  const isNotification = payload.id === undefined || (payload.id === null && payload.method.startsWith('notifications/'));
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
    const createdSession = await createMcpSession(negotiated);
    context.onSessionCreated?.(createdSession);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: {
          name: 'io.github.aradhyjain107/celestial-media-hub',
          title: 'Celestial Media Hub MCP Server',
          version: '2.0.0',
        },
        sessionId: createdSession.sessionId,
        instructions:
          'Send the Mcp-Session-Id response header on subsequent calls to execute all 6 media tools (mute, compress, convert/A2V, youtube/instagram, trim/merge, spotify), upload media, probe streams, and subscribe to GET /mcp SSE progress events.',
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

  if (payload.method === 'prompts/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { prompts: MCP_PROMPTS },
    };
  }

  if (payload.method === 'prompts/get') {
    const promptName = typeof params.name === 'string' ? params.name : '';
    const promptArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (promptName === 'social-video-workflow') {
      const url = String(promptArgs.url || 'https://www.youtube.com/watch?v=...');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          description: 'Inspect, download, and optionally optimize a social video.',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `First inspect "${url}" with celestial_download_social_media (action: "info"). Then download it (action: "download", format: "mp4", quality: "720p"). Report the downloadUrl and offer to mute or compress the resulting sourceJobId.`,
              },
            },
          ],
        },
      };
    }
    if (promptName === 'audio-to-visualizer-video') {
      const source = String(promptArgs.source || '<mediaId-or-url>');
      const style = String(promptArgs.style || 'obsidian_pulse');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          description: 'Synthesize an Audio-to-Video visualizer MP4.',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Probe "${source}" with celestial_probe_media, then call celestial_convert_media with outputFormat: "mp4", visualizerStyle: "${style}", resolution: "720p".`,
              },
            },
          ],
        },
      };
    }
    if (promptName === 'compress-with-verified-savings') {
      const source = String(promptArgs.source || '<mediaId-or-url>');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          description: 'Measure real sample-slice savings before compressing.',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Check celestial_get_hardware_profile, probe "${source}" with celestial_probe_media, run celestial_estimate_compression with the real source, then compress using celestial_compress_media.`,
              },
            },
          ],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown prompt: ${promptName}` },
    };
  }

  if (payload.method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    try {
      // ── Read-only & session creation tools ──
      if (toolName === 'celestial_list_tools') {
        const slug = typeof args.slug === 'string' ? args.slug : undefined;
        if (slug) {
          const found = STUDIO_TOOLS.find((t) => t.slug === slug);
          if (!found) {
            return toolJsonResult(id, `Unknown tool slug "${slug}". Valid slugs: muter, hevc, converter, youtube, trimmer, spotify.`, true);
          }
          return toolJsonResult(id, { tool: { ...found, url: `${siteUrl}${found.path}` } });
        }
        return toolJsonResult(id, { count: STUDIO_TOOLS.length, tools: STUDIO_TOOLS.map((t) => ({ ...t, url: `${siteUrl}${t.path}` })) });
      }

      if (toolName === 'celestial_get_service_health') {
        const mem = readMemoryTelemetry();
        const memWarn = mem.constrained
          ? (mem.usageRatio > 0.82 || mem.rssMB > Math.round(mem.limitMB * 0.82))
          : mem.rssMB > 1200;
        return toolJsonResult(id, {
          status: memWarn ? 'degraded' : 'ok',
          uptime: Math.round(process.uptime() * 10) / 10,
          memoryMB: mem.rssMB,
          memoryLimitMB: mem.limitMB,
          constrained: mem.constrained,
          nodeVersion: process.version,
          timestamp: new Date().toISOString(),
        });
      }

      if (toolName === 'celestial_get_hardware_profile') {
        const profile = await getServerHardwareProfile();
        return toolJsonResult(id, { profile, timestamp: new Date().toISOString() });
      }

      if (toolName === 'celestial_estimate_compression') {
        const inputList = collectInputs(args);
        let authSession = context.authSession ?? null;
        if (inputList.length > 0 && !authSession) {
          const resolved = await resolveMcpRequestAuth(context.req, typeof args.authToken === 'string' ? args.authToken : undefined);
          if (!resolved) return unauthErrorResult(id);
          authSession = resolved.authSession;
        }
        const est = await estimateAgentCompression({
          mediaType: args.mediaType,
          inputSizeMB: args.inputSizeMB,
          codec: args.codec,
          crf: args.crf,
          audioBitrateKbps: args.audioBitrateKbps,
          imageQuality: args.imageQuality,
          input: inputList[0],
          session: authSession,
        });
        return toolJsonResult(id, est);
      }

      if (toolName === 'celestial_build_ffmpeg_command') {
        const cmd = await buildFfmpegCommandTool(args);
        if (!cmd.ok) return toolJsonResult(id, cmd.error, true);
        return toolJsonResult(id, cmd.data);
      }

      if (toolName === 'celestial_get_api_docs') {
        const section = typeof args.section === 'string' ? args.section : undefined;
        return toolJsonResult(id, getDocsSection(section, siteUrl));
      }

      if (toolName === 'celestial_create_session') {
        const session = await createMcpSession('2025-06-18');
        context.onSessionCreated?.(session);
        return toolJsonResult(id, {
          sessionId: session.sessionId,
          userId: session.userId,
          token: session.token,
          expiresInSeconds: 86400,
          usage: 'Pass Mcp-Session-Id header, Authorization: Bearer <token>, or authToken argument on subsequent tool calls.',
        });
      }

      // ── Social media metadata lookup can run without auth; download requires auth ──
      if (toolName === 'celestial_download_social_media' && (args.action === 'info' || args.action === 'playlist_info')) {
        const res = await runOrStartSocialMediaTool({
          action: args.action,
          url: args.url,
          urls: args.urls,
          siteUrl,
        });
        return toolJsonResult(id, res);
      }

      // ── Spotify metadata inspect can run without auth; download requires auth ──
      if (toolName === 'celestial_convert_spotify' && args.action === 'inspect') {
        const res = await runOrStartSpotifyTool({
          action: 'inspect',
          url: String(args.url || ''),
          spotifyClientId: args.spotifyClientId,
          spotifyClientSecret: args.spotifyClientSecret,
          siteUrl,
        });
        return toolJsonResult(id, res);
      }

      // ── Authenticated execution tools ──
      const resolvedAuth = context.authSession
        ? { authSession: context.authSession, mcpSession: context.mcpSession ?? null }
        : await resolveMcpRequestAuth(context.req, typeof args.authToken === 'string' ? args.authToken : undefined);

      if (!resolvedAuth) {
        return unauthErrorResult(id);
      }
      const { authSession, mcpSession } = resolvedAuth;

      if (toolName === 'celestial_upload_media') {
        const uploaded = await stageBase64MediaUpload({
          filename: String(args.filename || ''),
          base64Data: String(args.base64Data || ''),
          session: authSession,
        });
        return toolJsonResult(id, uploaded);
      }

      if (toolName === 'celestial_probe_media') {
        const inputs = collectInputs(args);
        if (inputs.length === 0) {
          return toolJsonResult(id, 'Provide inputMediaId, sourceJobId, or sourceUrl.', true);
        }
        const probed = await probeAgentMedia({ input: inputs[0], session: authSession });
        return toolJsonResult(id, probed);
      }

      if (toolName === 'celestial_mute_video') {
        const snap = await startMuteVideoJob({
          inputs: collectInputs(args),
          mode: args.mode,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, snap.status === 'error');
      }

      if (toolName === 'celestial_compress_media') {
        const snap = await startCompressMediaJob({
          inputs: collectInputs(args),
          videoCodec: args.videoCodec,
          crf: args.crf,
          videoPreset: args.videoPreset,
          resolution: args.resolution,
          hardwareAccel: args.hardwareAccel,
          audioFormat: args.audioFormat,
          audioBitrate: args.audioBitrate,
          imageFormat: args.imageFormat,
          imageQuality: args.imageQuality,
          maxDimension: args.maxDimension,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, snap.status === 'error');
      }

      if (toolName === 'celestial_convert_media') {
        const snap = await startConvertMediaJob({
          inputs: collectInputs(args),
          outputFormat: String(args.outputFormat || ''),
          preset: args.preset,
          startTime: args.startTime,
          endTime: args.endTime,
          stripAudio: args.stripAudio,
          stripMetadata: args.stripMetadata,
          visualizerStyle: args.visualizerStyle,
          visualizerColor: args.visualizerColor,
          visualizerBg: args.visualizerBg,
          companionInput: args.companionInput,
          audioSyncMode: args.audioSyncMode,
          videoStartTime: args.videoStartTime,
          videoEndTime: args.videoEndTime,
          resolution: args.resolution,
          speed: args.speed,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, snap.status === 'error');
      }

      if (toolName === 'celestial_download_social_media') {
        const snap = await runOrStartSocialMediaTool({
          action: 'download',
          url: args.url,
          urls: args.urls,
          format: args.format,
          quality: args.quality,
          isPlaylist: args.isPlaylist,
          selectedIndices: args.selectedIndices,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, (snap as any).status === 'error');
      }

      if (toolName === 'celestial_trim_merge_audio') {
        const snap = await startAudioTrimMergeJob({
          inputs: collectInputs(args),
          mode: args.mode,
          outputFormat: args.outputFormat,
          startTime: args.startTime,
          endTime: args.endTime,
          fadeIn: args.fadeIn,
          fadeOut: args.fadeOut,
          crossfade: args.crossfade,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, snap.status === 'error');
      }

      if (toolName === 'celestial_convert_spotify') {
        const snap = await runOrStartSpotifyTool({
          action: 'download',
          url: String(args.url || ''),
          format: args.format,
          quality: args.quality,
          selectedTrackIndices: args.selectedTrackIndices,
          maxTracks: args.maxTracks,
          spotifyClientId: args.spotifyClientId,
          spotifyClientSecret: args.spotifyClientSecret,
          session: authSession,
          mcpSession,
          siteUrl,
          waitForCompletion: args.waitForCompletion,
          waitTimeoutMs: args.waitTimeoutMs,
        });
        return toolJsonResult(id, snap, (snap as any).status === 'error');
      }

      if (toolName === 'celestial_manage_job') {
        const action = String(args.action || '');
        if (action === 'list') {
          const jobs = listAgentJobSnapshots(authSession.userId, authSession.role === 'admin');
          return toolJsonResult(id, { count: jobs.length, jobs });
        }
        const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
        if (!jobId) {
          return toolJsonResult(id, 'jobId is required for status and cancel actions.', true);
        }
        if (action === 'status') {
          const snap = getAgentJobSnapshot(jobId, authSession);
          if (!snap) return toolJsonResult(id, `Job "${jobId}" not found or expired.`, true);
          return toolJsonResult(id, snap);
        }
        if (action === 'cancel') {
          const snap = cancelAgentJob(jobId, authSession);
          if (!snap) return toolJsonResult(id, `Job "${jobId}" not found or expired.`, true);
          return toolJsonResult(id, snap);
        }
        return toolJsonResult(id, 'Invalid action. Expected status, list, or cancel.', true);
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${toolName}` },
      };
    } catch (err: unknown) {
      if (err instanceof AgentInputError) {
        return toolJsonResult(id, { error: err.message, code: err.code, resolution: err.resolution }, true);
      }
      if (err instanceof WorkloadLimitError) {
        return toolJsonResult(id, { error: err.userMessage, code: err.safeCode }, true);
      }
      const sanitized = sanitizeError(err, `MCP tool ${toolName}`);
      return toolJsonResult(id, { error: sanitized.error }, true);
    }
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
          {
            uri: 'celestial://system/capabilities',
            name: 'Live System Capabilities',
            description: 'Live memory telemetry, cloud/local mode, FFmpeg encoders, and active MCP tool limits.',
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
    if (uri === 'celestial://system/capabilities') {
      const mem = readMemoryTelemetry();
      const hw = await getServerHardwareProfile();
      const caps = {
        memory: mem,
        hardware: hw,
        limits: {
          maxInlineBase64UploadMB: mem.constrained ? 15 : 50,
          maxRemoteUrlDownloadMB: mem.constrained ? 150 : 1024,
          maxSpotifyTracksPerJob: mem.constrained ? 25 : 200,
          maxBatchItemsPerJob: 20,
        },
        toolCount: MCP_TOOLS.length,
        timestamp: new Date().toISOString(),
      };
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(caps, null, 2) }] },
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
    '> Stateful Streamable HTTP Model Context Protocol (MCP) server exposing all six Celestial Media Hub video/audio tools, real ffprobe inspection, measured compression estimation, job tracking, SSE notifications, and safe command generation.',
    '',
    '## Transport, Sessions & Authentication',
    '',
    `- **Streamable HTTP Endpoint**: \`${siteUrl}/mcp\` (JSON-RPC 2.0 via \`POST\`)`,
    '- **Session Header**: `initialize` returns an `Mcp-Session-Id` header bound to an isolated HS256 JWT identity.',
    '- **Auth Headers**: `Mcp-Session-Id`, `Authorization: Bearer <jwt>`, or `X-API-Key` (cookies are ignored on `/mcp` to prevent CSRF).',
    '- **Live SSE Progress**: Authenticated `GET /mcp` with `Accept: text/event-stream` streams real-time job progress notifications.',
    `- **Large File Uploads**: Stream files larger than inline base64 limits via \`POST ${siteUrl}/api/v1/media/upload\`.`,
    `- **MCP Server Card**: [${siteUrl}/.well-known/mcp/server-card.json](${siteUrl}/.well-known/mcp/server-card.json)`,
    `- **MCP Registry Manifest**: [${siteUrl}/server.json](${siteUrl}/server.json)`,
    '',
    `## Available MCP Tools (${MCP_TOOLS.length})`,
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
  <meta name="description" content="Connect AI agents to all six Celestial Media Hub video and audio processing tools via stateful Streamable HTTP MCP at /mcp." />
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
    <p>Stateful Streamable HTTP Model Context Protocol (MCP) server exposing all six Celestial Media Hub video and audio processing pipelines, real ffprobe inspection, measured compression estimation, SSE job notifications, and safe command generation.</p>
    <h2>Transport, Auth &amp; Large Uploads</h2>
    <ul>
      <li>Streamable HTTP POST endpoint: <code>${siteUrl}/mcp</code></li>
      <li>Authenticated SSE progress stream: <code>GET ${siteUrl}/mcp</code> (<code>Accept: text/event-stream</code> + <code>Mcp-Session-Id</code> or Bearer JWT)</li>
      <li>Large file binary streaming upload: <code>POST ${siteUrl}/api/v1/media/upload</code></li>
      <li>Server Card: <a href="${siteUrl}/.well-known/mcp/server-card.json">${siteUrl}/.well-known/mcp/server-card.json</a></li>
      <li>MCP Registry: <a href="${siteUrl}/server.json">${siteUrl}/server.json</a></li>
    </ul>
    <h2>Exposed MCP Tools (${MCP_TOOLS.length})</h2>
    <ul>${toolsHtml}</ul>
    <h2>Connect via CLI</h2>
    <pre><code>claude mcp add --transport http celestial-media-hub ${siteUrl}/mcp</code></pre>
  </main>
</body>
</html>`;
}
