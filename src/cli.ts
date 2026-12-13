#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportTraceToEvalSuite, runEvalSuite, type EvalSuite } from './core/eval-runner.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from './core/exporter.js';
import { exportTraceToOtlpJson } from './core/otel-exporter.js';
import { buildDemoSpans } from './demo/seed-traces.js';
import { TraceFlightMcpServer } from './mcp-server/traceflight-mcp.js';
import { McpStdioInterceptor } from './proxy/mcp-stdio.js';
import { TraceProxyServer } from './proxy/proxy-server.js';
import { StudioServer } from './server/studio-server.js';
import { TraceStore } from './storage/trace-store.js';

interface CliFlags {
  command: string;
  args: string[];
  passthroughArgs: string[];
  proxyPort: number;
  uiPort: number;
  host: string;
  dataFile: string;
  traceId?: string;
  format: 'markdown' | 'test' | 'otlp' | 'eval';
  mode: 'mock' | 'live';
  json: boolean;
  demo: boolean;
}

function parseArgs(argv: string[]): CliFlags {
  const command = argv[0] ?? 'start';
  const rest = argv.slice(1);
  const sepIdx = rest.indexOf('--');
  const flagTokens = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  const passthroughArgs = sepIdx === -1 ? [] : rest.slice(sepIdx + 1);

  const args: string[] = [];
  let proxyPort = Number(process.env.TRACEFLIGHT_PROXY_PORT ?? 4318);
  let uiPort = Number(process.env.TRACEFLIGHT_UI_PORT ?? 4319);
  let host = process.env.TRACEFLIGHT_HOST ?? '127.0.0.1';
  let dataFile = process.env.TRACEFLIGHT_DATA ?? join(process.cwd(), '.traceflight', 'traces.jsonl');
  let traceId: string | undefined;
  let format: CliFlags['format'] = 'markdown';
  let mode: 'mock' | 'live' = 'mock';
  let json = false;
  let demo = false;

  for (let i = 0; i < flagTokens.length; i++) {
    const token = flagTokens[i]!;
    if (token === '--proxy-port' && flagTokens[i + 1]) {
      proxyPort = Number(flagTokens[++i]);
    } else if (token === '--ui-port' && flagTokens[i + 1]) {
      uiPort = Number(flagTokens[++i]);
    } else if (token === '--host' && flagTokens[i + 1]) {
      host = flagTokens[++i]!;
    } else if (token === '--data' && flagTokens[i + 1]) {
      dataFile = flagTokens[++i]!;
    } else if (token === '--trace-id' && flagTokens[i + 1]) {
      traceId = flagTokens[++i]!;
    } else if (token === '--format' && flagTokens[i + 1]) {
      const f = flagTokens[++i];
      if (f === 'test' || f === 'markdown' || f === 'otlp' || f === 'eval') format = f;
    } else if (token === '--mode' && flagTokens[i + 1]) {
      const m = flagTokens[++i];
      if (m === 'mock' || m === 'live') mode = m;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--demo') {
      demo = true;
    } else {
      args.push(token);
    }
  }

  return {
    command,
    args,
    passthroughArgs,
    proxyPort,
    uiPort,
    host,
    dataFile,
    traceId,
    format,
    mode,
    json,
    demo,
  };
}

function printHelp(): void {
  console.log(`
TraceFlight v1.0 — Local-first AI Agent & MCP Flight Recorder, Context X-Ray & CI Eval Gate

Usage:
  traceflight start [options]                 Start streaming LLM + MCP HTTP proxy & Studio UI
  traceflight demo  [options]                 Start with pre-seeded Agent + MCP failure traces
  traceflight serve-mcp [--demo] [--data]     Run TraceFlight as an MCP server for Claude Code / Cursor
  traceflight mcp [opts] -- <cmd> [args...]   Wrap any stdio MCP server & record JSON-RPC calls
  traceflight eval <suite.json> [options]     Run executable CI regression eval gate (exit 0/1)
  traceflight export <traceId> [opts]         Export markdown | test | otlp | eval
  traceflight stats [options]                 Print summary of recorded local traces

Options:
  --proxy-port <port>   Proxy listening port (default: 4318)
  --ui-port <port>      Studio Web UI port (default: 4319)
  --host <addr>         Bind address (default: 127.0.0.1)
  --data <path>         JSONL WAL file path (default: ./.traceflight/traces.jsonl)
  --trace-id <id>       Trace ID to group MCP stdio spans
  --format <type>       Export format: markdown | test | otlp | eval (default: markdown)
  --mode <mode>         Eval execution mode: mock | live (default: mock)
  --json                Output machine-readable JSON (for CI pipelines)
  --demo                Seed demo traces in serve-mcp mode
`);
}

async function runServer(flags: CliFlags, seedDemo: boolean): Promise<void> {
  const store = new TraceStore(seedDemo ? undefined : flags.dataFile);
  if (seedDemo) {
    for (const span of buildDemoSpans()) {
      store.addSpan(span);
    }
  } else {
    // Live cross-process WAL tailing: external `traceflight mcp` processes stream straight into Studio UI
    store.startWatching();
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
  TraceFlight Flight Recorder is live${seedDemo ? ' (DEMO MODE — 4 realistic traces pre-loaded)' : ''}

  Studio UI   ->  http://${boundStudio.host}:${boundStudio.port}
  LLM Proxy   ->  http://${boundProxy.host}:${boundProxy.port}

  Point your Agent SDKs & MCP clients at TraceFlight:
    OPENAI_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/v1
    DEEPSEEK_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/deepseek/v1
    ANTHROPIC_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/anthropic
    GEMINI_BASE_URL=http://${boundProxy.host}:${boundProxy.port}/gemini
    MCP_HTTP_URL=http://${boundProxy.host}:${boundProxy.port}/mcp
`);

  const shutdown = async () => {
    store.stopWatching();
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

  if (flags.command === 'serve-mcp') {
    const store = new TraceStore(flags.demo ? undefined : flags.dataFile);
    if (flags.demo) {
      for (const span of buildDemoSpans()) {
        store.addSpan(span);
      }
    }
    const mcpServer = new TraceFlightMcpServer(store);
    await mcpServer.start();
    return;
  }

  if (flags.command === 'eval') {
    const suitePath = flags.args[0];
    if (!suitePath) {
      console.error('Error: eval suite JSON path is required. Usage: traceflight eval <suite.json>');
      process.exit(1);
    }
    const suite = JSON.parse(readFileSync(suitePath, 'utf8')) as EvalSuite;
    const apiKey =
      process.env.TRACEFLIGHT_EVAL_API_KEY ??
      process.env.OPENAI_API_KEY ??
      process.env.DEEPSEEK_API_KEY ??
      process.env.ANTHROPIC_API_KEY;
    const report = await runEvalSuite(suite, {
      mode: flags.mode,
      apiKey: flags.mode === 'live' ? apiKey : undefined,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `\nTraceFlight Eval Gate: ${report.suiteName} (${report.mode}) — ${report.passed ? 'PASS' : 'FAIL'} (${report.passedCases}/${report.totalCases})\n`,
      );
      for (const r of report.results) {
        console.log(
          `  ${r.passed ? '[PASS]' : '[FAIL]'} ${r.id} (${r.model}) | ${r.latencyMs}ms | $${r.costUsd.toFixed(5)}`,
        );
        for (const a of r.assertions) {
          console.log(`      ${a.passed ? 'ok' : 'FAIL'}  ${a.rule} (${a.detail})`);
        }
      }
      console.log(
        `\nSummary: ${report.passedCases} passed, ${report.failedCases} failed | Total Cost: $${report.totalCostUsd.toFixed(5)}\n`,
      );
    }
    process.exit(report.passed ? 0 : 1);
  }

  if (flags.command === 'mcp') {
    const cmdTokens = flags.passthroughArgs.length > 0 ? flags.passthroughArgs : flags.args;
    const targetCmd = cmdTokens[0];
    if (!targetCmd) {
      console.error('Error: MCP server command required. Usage: traceflight mcp -- npx <mcp-server>');
      process.exit(1);
    }
    const store = new TraceStore(flags.dataFile);
    const interceptor = new McpStdioInterceptor(store, {
      command: targetCmd,
      args: cmdTokens.slice(1),
      traceId: flags.traceId,
    });
    const exitCode = await interceptor.run();
    process.exit(exitCode);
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
    let out: string;
    if (flags.format === 'test') {
      out = exportTraceToRegressionTest(trace);
    } else if (flags.format === 'otlp') {
      out = JSON.stringify(exportTraceToOtlpJson(trace), null, 2);
    } else if (flags.format === 'eval') {
      out = JSON.stringify(exportTraceToEvalSuite(trace), null, 2);
    } else {
      out = exportTraceToMarkdown(trace);
    }
    process.stdout.write(out);
    return;
  }

  console.error(`Unknown command: ${flags.command}`);
  printHelp();
  process.exit(1);
}

void main();
