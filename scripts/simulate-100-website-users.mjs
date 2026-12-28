#!/usr/bin/env node
import fs from 'node:fs';

function parseArgs(argv) {
  const args = argv.slice(2);
  let url = 'https://celestial-media-hub.onrender.com';
  let users = 100;
  let waitOnly = false;
  let waitForGovernor = false;
  let waitNewDeployPrevUptime = null;
  let reportPath = null;

  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--url' && i + 1 < args.length) url = args[++i].replace(/\/+$/, '');
    else if (t === '--users' && i + 1 < args.length) users = Number.parseInt(args[++i], 10);
    else if (t === '--wait-only') waitOnly = true;
    else if (t === '--wait-for-governor') waitForGovernor = true;
    else if (t === '--wait-new-deploy' && i + 1 < args.length) waitNewDeployPrevUptime = Number.parseFloat(args[++i]);
    else if (t === '--report' && i + 1 < args.length) reportPath = args[++i];
  }
  return { url, users: Number.isFinite(users) && users > 0 ? users : 100, waitOnly, waitForGovernor, waitNewDeployPrevUptime, reportPath };
}

function makeTinyWavBase64(durationSec = 0.4, sampleRate = 8000, freq = 440) {
  const numSamples = Math.round(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.4;
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf.toString('base64');
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)]);
}

async function fetchHealth(baseUrl, timeoutMs = 15000) {
  const res = await fetch(`${baseUrl}/api/health`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function waitForGovernorReady(baseUrl, timeoutMs = 300_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const h = await fetchHealth(baseUrl, 20_000);
      if (h?.governor && h.governor.maxQueue >= 100) {
        return h;
      }
      console.error(`[wait] Render still running previous build (governor=${JSON.stringify(h?.governor ?? null)}), retrying in 10s...`);
    } catch (err) {
      console.error(`[wait] Health probe error (${err.message}), retrying in 10s...`);
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  throw new Error('Timed out waiting for new governor.maxQueue >= 100 build on live server');
}

async function callMcp(baseUrl, method, params, headers = {}, id = 1, timeoutMs = 120_000) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, json, text };
}

async function runWebVisitor(baseUrl, idx) {
  const routes = ['/', '/tools/hevc', '/tools/converter', '/tools/trimmer'];
  const route = routes[idx % routes.length];
  const t0 = performance.now();
  try {
    const [pageRes, healthRes, hwRes, authRes] = await Promise.all([
      fetch(`${baseUrl}${route}`, { signal: AbortSignal.timeout(60_000) }),
      fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(60_000) }),
      fetch(`${baseUrl}/api/system/hardware`, { signal: AbortSignal.timeout(60_000) }),
      fetch(`${baseUrl}/api/auth/session`, { signal: AbortSignal.timeout(60_000) }),
    ]);
    // Drain all bodies so Undici recycles keep-alive sockets immediately
    await Promise.all([
      pageRes.arrayBuffer().catch(() => null),
      healthRes.arrayBuffer().catch(() => null),
      hwRes.arrayBuffer().catch(() => null),
    ]);
    const authJson = authRes.ok ? await authRes.json().catch(() => null) : await authRes.arrayBuffer().then(() => null).catch(() => null);
    const latencyMs = performance.now() - t0;
    const ok = pageRes.ok && healthRes.ok && hwRes.ok && authRes.ok && Boolean(authJson?.token);
    return {
      cohort: 'web',
      user: idx + 1,
      ok,
      latencyMs,
      statuses: [pageRes.status, healthRes.status, hwRes.status, authRes.status],
      error: ok ? null : `HTTP ${pageRes.status}/${healthRes.status}/${hwRes.status}/${authRes.status}`,
    };
  } catch (err) {
    return {
      cohort: 'web',
      user: idx + 1,
      ok: false,
      latencyMs: performance.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runMcpAgent(baseUrl, idx) {
  const t0 = performance.now();
  try {
    const init = await callMcp(baseUrl, 'initialize', { protocolVersion: '2025-06-18' }, {}, 1, 30_000);
    if (!init.res.ok) return { cohort: 'mcp-agent', user: idx + 1, ok: false, latencyMs: performance.now() - t0, error: `init HTTP ${init.res.status}` };
    const sessionId = init.res.headers.get('mcp-session-id');
    const hdr = sessionId ? { 'Mcp-Session-Id': sessionId } : {};

    const [list, est, cmd, caps] = await Promise.all([
      callMcp(baseUrl, 'tools/list', {}, hdr, 2, 30_000),
      callMcp(baseUrl, 'tools/call', { name: 'celestial_estimate_compression', arguments: { mediaType: 'video', inputSizeMB: 40, codec: 'hevc', crf: 28 } }, hdr, 3, 30_000),
      callMcp(baseUrl, 'tools/call', { name: 'celestial_build_ffmpeg_command', arguments: { workflow: 'mute', inputFilename: 'clip.mp4' } }, hdr, 4, 30_000),
      callMcp(baseUrl, 'resources/read', { uri: 'celestial://system/capabilities' }, hdr, 5, 30_000),
    ]);
    const ok = list.res.ok && est.res.ok && cmd.res.ok && caps.res.ok && !est.json?.result?.isError && !cmd.json?.result?.isError;
    return {
      cohort: 'mcp-agent',
      user: idx + 1,
      ok,
      latencyMs: performance.now() - t0,
      error: ok ? null : `list=${list.res.status} est=${est.res.status} cmd=${cmd.res.status} caps=${caps.res.status}`,
    };
  } catch (err) {
    return { cohort: 'mcp-agent', user: idx + 1, ok: false, latencyMs: performance.now() - t0, error: err.message };
  }
}

async function runMediaPipelineUser(baseUrl, idx, wavB64) {
  const t0 = performance.now();
  try {
    const init = await callMcp(baseUrl, 'initialize', { protocolVersion: '2025-06-18' }, {}, 1, 30_000);
    if (!init.res.ok) return { cohort: 'media-pipeline', user: idx + 1, ok: false, latencyMs: performance.now() - t0, error: `init HTTP ${init.res.status}` };
    const sessionId = init.res.headers.get('mcp-session-id');
    const hdr = sessionId ? { 'Mcp-Session-Id': sessionId } : {};

    const up = await callMcp(baseUrl, 'tools/call', {
      name: 'celestial_upload_media',
      arguments: { filename: `u${idx + 1}.wav`, base64Data: wavB64 },
    }, hdr, 2, 90_000);
    const mediaId = up.json?.result?.structuredContent?.mediaId;
    if (!up.res.ok || !mediaId) {
      return { cohort: 'media-pipeline', user: idx + 1, ok: false, latencyMs: performance.now() - t0, error: `upload failed (${up.res.status})` };
    }

    const jobCall = await callMcp(baseUrl, 'tools/call', {
      name: 'celestial_trim_merge_audio',
      arguments: {
        inputMediaId: mediaId,
        mode: 'trim',
        startTime: 0,
        endTime: 0.3,
        outputFormat: 'mp3',
        waitForCompletion: true,
        waitTimeoutMs: 50_000,
      },
    }, hdr, 3, 90_000);

    let snap = jobCall.json?.result?.structuredContent;
    const jobId = snap?.jobId;
    let polls = 0;
    while (jobId && ['queued', 'processing', 'postprocess'].includes(snap?.status) && polls < 40) {
      polls += 1;
      await new Promise((r) => setTimeout(r, 2500));
      const st = await callMcp(baseUrl, 'tools/call', {
        name: 'celestial_manage_job',
        arguments: { action: 'status', jobId },
      }, hdr, 10 + polls, 45_000);
      snap = st.json?.result?.structuredContent;
    }

    if (snap?.status !== 'done' || !snap?.primaryDownloadUrl) {
      return {
        cohort: 'media-pipeline',
        user: idx + 1,
        ok: false,
        latencyMs: performance.now() - t0,
        error: `job status=${snap?.status} err=${snap?.error || 'none'}`,
      };
    }

    const dlRes = await fetch(snap.primaryDownloadUrl, { signal: AbortSignal.timeout(60_000) });
    const bytes = dlRes.ok ? await dlRes.arrayBuffer() : new ArrayBuffer(0);
    const ok = dlRes.ok && bytes.byteLength > 100;
    return {
      cohort: 'media-pipeline',
      user: idx + 1,
      ok,
      latencyMs: performance.now() - t0,
      outputBytes: bytes.byteLength,
      error: ok ? null : `download HTTP ${dlRes.status} bytes=${bytes.byteLength}`,
    };
  } catch (err) {
    return { cohort: 'media-pipeline', user: idx + 1, ok: false, latencyMs: performance.now() - t0, error: err.message };
  }
}

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.waitOnly) {
    const ready = await waitForGovernorReady(opts.url);
    console.log(JSON.stringify({ ready: true, health: ready }, null, 2));
    return;
  }

  if (opts.waitNewDeployPrevUptime !== null && Number.isFinite(opts.waitNewDeployPrevUptime)) {
    const start = Date.now();
    while (Date.now() - start < 300_000) {
      try {
        const h = await fetchHealth(opts.url, 20_000);
        if (typeof h?.uptime === 'number' && h.uptime < opts.waitNewDeployPrevUptime && h.status === 'ok') {
          console.error(`[wait] New deploy detected (uptime=${h.uptime}s < prev=${opts.waitNewDeployPrevUptime}s)`);
          break;
        }
        console.error(`[wait] Still on previous deploy (uptime=${h?.uptime}s), retrying in 10s...`);
      } catch (err) {
        console.error(`[wait] Health probe error (${err.message}), retrying in 10s...`);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  const beforeHealth = opts.waitForGovernor
    ? await waitForGovernorReady(opts.url)
    : await fetchHealth(opts.url, 30_000);

  const wavB64 = makeTinyWavBase64(0.4, 8000, 440);
  let peakMemoryMB = beforeHealth.memoryMB ?? 0;
  let peakQueued = 0;
  const samples = [];
  let sampling = true;

  const sampler = (async () => {
    while (sampling) {
      try {
        const s = await fetchHealth(opts.url, 15_000);
        peakMemoryMB = Math.max(peakMemoryMB, s.memoryMB ?? 0);
        const q = (s.governor?.queuedFast ?? 0) + (s.governor?.queuedHeavy ?? 0);
        peakQueued = Math.max(peakQueued, q);
        samples.push({ t: s.timestamp, memoryMB: s.memoryMB, governor: s.governor });
      } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
  })();

  const webCount = Math.round(opts.users * 0.4);
  const mcpCount = Math.round(opts.users * 0.35);
  const mediaCount = Math.max(0, opts.users - webCount - mcpCount);

  const wallStart = performance.now();
  let results;
  let wallMs;
  try {
    const tasks = [];
    for (let i = 0; i < webCount; i++) tasks.push(runWebVisitor(opts.url, i));
    for (let i = 0; i < mcpCount; i++) tasks.push(runMcpAgent(opts.url, webCount + i));
    for (let i = 0; i < mediaCount; i++) tasks.push(runMediaPipelineUser(opts.url, webCount + mcpCount + i, wavB64));

    results = await Promise.all(tasks);
    wallMs = Math.round(performance.now() - wallStart);
  } finally {
    sampling = false;
    await sampler.catch(() => {});
  }

  const afterHealth = await fetchHealth(opts.url, 20_000).catch(() => null);
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;

  const cohortStats = (name) => {
    const sub = results.filter((r) => r.cohort === name);
    const lats = sub.map((r) => r.latencyMs).sort((a, b) => a - b);
    return {
      total: sub.length,
      succeeded: sub.filter((r) => r.ok).length,
      failed: sub.filter((r) => !r.ok).length,
      p50Ms: percentile(lats, 50),
      p95Ms: percentile(lats, 95),
      p99Ms: percentile(lats, 99),
      sampleErrors: sub.filter((r) => !r.ok).slice(0, 5).map((r) => r.error),
    };
  };

  const allLats = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const summary = {
    url: opts.url,
    totalUsers: results.length,
    succeeded,
    failed,
    wallMs,
    p50Ms: percentile(allLats, 50),
    p95Ms: percentile(allLats, 95),
    p99Ms: percentile(allLats, 99),
    uptimeBefore: beforeHealth.uptime,
    uptimeAfter: afterHealth?.uptime ?? null,
    zeroOomRestarts: afterHealth ? afterHealth.uptime >= beforeHealth.uptime : null,
    memoryBeforeMB: beforeHealth.memoryMB,
    peakMemoryMB,
    memoryLimitMB: beforeHealth.memoryLimitMB,
    constrained: beforeHealth.constrained,
    peakQueued,
    cohorts: {
      web: cohortStats('web'),
      mcpAgent: cohortStats('mcp-agent'),
      mediaPipeline: cohortStats('media-pipeline'),
    },
    samplesCount: samples.length,
  };

  if (opts.reportPath) {
    fs.writeFileSync(opts.reportPath, JSON.stringify({ summary, samples, results }, null, 2));
  }
  console.log(JSON.stringify(summary, null, 2));
  if (failed > 0) process.exitCode = 1;
}

main()
  .then(() => {
    process.exit(process.exitCode || 0);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
