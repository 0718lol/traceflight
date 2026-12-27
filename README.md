# TraceFlight

[![CI](https://github.com/0718lol/traceflight/actions/workflows/ci.yml/badge.svg)](https://github.com/0718lol/traceflight/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/traceflight)](https://www.npmjs.com/package/traceflight)
[![Release](https://img.shields.io/github/v/release/0718lol/traceflight)](https://github.com/0718lol/traceflight/releases)
[![Runtime Deps](https://img.shields.io/badge/runtime_deps-0-15803d)](package.json)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-3b82f6)](package.json)

**Local-first AI Agent & MCP Flight Recorder, Outbound DLP Secret Firewall, Active Circuit Breaker, Bidirectional OpenTelemetry & SQLite FTS5 Studio.**

No Docker. No ClickHouse. No cloud lock-in. Zero runtime npm dependencies. Zero fake simulators.

![TraceFlight SQLite Telemetry Overview](docs/assets/dashboard.png)

![TraceFlight Trace Explorer, Context X-Ray & Active Circuit Breaker](docs/assets/traces.png)

---

## Why TraceFlight?

Wrap **Claude Code, Codex, Aider, MCP servers, or any Python/TypeScript Agent** in one command. Inspect every streaming token, reasoning block, and tool call in a React 19 + Tailwind CSS v4 Studio backed by native **SQLite (WAL + FTS5)**, and **stop leaked secrets, runaway tool loops, or budget drains with HTTP 429 before a single byte bills upstream**.

### Quickstart (30 Seconds)

```bash
npm install -g traceflight
# or from source:
git clone https://github.com/0718lol/traceflight.git && cd traceflight && npm install && npm run build
```

```bash
# 1. Wrap Claude Code / Codex / any Agent with $0.50 cap, 3x loop killer & DLP secret firewall
traceflight run --max-cost 0.50 --max-loops 3 -- claude

# 2. Or start persistent proxy (:4318) + React Studio UI (:4319)
traceflight start --max-cost 1.00 --max-loops 3

# 3. Using Claude Pro/Max OAuth? Install native Claude Code Hooks in 1 command:
traceflight hooks install

# 4. Already have local Claude Code or Codex history? Import into SQLite read-only:
traceflight import-sessions

# 5. Live terminal ticker of cost, TTFT & circuit-breaker kills:
traceflight watch
```

---

## Complete Feature Matrix (v2.1)

| Capability | Implementation |
| :--- | :--- |
| **Zero-Buffering Streaming Proxy** | SSE tee forwarding (`node:http`/`node:https`), RFC 9112 hop-by-hop hygiene, `StringDecoder('utf8')`, explicit `res.write` → `pause/drain` backpressure, and `res.on('close')` immediate upstream socket abort (**`+0.96 ms` p50 TTFT overhead**, 519 req/s / 9,347 chunks/s) |
| **Outbound DLP Secret Firewall** | Blocks outbound prompts containing Private Keys, AWS `AKIA` keys, `sk-ant-*`, `sk-proj-*`, `ghp_*`, Stripe live keys, or DB passwords with HTTP `429` **before leaving localhost** |
| **Active Runaway Circuit Breaker** | Short-circuits over-budget traces (`--max-cost`) and JSON-key-normalized identical tool-call loops (`--max-loops`) with HTTP `429` before billing upstream |
| **Security & Integrity Audits** | Auto-detects **Indirect Prompt Injection** inside tool outputs and **Silent Model Substitution** on untrusted third-party relays (without false-positiving on dated snapshots) |
| **SQLite WAL + FTS5 + Dev Cache** | Built-in `node:sqlite` (zero C++ `node-gyp` errors), ACID cross-process WAL concurrency, `bm25()` + `snippet()` FTS5 full-text search, SQL `GROUP BY` analytics, and optional `--cache` deterministic `$0` dev cache |
| **MCP Full-Duplex + Claude Hooks** | Intercepts Streamable HTTP (`/mcp`), wraps stdio MCP servers (`traceflight mcp -- <cmd>`), exposes a **Self-Debugging MCP Server** (`traceflight serve-mcp`), and ingests native **Claude Code Hooks** (`POST /api/hooks/claude-code`) |
| **Bidirectional OpenTelemetry** | Receives standard OTLP/JSON (`POST /v1/traces` via `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`) AND exports OTel GenAI (`gen_ai.*`) OTLP JSON |
| **Real Time-Travel Replay & A/B Arena** | Replays captured steps against real upstream APIs over live SSE (preserving `tools` schemas & `requestedModel`), computes line diffs & telemetry deltas, and compares candidate models in parallel |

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

## Self-Debugging MCP Server (`traceflight serve-mcp`)

TraceFlight includes a zero-dependency stdio JSON-RPC 2.0 MCP Server (`src/mcp-server/traceflight-mcp.ts`) exposing 5 tools so Claude Code, Cursor, or Windsurf can autonomously inspect captured traces and debug Agents:

| Tool | Purpose |
| :--- | :--- |
| `list_traces` | List recent Agent & MCP traces with anomaly counts, token totals, and USD cost |
| `get_anomalies` | Fetch detected `tool_loop`, `context_bloat`, `prompt_injection`, `model_substitution`, `latency_spike`, and `error_cascade` alerts |
| `inspect_trace` | Retrieve redacted step-by-step timeline, tool calls, reasoning traces, and metrics |
| `analyze_context_bloat` | Run Context X-Ray on any span to pinpoint the #1 prompt token offender & pruning advice |
| `replay_step` | Execute live Time-Travel Replay with prompt overrides or mocked tool outputs and return output diff + cost delta |

Add to `.claude/settings.json` or Cursor MCP settings (see [`examples/claude-code-mcp.json`](examples/claude-code-mcp.json)):

```json
{
  "mcpServers": {
    "traceflight": {
      "command": "node",
      "args": ["./dist/src/bin.js", "serve-mcp"]
    }
  }
}
```

---

## CLI Reference

```bash
traceflight start [--proxy-port 4318] [--ui-port 4319] [--max-cost 0.50] [--max-loops 3] [--cache]
traceflight run   [--max-cost 0.50] [--max-loops 3] [--cache] -- <command> [args...]
traceflight hooks install [--ui-port 4319] [--print]
traceflight watch [--db ~/.traceflight/traceflight.db]
traceflight import-sessions [--db ~/.traceflight/traceflight.db]
traceflight serve-mcp [--db ~/.traceflight/traceflight.db]
traceflight mcp   [--trace-id <id>] -- <mcp-server-cmd> [args...]
traceflight eval  <suite.json> [--json]
traceflight stats [--json]
traceflight export <traceId> --format markdown|otlp|eval|test
```

## Development & Verification

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

Architecture & engineering trade-offs: [docs/RFC-001-architecture.md](docs/RFC-001-architecture.md).

## License

MIT
