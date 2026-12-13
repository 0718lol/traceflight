# TraceFlight

[![CI](https://github.com/0718lol/traceflight/actions/workflows/ci.yml/badge.svg)](https://github.com/0718lol/traceflight/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/0718lol/traceflight)](https://github.com/0718lol/traceflight/releases)
[![Runtime Deps](https://img.shields.io/badge/runtime_deps-0-15803d)](package.json)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-3b82f6)](package.json)

**Local-first AI Agent & MCP Flight Recorder, Active Runaway Circuit Breaker, SQLite FTS5 Analytics & Real Time-Travel Debugger.**

No Docker. No ClickHouse. No cloud lock-in. Zero runtime npm dependencies. Zero fake simulators.

Wrap **Claude Code, Codex, Aider, MCP servers, or any Python/TypeScript Agent** in one command, inspect every streaming token and tool call in a React + Tailwind Studio backed by native **SQLite (WAL + FTS5)**, and **kill runaway loops or budget drains with HTTP 429 before they bill upstream**.

---

## Quickstart (30 Seconds)

```bash
npm install -g traceflight
# or from source:
git clone https://github.com/0718lol/traceflight.git && cd traceflight && npm install && npm run build
```

### 1. Wrap any Coding Agent or script in one command (zero code changes)

```bash
# Wrap Claude Code with a $0.50 per-trace cap and 3x identical tool-loop kill switch
traceflight run --max-cost 0.50 --max-loops 3 -- claude

# Wrap OpenAI Codex or any Python/Node Agent
traceflight run -- python my_agent.py
```

`traceflight run` boots an ephemeral local streaming proxy, injects `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GEMINI_BASE_URL`, and `DEEPSEEK_BASE_URL` automatically into your child process, streams full interactive TTY (`stdio: 'inherit'`), and persists every span into `~/.traceflight/traceflight.db`.

### 2. Open the React + Tailwind Studio UI or Live Terminal Ticker

```bash
# Start persistent proxy (:4318) + React Studio UI (:4319)
traceflight start

# Or watch live spend, TTFT & circuit-breaker kills in your terminal
traceflight watch

# Already have local Claude Code history? Import ~/.claude/projects/**/*.jsonl read-only:
traceflight import-sessions
```

---

## Core Architecture (v2.0)

| Layer | Implementation | Why It Matters |
| :--- | :--- | :--- |
| **Streaming Proxy** | Zero-buffering SSE tee (`node:http`/`node:https`), RFC 9112 hop-by-hop hygiene, `StringDecoder('utf8')`, explicit `res.write` → `pause/drain` backpressure, `res.on('close')` upstream abort | **`+0.96 ms` p50 TTFT overhead**, 519 req/s (9,347 SSE chunks/s), prevents slow-client OOM and cancelled-request billing leaks |
| **Active Circuit Breaker** | Pre-upstream budget cap (`maxTraceCostUsd`) + JSON-key-normalized identical tool-loop kill switch (`maxIdenticalToolLoops`) | Short-circuits runaway loops with HTTP `429` **before** requests hit OpenAI/Anthropic/DeepSeek |
| **Storage & Search** | Built-in **SQLite (`node:sqlite`, WAL mode)** + **FTS5 full-text search** (`bm25` + `snippet()`) + SQL `GROUP BY` analytics | ACID cross-process concurrency between `run`, `mcp`, `serve-mcp`, `watch`, and `start`; sub-ms full-text search; zero `node-gyp` C++ failures |
| **MCP Full-Duplex** | Streamable HTTP (`/mcp`), Stdio wrapper (`traceflight mcp -- <cmd>`), and Self-Debugging MCP Server (`traceflight serve-mcp`) | Capture MCP tool calls alongside LLM turns, or let Claude Code / Cursor query TraceFlight autonomously |
| **Studio UI** | **React 19 + TypeScript + Tailwind CSS v4 + Lucide**, pre-bundled via Vite into `dist/web/` | Commercial-grade dark DevTools workspace with Overview Analytics, FTS5 Trace Explorer, Context X-Ray token bar, Live Streaming SSE Replay, and Live Guardrail controls |
| **Observability & Evals** | **OpenTelemetry GenAI (`gen_ai.*`) OTLP/JSON export** + executable **`traceflight eval`** CI gate | Drop traces straight into Jaeger/Grafana/Langfuse or lock bug fixes into CI |

---

## Streaming Proxy Benchmark

Reproducible benchmark (`npm run bench`, Node v24.9.0, 150 concurrent SSE streams, `concurrency=25`, 18 SSE frames/stream):

| Metric | Direct Upstream | TraceFlight Proxy | Overhead |
| :--- | ---: | ---: | ---: |
| **TTFT p50** | 1.00 ms | 1.96 ms | **+0.96 ms** |
| **TTFT p95** | 3.98 ms | 5.99 ms | **+2.01 ms** |
| **Throughput** | 599.6 req/s | **519.3 req/s (9,347 chunks/s)** | — |
| **Span Capture** | — | **150 / 150 (100%)** | **Heap Δ 2.45 MB** |

---

## Self-Debugging MCP Server (Claude Code / Cursor)

Add [`examples/claude-code-mcp.json`](examples/claude-code-mcp.json) to your MCP config so your Coding Agent can inspect its own failures, run Context X-Ray, and replay steps:

```json
{
  "mcpServers": {
    "traceflight": {
      "command": "traceflight",
      "args": ["serve-mcp"]
    }
  }
}
```

---

## CLI Reference

```bash
traceflight start [--proxy-port 4318] [--ui-port 4319] [--max-cost 0.50] [--max-loops 3]
traceflight run   [--max-cost 0.50] [--max-loops 3] -- <command> [args...]
traceflight watch [--db ~/.traceflight/traceflight.db]
traceflight import-sessions [--db ~/.traceflight/traceflight.db]
traceflight serve-mcp [--db ~/.traceflight/traceflight.db]
traceflight mcp   [--trace-id <id>] -- <mcp-server-cmd> [args...]
traceflight eval  <suite.json> [--json]
traceflight stats [--json]
traceflight export <traceId> --format markdown|otlp|eval|test
```

---

## Development & Verification

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

Read the architecture trade-offs in [docs/RFC-001-architecture.md](docs/RFC-001-architecture.md).

## License

MIT
