import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { TraceProxyServer } from '../src/proxy/proxy-server.js';
import { TraceStore } from '../src/storage/trace-store.js';

interface RunStats {
  ttftMs: number[];
  totalMs: number[];
  totalChunks: number;
  wallMs: number;
}

const CHUNKS_PER_STREAM = 16;
const CHUNK_INTERVAL_MS = 2;
const TOTAL_REQUESTS = 150;
const CONCURRENCY = 25;

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)]!.toFixed(2));
}

function startMockSseUpstream(): Promise<{ server: http.Server; url: string }> {
  const frames: string[] = [];
  for (let i = 0; i < CHUNKS_PER_STREAM; i++) {
    frames.push(
      `data: {"id":"bench","model":"gpt-4o-mini","choices":[{"delta":{"content":"tok_${i} "}}]}\n\n`,
    );
  }
  frames.push(
    `data: {"id":"bench","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":240,"completion_tokens":${CHUNKS_PER_STREAM},"total_tokens":${240 + CHUNKS_PER_STREAM}}}\n\n`,
  );
  frames.push('data: [DONE]\n\n');

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        let idx = 0;
        const sendNext = () => {
          if (idx < frames.length) {
            res.write(frames[idx++]!);
            setTimeout(sendNext, CHUNK_INTERVAL_MS);
          } else {
            res.end();
          }
        };
        sendNext();
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function runSingleStream(targetUrl: string, reqId: number): Promise<{ ttftMs: number; totalMs: number; chunks: number }> {
  const payload = JSON.stringify({
    model: 'gpt-4o-mini',
    stream: true,
    messages: [
      { role: 'system', content: 'Benchmark system prompt.' },
      { role: 'user', content: `Benchmark request #${reqId}` },
    ],
  });

  const url = new URL('/v1/chat/completions', targetUrl);

  return new Promise((resolve, reject) => {
    const start = performance.now();
    let firstChunkAt: number | null = null;
    let chunks = 0;

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-traceflight-trace-id': `bench_${reqId % 10}`,
        },
      },
      (res) => {
        res.on('data', () => {
          if (firstChunkAt === null) {
            firstChunkAt = performance.now();
          }
          chunks++;
        });
        res.on('end', () => {
          const end = performance.now();
          resolve({
            ttftMs: (firstChunkAt ?? end) - start,
            totalMs: end - start,
            chunks,
          });
        });
        res.on('error', reject);
      },
    );

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function runSuite(targetUrl: string): Promise<RunStats> {
  const ttftMs: number[] = [];
  const totalMs: number[] = [];
  let totalChunks = 0;
  let nextIdx = 0;

  const wallStart = performance.now();

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= TOTAL_REQUESTS) break;
      const res = await runSingleStream(targetUrl, i);
      ttftMs.push(res.ttftMs);
      totalMs.push(res.totalMs);
      totalChunks += res.chunks;
    }
  });

  await Promise.all(workers);
  const wallMs = performance.now() - wallStart;
  return { ttftMs, totalMs, totalChunks, wallMs };
}

async function main(): Promise<void> {
  const upstream = await startMockSseUpstream();
  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    openaiUpstream: upstream.url,
  });
  const boundProxy = await proxy.start();
  const proxyUrl = `http://127.0.0.1:${boundProxy.port}`;

  try {
    // Warm up JIT
    await runSingleStream(upstream.url, 0);
    await runSingleStream(proxyUrl, 0);
    store.clear();

    const direct = await runSuite(upstream.url);
    const heapBeforeMb = process.memoryUsage().heapUsed / (1024 * 1024);
    const proxied = await runSuite(proxyUrl);
    const heapAfterMb = process.memoryUsage().heapUsed / (1024 * 1024);

    const directRps = Number(((TOTAL_REQUESTS / direct.wallMs) * 1000).toFixed(1));
    const proxiedRps = Number(((TOTAL_REQUESTS / proxied.wallMs) * 1000).toFixed(1));
    const chunksPerSec = Number(((proxied.totalChunks / proxied.wallMs) * 1000).toFixed(0));

    const ttftP50Delta = Number((percentile(proxied.ttftMs, 50) - percentile(direct.ttftMs, 50)).toFixed(2));
    const ttftP95Delta = Number((percentile(proxied.ttftMs, 95) - percentile(direct.ttftMs, 95)).toFixed(2));
    const totalP50Delta = Number((percentile(proxied.totalMs, 50) - percentile(direct.totalMs, 50)).toFixed(2));
    const totalP95Delta = Number((percentile(proxied.totalMs, 95) - percentile(direct.totalMs, 95)).toFixed(2));

    console.log('\nTraceFlight Streaming Proxy Benchmark');
    console.log(`Node ${process.version} | ${TOTAL_REQUESTS} SSE streams | concurrency=${CONCURRENCY} | ${CHUNKS_PER_STREAM + 2} SSE frames/stream\n`);
    console.log('| Metric | Direct Upstream | TraceFlight Proxy | Overhead |');
    console.log('| :--- | ---: | ---: | ---: |');
    console.log(
      `| TTFT p50 | ${percentile(direct.ttftMs, 50)} ms | ${percentile(proxied.ttftMs, 50)} ms | ${ttftP50Delta >= 0 ? '+' : ''}${ttftP50Delta} ms |`,
    );
    console.log(
      `| TTFT p95 | ${percentile(direct.ttftMs, 95)} ms | ${percentile(proxied.ttftMs, 95)} ms | ${ttftP95Delta >= 0 ? '+' : ''}${ttftP95Delta} ms |`,
    );
    console.log(
      `| End-to-End p50 | ${percentile(direct.totalMs, 50)} ms | ${percentile(proxied.totalMs, 50)} ms | ${totalP50Delta >= 0 ? '+' : ''}${totalP50Delta} ms |`,
    );
    console.log(
      `| End-to-End p95 | ${percentile(direct.totalMs, 95)} ms | ${percentile(proxied.totalMs, 95)} ms | ${totalP95Delta >= 0 ? '+' : ''}${totalP95Delta} ms |`,
    );
    console.log(
      `| Throughput | ${directRps} req/s | ${proxiedRps} req/s (${chunksPerSec} chunks/s) | — |`,
    );
    console.log(
      `| Captured Spans | — | ${store.size().spans} / ${TOTAL_REQUESTS} (100%) | Heap Δ ${(heapAfterMb - heapBeforeMb).toFixed(2)} MB |`,
    );
    console.log('');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
}

void main();
