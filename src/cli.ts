#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportTraceToEvalSuite, runEvalSuite, type EvalSuite } from './core/eval-runner.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from './core/exporter.js';
import { buildClaudeCodeHooksConfig } from './core/hooks.js';
import { exportTraceToOtlpJson } from './core/otel-exporter.js';
import { scanLocalCodingAgentSessions } from './core/session-importer.js';
import { TraceFlightMcpServer } from './mcp-server/traceflight-mcp.js';
import { McpStdioInterceptor } from './proxy/mcp-stdio.js';
import { TraceProxyServer } from './proxy/proxy-server.js';
import { StudioServer } from './server/studio-server.js';
import { TraceStore } from './storage/trace-store.js';
import type { GuardrailPolicy, Span } from './types/trace.js';

interface CliFlags {
  command: string;
  args: string[];
  passthroughArgs: string[];
  proxyPort: number;
  uiPort: number;
  host: string;
  dbPath: string;
  traceId?: string;
  format: 'markdown' | 'test' | 'otlp' | 'eval';
  json: boolean;
  maxCost?: number;
  maxLoops?: number;
  blockSecrets: boolean;
  cache: boolean;
  printOnly: boolean;
}

function readPkgVersion(): string {
  for (const rel of ['../../package.json', '../package.json']) {
    try {
      const pkgPath = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(pkgPath)) {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // try next candidate
    }
  }
  return '0.0.0';
}

const PKG_VERSION = readPkgVersion();

function defaultDbPath(): string {
  return process.env.TRACEFLIGHT_DB ?? join(homedir(), '.traceflight', 'traceflight.db');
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
  let dbPath = defaultDbPath();
  let traceId: string | undefined;
  let format: CliFlags['format'] = 'markdown';
  let json = false;
  let maxCost: number | undefined;
  let maxLoops: number | undefined;
  let blockSecrets = true;
  let cache = false;
  let printOnly = false;

  for (let i = 0; i < flagTokens.length; i++) {
    const token = flagTokens[i]!;
    if (token === '--proxy-port' && flagTokens[i + 1]) {
      proxyPort = Number(flagTokens[++i]);
    } else if (token === '--ui-port' && flagTokens[i + 1]) {
      uiPort = Number(flagTokens[++i]);
    } else if (token === '--host' && flagTokens[i + 1]) {
      host = flagTokens[++i]!;
    } else if ((token === '--db' || token === '--data') && flagTokens[i + 1]) {
      dbPath = flagTokens[++i]!;
    } else if (token === '--trace-id' && flagTokens[i + 1]) {
      traceId = flagTokens[++i]!;
    } else if (token === '--format' && flagTokens[i + 1]) {
      const f = flagTokens[++i];
      if (f === 'test' || f === 'markdown' || f === 'otlp' || f === 'eval') format = f;
    } else if (token === '--max-cost' && flagTokens[i + 1]) {
      maxCost = Number(flagTokens[++i]);
    } else if (token === '--max-loops' && flagTokens[i + 1]) {
      maxLoops = Number(flagTokens[++i]);
    } else if (token === '--no-dlp') {
      blockSecrets = false;
    } else if (token === '--cache') {
      cache = true;
    } else if (token === '--print') {
      printOnly = true;
    } else if (token === '--json') {
      json = true;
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
    dbPath,
    traceId,
    format,
    json,
    maxCost,
    maxLoops,
    blockSecrets,
    cache,
    printOnly,
  };
}

function buildGuardrails(flags: CliFlags): Partial<GuardrailPolicy> {
  const hasLimit = flags.maxCost !== undefined || flags.maxLoops !== undefined;
  return {
    enabled: hasLimit,
    maxTraceCostUsd: flags.maxCost ?? 1.0,
    maxIdenticalToolLoops: flags.maxLoops ?? 3,
    blockSecretExfiltration: flags.blockSecrets,
    enableDevCache: flags.cache,
  };
}

function printHelp(): void {
  console.log(`
TraceFlight v${PKG_VERSION} — Local-first AI Agent & MCP Flight Recorder (SQLite WAL + FTS5)

Usage:
  traceflight start [options]                     Start streaming proxy + React Studio UI
  traceflight run [opts] -- <cmd> [args...]       Wrap Claude Code / Codex / any Agent with zero config
  traceflight watch [options]                     Live terminal ticker of cost, TTFT & circuit-breaker kills
  traceflight import-sessions [options]           Import local Claude Code / Codex JSONL logs into SQLite
  traceflight serve-mcp [options]                 Run TraceFlight as an MCP server for Claude Code / Cursor
  traceflight mcp [opts] -- <cmd> [args...]       Wrap any stdio MCP server & record JSON-RPC calls
  traceflight eval <suite.json> [options]         Run live CI regression eval gate (exit 0/1)
  traceflight export <traceId> [opts]             Export markdown | test | otlp | eval
  traceflight stats [options]                     Print SQLite analytics summary

Options:
  --proxy-port <port>   Proxy listening port (default: 4318)
  --ui-port <port>      Studio Web UI port (default: 4319)
  --host <addr>         Bind address (default: 127.0.0.1)
  --db <path>           SQLite database path (default: ~/.traceflight/traceflight.db)
  --max-cost <usd>      Enable Circuit Breaker per-trace budget cap (e.g. 0.50)
  --max-loops <n>       Enable Circuit Breaker identical tool-loop kill threshold (e.g. 3)
  --trace-id <id>       Trace ID override
  --format <type>       Export format: markdown | test | otlp | eval
  --json                Output machine-readable JSON

Examples:
  traceflight run --max-cost 0.50 --max-loops 3 -- claude
  traceflight run -- python my_agent.py
  traceflight start
`);
}

async function runServer(flags: CliFlags): Promise<void> {
  const store = new TraceStore(flags.dbPath);
  store.startWatching();

  const proxy = new TraceProxyServer(store, {
    host: flags.host,
    port: flags.proxyPort,
    guardrails: buildGuardrails(flags),
  });
  const studio = new StudioServer(store, {
    host: flags.host,
    port: flags.uiPort,
    proxyPort: flags.proxyPort,
    proxy,
  });

  const boundProxy = await proxy.start();
  const boundStudio = await studio.start();
  const g = proxy.getGuardrails();

  console.log(`
  TraceFlight v${PKG_VERSION} (SQLite WAL + FTS5)

  Studio UI        ->  http://${boundStudio.host}:${boundStudio.port}
  LLM / MCP Proxy  ->  http://${boundProxy.host}:${boundProxy.port}
  Database         ->  ${flags.dbPath}
  Circuit Breaker  ->  ${g.enabled ? `ACTIVE (max $${g.maxTraceCostUsd}/trace, max ${g.maxIdenticalToolLoops} identical loops)` : 'OFF (toggle in Studio UI or pass --max-cost)'}

  Wrap any Coding Agent in one command:
    traceflight run -- claude
    traceflight run -- codex
    traceflight run --max-cost 0.50 -- python my_agent.py
`);

  const shutdown = async () => {
    store.close();
    await Promise.all([proxy.stop(), studio.stop()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function runWrappedCommand(flags: CliFlags): Promise<void> {
  const cmdTokens = flags.passthroughArgs.length > 0 ? flags.passthroughArgs : flags.args;
  const targetCmd = cmdTokens[0];
  if (!targetCmd) {
    console.error('Error: command required. Example: traceflight run -- claude');
    process.exit(1);
  }

  const store = new TraceStore(flags.dbPath);
  const proxy = new TraceProxyServer(store, {
    host: flags.host,
    port: 0, // Ephemeral port avoids collisions with an already-running `traceflight start`
    guardrails: buildGuardrails(flags),
  });
  const bound = await proxy.start();
  const runTraceId = flags.traceId ?? `run_${targetCmd.replace(/[^a-zA-Z0-9]/g, '')}_${randomUUID().slice(0, 8)}`;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENAI_BASE_URL: `http://${bound.host}:${bound.port}/v1`,
    ANTHROPIC_BASE_URL: `http://${bound.host}:${bound.port}/anthropic`,
    GEMINI_BASE_URL: `http://${bound.host}:${bound.port}/gemini`,
    DEEPSEEK_BASE_URL: `http://${bound.host}:${bound.port}/deepseek/v1`,
    TRACEFLIGHT_TRACE_ID: runTraceId,
  };

  console.error(
    `[traceflight] Capturing "${cmdTokens.join(' ')}" via http://${bound.host}:${bound.port} (trace: ${runTraceId})`,
  );

  const child = spawn(targetCmd, cmdTokens.slice(1), {
    stdio: 'inherit',
    env,
  });

  const exitCode = await new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 0));
    child.on('error', (err) => {
      console.error(`[traceflight] Failed to launch "${targetCmd}": ${err.message}`);
      resolve(1);
    });
  });

  const summary = store.getTrace(runTraceId);
  if (summary) {
    console.error(
      `\n[traceflight] Run Summary (${runTraceId}): ${summary.spanCount} calls | ${summary.totalTokens.toLocaleString()} tok | $${summary.totalCostUsd.toFixed(5)} | ${(summary.totalLatencyMs / 1000).toFixed(2)}s | ${summary.anomalies.length} anomaly(s)`,
    );
  }

  await proxy.stop();
  store.close();
  process.exit(exitCode);
}

async function runWatchTicker(flags: CliFlags): Promise<void> {
  const store = new TraceStore(flags.dbPath);
  store.startWatching(400);

  console.log(`TraceFlight Live Ticker (${flags.dbPath}) — press Ctrl+C to exit\n`);
  const formatSpanLine = (s: Span) => {
    const time = new Date(s.startedAt).toTimeString().slice(0, 8);
    const ttft = s.metrics.ttftMs !== null ? `ttft:${s.metrics.ttftMs}ms` : 'ttft:—';
    const tag = s.status.toUpperCase().padEnd(8);
    return `[${time}] ${tag} ${s.provider.padEnd(9)} ${s.model.padEnd(22)} ${String(s.metrics.latencyMs).padStart(5)}ms ${ttft.padEnd(11)} ${String(s.metrics.usage.totalTokens).padStart(6)} tok  $${s.metrics.costUsd.toFixed(5)}  ${s.traceId}`;
  };

  store.on('span', (span) => {
    console.log(formatSpanLine(span));
  });

  process.on('SIGINT', () => {
    store.close();
    process.exit(0);
  });
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.command === '--help' || flags.command === '-h' || flags.command === 'help') {
    printHelp();
    return;
  }

  if (flags.command === '--version' || flags.command === '-v' || flags.command === 'version') {
    console.log(`traceflight v${PKG_VERSION}`);
    return;
  }

  if (flags.command === 'start') {
    await runServer(flags);
    return;
  }

  if (flags.command === 'run') {
    await runWrappedCommand(flags);
    return;
  }

  if (flags.command === 'watch') {
    await runWatchTicker(flags);
    return;
  }

  if (flags.command === 'hooks') {
    const sub = flags.args[0] ?? 'install';
    const config = buildClaudeCodeHooksConfig(flags.uiPort);
    if (flags.printOnly || sub === 'print') {
      console.log(JSON.stringify(config, null, 2));
      return;
    }
    const claudeDir = join(process.cwd(), '.claude');
    const settingsPath = join(claudeDir, 'settings.local.json');
    mkdirSync(claudeDir, { recursive: true });
    let existing: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      try {
        existing = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }
    const merged = {
      ...existing,
      hooks: {
        ...((existing.hooks && typeof existing.hooks === 'object' ? existing.hooks : {}) as Record<string, unknown>),
        ...(config.hooks as Record<string, unknown>),
      },
    };
    writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    console.log(`Installed TraceFlight Claude Code Hooks into ${settingsPath} (target: http://127.0.0.1:${flags.uiPort}/api/hooks/claude-code)`);
    return;
  }

  if (flags.command === 'import-sessions') {
    const store = new TraceStore(flags.dbPath);
    const scan = scanLocalCodingAgentSessions();
    let imported = 0;
    for (const span of scan.spans) {
      if (!store.getSpan(span.id)) {
        store.addSpan(span);
        imported++;
      }
    }
    console.log(
      `Scanned ${scan.scannedFiles} local session file(s). Imported ${imported} new span(s) into ${flags.dbPath}.`,
    );
    store.close();
    return;
  }

  if (flags.command === 'serve-mcp') {
    const store = new TraceStore(flags.dbPath);
    const mcpServer = new TraceFlightMcpServer(store);
    await mcpServer.start();
    store.close();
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
    const report = await runEvalSuite(suite, { apiKey });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `\nTraceFlight Eval Gate: ${report.suiteName} — ${report.passed ? 'PASS' : 'FAIL'} (${report.passedCases}/${report.totalCases})\n`,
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
    const store = new TraceStore(flags.dbPath);
    const interceptor = new McpStdioInterceptor(store, {
      command: targetCmd,
      args: cmdTokens.slice(1),
      traceId: flags.traceId,
    });
    const exitCode = await interceptor.run();
    store.close();
    process.exit(exitCode);
  }

  if (flags.command === 'stats') {
    const store = new TraceStore(flags.dbPath);
    const analytics = store.getAnalytics();
    if (flags.json) {
      console.log(JSON.stringify(analytics, null, 2));
    } else {
      console.log(`TraceFlight SQLite Analytics (${flags.dbPath})`);
      console.log(
        `  Traces: ${analytics.totalTraces} | Spans: ${analytics.totalSpans} | Total Cost: $${analytics.totalCostUsd.toFixed(5)} | Tokens: ${analytics.totalTokens.toLocaleString()} (Cached: ${analytics.totalCachedTokens.toLocaleString()})`,
      );
      console.log(
        `  Avg TTFT: ${analytics.avgTtftMs ?? 'N/A'}ms | Avg Latency: ${analytics.avgLatencyMs}ms | Errors: ${analytics.errorCount} | Blocked: ${analytics.blockedCount} | Aborted: ${analytics.abortedCount}`,
      );
      if (analytics.byModel.length > 0) {
        console.log('\n  By Model:');
        for (const m of analytics.byModel) {
          console.log(
            `    - ${m.model.padEnd(26)} ${String(m.requests).padStart(4)} req | $${m.totalCostUsd.toFixed(5)} | avg ${m.avgLatencyMs}ms`,
          );
        }
      }
    }
    store.close();
    return;
  }

  if (flags.command === 'export') {
    const traceId = flags.args[0];
    if (!traceId) {
      console.error('Error: traceId is required. Usage: traceflight export <traceId>');
      process.exit(1);
    }
    const store = new TraceStore(flags.dbPath);
    const trace = store.getTrace(traceId);
    if (!trace) {
      console.error(`Error: trace "${traceId}" not found in ${flags.dbPath}`);
      store.close();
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
    store.close();
    return;
  }

  console.error(`Unknown command: ${flags.command}`);
  printHelp();
  process.exit(1);
}

void main();
