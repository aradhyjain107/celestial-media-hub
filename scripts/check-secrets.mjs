#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.avif',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp4', '.mov', '.webm', '.mkv', '.mp3', '.m4a', '.wav', '.flac', '.ogg',
  '.pdf', '.zip', '.gz', '.tar', '.dmg', '.exe', '.dylib', '.so', '.bin',
]);

const FORBIDDEN_FILE_PATTERNS = [
  { name: 'env-file', test: (p) => /(?:^|\/)\.env(?:\..+)?$/.test(p) && !/(?:^|\/)\.env\.example$/.test(p) },
  { name: 'private-key-file', test: (p) => /\.(?:pem|key|p12|pfx|jks)$/i.test(p) },
  { name: 'cookies-file', test: (p) => /(?:^|\/).*cookies.*\.txt$/i.test(p) },
  { name: 'credentials-json', test: (p) => /(?:^|\/)(?:credentials|service-account.*)\.json$/i.test(p) },
  { name: 'ssh-key-file', test: (p) => /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/.test(p) },
];

const CONTENT_PATTERNS = [
  { name: 'pem-private-key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: 'openai-or-anthropic-key', regex: /\bsk-(?:proj-|ant-)[A-Za-z0-9_-]{20,}\b/ },
  { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { name: 'render-api-key', regex: /\brnd_[A-Za-z0-9]{20,}\b/ },
  { name: 'huggingface-token', regex: /\bhf_[A-Za-z0-9]{25,}\b/ },
  { name: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'stripe-live-key', regex: /\bsk_live_[0-9a-zA-Z]{20,}\b/ },
  { name: 'aws-access-key-id', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'local-macos-home-path', regex: /\/Users\/(?!<)[A-Za-z0-9._-]+\// },
  { name: 'local-windows-home-path', regex: /C:\\Users\\(?!<)[A-Za-z0-9._-]+\\/i },
];

const HARDCODED_ENV_SECRET_REGEX = /\b(SPOTIFY_CLIENT_SECRET|FIREBASE_TOKEN|HF_TOKEN)\s*[:=]\s*['"]?([^\s'"`#,}]+)['"]?/;

function isSafePlaceholder(val) {
  const lower = val.toLowerCase();
  if (!lower) return true;
  if (lower.startsWith('process.env')) return true;
  if (lower.startsWith('$') || lower.includes('${{')) return true;
  if (
    lower.includes('test') ||
    lower.includes('mock') ||
    lower.includes('dummy') ||
    lower.includes('example') ||
    lower.includes('placeholder')
  ) {
    return true;
  }
  return false;
}

function getRepoFiles(stagedOnly) {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '-z'];
  const out = execFileSync('git', args, { encoding: 'utf8' });
  return out.split('\0').filter(Boolean);
}

function getFileContent(repoRoot, relPath, stagedOnly) {
  if (stagedOnly) {
    return execFileSync('git', ['show', `:${relPath}`], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  }
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) return null;
  const stat = fs.statSync(fullPath);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return null;
  return fs.readFileSync(fullPath, 'utf8');
}

function main() {
  const stagedOnly = process.argv.includes('--staged');
  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const files = getRepoFiles(stagedOnly);
  const findings = [];

  for (const relPath of files) {
    const normalized = relPath.replace(/\\/g, '/');

    for (const rule of FORBIDDEN_FILE_PATTERNS) {
      if (rule.test(normalized)) {
        findings.push(`${normalized}:0 [${rule.name}]`);
      }
    }

    const ext = path.extname(normalized).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    if (normalized === 'scripts/check-secrets.mjs') continue;

    let content = null;
    try {
      content = getFileContent(repoRoot, relPath, stagedOnly);
    } catch {
      continue;
    }
    if (content === null || content.includes('\0')) continue;

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;

      for (const rule of CONTENT_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push(`${normalized}:${lineNum} [${rule.name}]`);
        }
      }

      if (!/(?:^|\/)\.env\.example$/.test(normalized)) {
        const match = HARDCODED_ENV_SECRET_REGEX.exec(line);
        if (match && !isSafePlaceholder(match[2])) {
          findings.push(`${normalized}:${lineNum} [hardcoded-${match[1].toLowerCase()}]`);
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`[check-secrets] BLOCKED: found ${findings.length} potential secret/PII leak(s):`);
    for (const item of findings) {
      console.error(`  - ${item}`);
    }
    process.exit(1);
  }

  console.log(`[check-secrets] OK (${files.length} ${stagedOnly ? 'staged' : 'tracked'} files scanned, 0 findings)`);
}

main();
