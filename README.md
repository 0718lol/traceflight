# TraceFlight

[![CI](https://github.com/0718lol/traceflight/actions/workflows/ci.yml/badge.svg)](https://github.com/0718lol/traceflight/actions/workflows/ci.yml)
[![Live Playground](https://img.shields.io/badge/Live_Playground-Try_in_Browser-2563eb?style=flat)](https://0718lol.github.io/traceflight/)
[![Release](https://img.shields.io/github/v/release/0718lol/traceflight)](https://github.com/0718lol/traceflight/releases)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime_deps-0-15803d)](package.json)

**Local-first AI Agent & MCP Flight Recorder, Zero-Buffering Streaming Proxy, and Time-Travel Debugger.**

> **[Try the Live Interactive Playground in your browser (no install / no API key) →](https://0718lol.github.io/traceflight/)**

![TraceFlight Studio Preview](docs/assets/preview.svg)

> Stop burning tokens re-running 12-step AI Agents from scratch just to debug step 7.  
> Intercept **OpenAI, Anthropic, Gemini, and MCP (HTTP & stdio)** calls locally with **zero runtime dependencies** and **< 1 ms p50 TTFT overhead**, auto-detect infinite tool loops & context bloat, replay any step with edited prompts or mocked tool outputs, and export redacted regression tests.

---

## Why TraceFlight?

| Pain Point in AI Agent Development | How TraceFlight v1.0 Solves It |
| :--- | :--- |
| Cloud observability platforms require Docker/ClickHouse or send private prompts off-machine | **100% local-first** (`127.0.0.1`), zero runtime deps, cross-process WAL tailing + atomic compaction |
| Proxy middleware buffers streams and ruins TTFT | **Zero-buffering SSE tee proxy** (`+0.96 ms` p50 TTFT overhead) with explicit backpressure & client-abort upstream cancellation |
| Agent gets stuck in an infinite tool loop or explodes context tokens | **Anomaly Engine + Context X-Ray** pinpoints repeated JSON-normalized tool loops and the exact Top Offender eating your prompt budget |
| Fixing step 7 forces re-running steps 1–6 and mutating external APIs | **Time-Travel Replay + Parallel 4-Model A/B Arena** lets you edit prompts, swap models, or mock tool outputs right at step $N$ with live diffs |
| Coding Agents (Claude Code / Cursor) can't inspect why your Agent just failed | **Self-Debugging MCP Server (`traceflight serve-mcp`)** exposes `get_anomalies`, `analyze_context_bloat`, and `replay_step` directly to your Coding Agent |
| Debugging never turns into CI protection or enterprise OTel traces | **Executable CI Eval Gate (`traceflight eval`)** + **OpenTelemetry GenAI (`gen_ai.*`) OTLP JSON export** |

---

## Architecture

```mermaid
flowchart LR
  Agent["Your AI Agent / SDK\n(OpenAI · Anthropic · Gemini)"] --> Proxy["TraceFlight Proxy (:4318)\nZero-Buffering SSE Tee"]
  Proxy -->|Live Pass-Through| Upstream["Upstream LLM APIs"]
  Proxy -->|Incremental UTF-8 + SSE Parser| IR["Canonical Span IR\n+ Pricing + Redactor"]
  IR --> Store["JSONL WAL + Indexed Store\n+ Anomaly Detector"]
  Store -->|Live SSE Push| Studio["TraceFlight Studio UI (:4319)\nTimeline · Time-Travel Replay · Diff · Export"]
  Studio -->|Live or Offline Mock Replay| Replay["Time-Travel Replay Engine"]
  Replay --> Store
```

Read the full engineering design and trade-offs in [docs/RFC-001-architecture.md](docs/RFC-001-architecture.md).

---

## 5-Second Quickstart (No API Key Needed)

Experience the full Studio UI, Anomaly Detection, Time-Travel Replay, and Diff engine with pre-seeded real-world Agent failure traces:

```bash
npm install
npm run demo
```

Open **`http://127.0.0.1:4319`**:
1. Click the **`trace_refund_loop_01`** trace — notice the critical **`tool_loop`** (4x repeated `search_orders`), **`context_bloat`** (11.4x prompt growth), and **`latency_spike`** alerts.
2. Jump to **Step 4** and open the **Time-Travel Replay** tab.
3. Click **Insert Loop-Guard Fix**, switch model to `gpt-4.1-mini`, and hit **Replay Step & Compute Diff** to watch the loop break and cost drop immediately.
4. Open **Export & Test** to copy a redacted Markdown Postmortem or runnable `node:test` regression test.

---

## Intercept Your Real AI Agent

Start TraceFlight in live recording mode:

```bash
npm start
```

Point your existing SDKs at the local proxy (zero code changes required):

```bash
# OpenAI / OpenAI-compatible SDKs
export OPENAI_BASE_URL="http://127.0.0.1:4318/v1"

# DeepSeek API (supports deepseek-chat, deepseek-reasoner reasoning_content & prompt_cache_hit_tokens)
export OPENAI_BASE_URL="http://127.0.0.1:4318/deepseek/v1"

# Anthropic SDK (supports Extended Thinking thinking_delta)
export ANTHROPIC_BASE_URL="http://127.0.0.1:4318/anthropic"

# Gemini REST / SDK
export GEMINI_BASE_URL="http://127.0.0.1:4318/gemini"

# MCP Streamable HTTP Server (set MCP_UPSTREAM_URL to your upstream MCP server)
export MCP_UPSTREAM_URL="http://127.0.0.1:3000"
# Point MCP HTTP client at http://127.0.0.1:4318/mcp

# Wrap ANY local stdio MCP server transparently (Claude Desktop / Cursor / Windsurf)
traceflight mcp --trace-id my-agent-run -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"
```

*(Optional)* Pass `x-traceflight-trace-id: my-run-123` to explicitly group custom runs; otherwise TraceFlight automatically clusters multi-turn calls by system+user conversation prefix hash (and groups MCP HTTP calls by `mcp-session-id`).

---

## Streaming Proxy Benchmark

Reproducible local benchmark (`npm run bench` on Node v24.9.0, 150 concurrent SSE streams, `concurrency=25`, 18 SSE frames/stream):

| Metric | Direct Upstream | TraceFlight Proxy | Overhead |
| :--- | ---: | ---: | ---: |
| **TTFT p50** | 1.00 ms | 1.96 ms | **+0.96 ms** |
| **TTFT p95** | 3.98 ms | 5.99 ms | **+2.01 ms** |
| **End-to-End p50** | 41.38 ms | 47.45 ms | +6.07 ms |
| **Throughput** | 599.6 req/s | **519.3 req/s (9,347 chunks/s)** | — |
| **Span Capture** | — | **150 / 150 (100%)** | **Heap Δ 2.45 MB** |

---

## Self-Debugging MCP Server (Claude Code / Cursor / Windsurf)

Let your Coding Agent inspect TraceFlight anomalies, run Context X-Ray, and verify fixes with Time-Travel Replay autonomously. Add [`examples/claude-code-mcp.json`](examples/claude-code-mcp.json) to your MCP config:

```json
{
  "mcpServers": {
    "traceflight": {
      "command": "node",
      "args": ["./dist/src/cli.js", "serve-mcp", "--data", "./.traceflight/traces.jsonl"]
    }
  }
}
```

Then ask your Coding Agent: *"Check TraceFlight for recent anomalies, run Context X-Ray on the bloated step, and verify a loop-guard prompt fix with replay_step."*

---

## Executable CI Eval Gate & OTel (`gen_ai.*`) Export

Export any captured bug trace as a runnable Eval Suite or OpenTelemetry OTLP JSON:

```bash
# Run the built-in CI Eval Gate (exits 0 on pass, 1 on regression)
npm run eval:sample

# Export any captured trace to CI Eval Suite or OpenTelemetry OTLP/JSON
node dist/src/cli.js export <traceId> --format eval > eval-suite.json
node dist/src/cli.js export <traceId> --format otlp > otlp-trace.json
```

Drop-in framework examples live in [`examples/`](examples/) (`openai-agent.mjs`, `langgraph-python.py`, `claude-code-mcp.json`, `sample-eval-suite.json`).

---

## CLI Commands

```bash
traceflight start [--proxy-port 4318] [--ui-port 4319] [--data ./.traceflight/traces.jsonl]
traceflight demo  [--proxy-port 4318] [--ui-port 4319]
traceflight serve-mcp [--demo] [--data ./.traceflight/traces.jsonl]
traceflight mcp   [--trace-id <id>] [--data <path>] -- <mcp-server-cmd> [args...]
traceflight eval  <suite.json> [--mode mock|live] [--json]
traceflight stats [--data ./.traceflight/traces.jsonl]
traceflight export <traceId> [--format markdown|test|eval|otlp]
```

---

## Engineering Highlights

- **Zero Runtime Dependencies**: Built entirely on Node.js standard modules (`node:http`, `node:https`, `node:crypto`, `node:string_decoder`, `node:test`) with strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`).
- **Systems & Multi-Model Eval Engine (v0.4)**:
  - **Cross-Process Byte-Offset WAL Tailing**: `traceflight start` watches `.traceflight/traces.jsonl` incrementally (`fs.watch` + byte-offset `readSync`), so external `traceflight mcp -- <cmd>` stdio wrappers running in separate terminals stream live into the Studio UI with zero IPC sockets or brokers.
  - **Crash-Safe Atomic WAL Compaction & Pagination**: Compacts WAL files via write-to-temp + POSIX `renameSync` (`POST /api/traces/compact`) and serves paginated queries (`GET /api/traces?limit=50&offset=0`).
  - **Streaming SSE Replay & Parallel A/B Model Arena**: Replays steps over live SSE (`POST /api/replay/stream`) with real reasoning/text deltas & TTFT measurement, and runs up to 5 candidate models concurrently (`POST /api/replay/compare`, `Promise.allSettled`) ranked by **Fastest** and **Cheapest**.
- **Production Stream Hardening (v0.3)**:
  - **Client-Abort Upstream Cancellation**: Detects premature client disconnects (`res.on('close')` before `writableEnded`), immediately destroys the upstream socket to prevent runaway LLM billing & socket leaks, and records partial `aborted` (HTTP `499`) spans.
  - **Explicit Node.js Backpressure**: Pauses `upstreamRes` when `res.write(chunk)` returns `false` and resumes on `drain`, preventing OOM under slow downstream consumers.
  - **RFC 9112 Hop-by-Hop Header Hygiene**: Strips `Transfer-Encoding` and hop-by-hop headers before attaching `Content-Length` to prevent strict HTTP parser rejections.
  - **Reasoning & Responses API Support**: Captures DeepSeek `reasoning_content` + `prompt_cache_hit_tokens`, Anthropic `thinking_delta`, OpenAI Responses API deltas, and tracks `requestedModel` separately from provider response aliases (`deepseek-chat` vs `deepseek-flash`) so Live Time-Travel Replay never fails on aliased snapshots.
  - **Multimodal Base64 Storage Guard**: Forwards raw image/audio bytes untouched upstream while persisting deterministic SHA-256 truncation markers (`[TRUNCATED_BINARY ...]`) to the local JSONL WAL.
- **Hardened Local Studio Security**: Per-request cryptographic CSP nonces, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, Fetch Metadata CSRF checks on `POST` routes, and zero `innerHTML` DOM sinks.

---

## Run Tests

```bash
npm run typecheck
npm test
```

Includes unit tests for SSE stream reassembly, JSON-normalized tool-loop detection, secret/PII redaction, Time-Travel Replay diffing, and a full **E2E live streaming proxy + Studio server** test.

---

## License

MIT
