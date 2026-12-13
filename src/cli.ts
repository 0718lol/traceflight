#!/usr/bin/env node
import { join } from 'node:path';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from './core/exporter.js';
import { buildDemoSpans } from './demo/seed-traces.js';
import { TraceProxyServer } from './proxy/proxy-server.js';
import { StudioServer } from './server/studio-server.js';
import { TraceStore } from './storage/trace-store.js';

interface CliFlags {
  command: string;
  args: string[];
  proxyPort: number;
  uiPort: number;
  host: string;
  dataFile: string;
  format: 'markdown' | 'test';
}

function parseArgs(argv: string[]): CliFlags {
  const command = argv[0] ?? 'start';
  const rest = argv.slice(1);
  const args: string[] = [];
  let proxyPort = Number(process.env.TRACEFLIGHT_PROXY_PORT ?? 4318);
  let uiPort = Number(process.env.TRACEFLIGHT_UI_PORT ?? 4319);
  let host = process.env.TRACEFLIGHT_HOST ?? '127.0.0.1';
  let dataFile = process.env.TRACEFLIGHT_DATA ?? join(process.cwd(), '.traceflight', 'traces.jsonl');
  let format: 'markdown' | 'test' = 'markdown';

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--proxy-port' && rest[i + 1]) {
      proxyPort = Number(rest[++i]);
    } else if (token === '--ui-port' && rest[i + 1]) {
      uiPort = Number(rest[++i]);
    } else if (token === '--host' && rest[i + 1]) {
      host = rest[++i]!;
    } else if (token === '--data' && rest[i + 1]) {
      dataFile = rest[++i]!;
    } else if (token === '--format' && rest[i + 1]) {
      const f = rest[++i];
      if (f === 'test' || f === 'markdown') format = f;
    } else {
      args.push(token);
    }
  }

  return { command, args, proxyPort, uiPort, host, dataFile, format };
}

function printHelp(): void {
  console.log(`
TraceFlight — Local-first AI Agent Flight Recorder & Time-Travel Debugger

Usage:
  traceflight start [options]           Start streaming LLM proxy + Studio Web UI
  traceflight demo  [options]           Start with pre-seeded Agent failure traces (no API key needed)
  traceflight export <traceId> [opts]   Export redacted Markdown postmortem or regression test
  traceflight stats [options]           Print summary of recorded local traces

Options:
  --proxy-port <port>   Proxy listening port (default: 4318)
  --ui-port <port>      Studio Web UI port (default: 4319)
  --host <addr>         Bind address (default: 127.0.0.1)
  --data <path>         JSONL WAL file path (default: ./.traceflight/traces.jsonl)
  --format <type>       Export format: markdown | test (default: markdown)
`);
}

async function runServer(flags: CliFlags, seedDemo: boolean): Promise<void> {
  const store = new TraceStore(seedDemo ? undefined : flags.dataFile);
  if (seedDemo) {
    for (const span of buildDemoSpans()) {
      store.addSpan(span);
    }
  }

  const proxy = new TraceProxyServer(store, { host: flags.host, port: flags.proxyPort });
  const studio = new StudioServer(store, {
    host: flags.host,
    port: flags.uiPort,
    proxyPort: flags.proxyPort,
  });

  const boundProxy = await proxy.start();
  const boundStudio = await studio.start();

  console.log(`
  TraceFlight Flight Recorder is live${seedDemo ? ' (DEMO MODE — 3 realistic traces pre-loaded)' : ''}

  Studio UI   ->  http://${boundStudio.host}:${boundStudio.port}
  LLM Proxy   ->  http://${boundProxy.host}:${boundProxy.port}

  Point your Agent SDKs at TraceFlight:
    OPENAI_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/v1
    ANTHROPIC_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/anthropic
    GEMINI_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/gemini
`);

  const shutdown = async () => {
    await Promise.all([proxy.stop(), studio.stop()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.command === '--help' || flags.command === '-h' || flags.command === 'help') {
    printHelp();
    return;
  }

  if (flags.command === 'start') {
    await runServer(flags, false);
    return;
  }

  if (flags.command === 'demo') {
    await runServer(flags, true);
    return;
  }

  if (flags.command === 'stats') {
    const store = new TraceStore(flags.dataFile);
    const traces = store.listTraces();
    console.log(`Recorded ${traces.length} trace(s) in ${flags.dataFile}:`);
    for (const t of traces) {
      const badge = t.anomalies.length > 0 ? ` [${t.anomalies.length} anomalies]` : ' [healthy]';
      console.log(
        `  - ${t.traceId} | ${t.spanCount} steps | ${t.totalTokens} tok | $${t.totalCostUsd.toFixed(5)}${badge} | ${t.title}`,
      );
    }
    return;
  }

  if (flags.command === 'export') {
    const traceId = flags.args[0];
    if (!traceId) {
      console.error('Error: traceId is required. Usage: traceflight export <traceId>');
      process.exit(1);
    }
    const store = new TraceStore(flags.dataFile);
    const trace = store.getTrace(traceId);
    if (!trace) {
      console.error(`Error: trace "${traceId}" not found in ${flags.dataFile}`);
      process.exit(1);
    }
    const out =
      flags.format === 'test'
        ? exportTraceToRegressionTest(trace)
        : exportTraceToMarkdown(trace);
    process.stdout.write(out);
    return;
  }

  console.error(`Unknown command: ${flags.command}`);
  printHelp();
  process.exit(1);
}

void main();
