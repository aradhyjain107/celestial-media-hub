#!/usr/bin/env node

const DEFAULT_URL = 'https://celestial-media-hub.onrender.com';
const VERSION = '2.0.0';

function parseArgs(argv) {
  const args = argv.slice(2);
  let baseUrl = process.env.CELESTIAL_API_URL || DEFAULT_URL;
  let jsonFlag = false;
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--help' || token === '-h') {
      return { help: true, version: false, baseUrl, jsonFlag, positionals };
    }
    if (token === '--version' || token === '-v') {
      return { help: false, version: true, baseUrl, jsonFlag, positionals };
    }
    if (token === '--json') {
      jsonFlag = true;
      continue;
    }
    if (token === '--url' && i + 1 < args.length) {
      baseUrl = args[++i];
      continue;
    }
    if (token.startsWith('--url=')) {
      baseUrl = token.slice('--url='.length);
      continue;
    }
    positionals.push(token);
  }

  return { help: false, version: false, baseUrl: baseUrl.replace(/\/+$/, ''), jsonFlag, positionals };
}

function printHelp() {
  console.log(`celestial-media-hub CLI v${VERSION}

Usage:
  celestial-media-hub <command> [options]

Commands:
  tools [slug]      List studio tools or inspect one tool by slug (muter|hevc|converter|youtube|trimmer|spotify)
  health            Check live service health and memory status
  hardware          Inspect FFmpeg and GPU encoder capabilities
  openapi           Fetch the OpenAPI 3.1.0 specification JSON
  mcp-tools         List tools exposed by the Streamable HTTP MCP server (/mcp)

Options:
  --url <baseUrl>   Target server URL (default: ${DEFAULT_URL})
  --json            Print raw JSON output
  -v, --version     Show CLI version
  -h, --help        Show this help message
`);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.version) {
    console.log(VERSION);
    return;
  }
  if (opts.help || opts.positionals.length === 0) {
    printHelp();
    return;
  }

  const [command, subArg] = opts.positionals;
  let res;
  if (command === 'tools') {
    const endpoint = subArg
      ? `${opts.baseUrl}/api/v1/tools?slug=${encodeURIComponent(subArg)}`
      : `${opts.baseUrl}/api/v1/tools`;
    res = await fetch(endpoint, { headers: { Accept: 'application/json' } });
  } else if (command === 'health') {
    res = await fetch(`${opts.baseUrl}/api/health`, { headers: { Accept: 'application/json' } });
  } else if (command === 'hardware') {
    res = await fetch(`${opts.baseUrl}/api/system/hardware`, { headers: { Accept: 'application/json' } });
  } else if (command === 'openapi') {
    res = await fetch(`${opts.baseUrl}/openapi.json`, { headers: { Accept: 'application/json' } });
  } else if (command === 'mcp-tools') {
    res = await fetch(`${opts.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
  } else {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {}

  if (!res.ok) {
    console.error(parsed ? JSON.stringify(parsed, null, 2) : text);
    process.exitCode = 1;
    return;
  }

  if (opts.jsonFlag || command === 'openapi' || parsed === null) {
    console.log(parsed ? JSON.stringify(parsed, null, 2) : text);
    return;
  }

  console.log(JSON.stringify(parsed, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
