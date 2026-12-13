# RFC-001: TraceFlight Architecture & Engineering Trade-Offs

- **Status**: Implemented (v2.0.0)
- **Author**: TraceFlight Engineering
- **Scope**: Streaming LLM Proxy, Active Runaway Circuit Breaker, SQLite WAL + FTS5 Engine, MCP Full-Duplex Interception, Real Time-Travel Replay & React/Tailwind Studio

---

## 1. Problem Statement

Modern AI Agents execute multi-step trajectories across heterogeneous model providers (OpenAI, Anthropic, Gemini) using streaming Server-Sent Events (SSE) and iterative Tool Calling. When an Agent fails at step $N$:

1. **Visibility Gap**: Console logs miss exact HTTP wire payloads, TTFT (Time To First Token), cached-token ratios, and prompt growth across turns.
2. **Iteration Penalty**: Debugging step $N$ by re-running steps $1 \dots N-1$ wastes API spend, introduces non-determinism, and triggers side effects in external tools.
3. **Privacy Friction**: Sending proprietary codebases or customer support conversations to SaaS observability platforms blocks adoption in enterprise and local-first workflows.

### Goals
- Zero-code-change interception via standard `*_BASE_URL` environment variables.
- Zero measurable streaming latency penalty (no full-response buffering).
- Sub-second install and startup with **zero runtime third-party dependencies**.
- Deterministic, step-level Time-Travel Replay with side-by-side output, token, cost, and tool-call diffs.

### Non-Goals (v0.1)
- Multi-tenant distributed ingestion cluster (addressed in Section 7: Scaling Path).
- TLS MITM interception of arbitrary HTTPS domains without explicit base-URL redirection.

---

## 2. Zero-Buffering SSE Tee Proxy (`src/proxy/proxy-server.ts`)

A naive HTTP proxy reads the entire upstream response (`await upstream.text()`), parses JSON, stores telemetry, and forwards the body to the client. For LLM streaming endpoints, this **destroys TTFT** (turning a 300ms first-token UX into a 15s stall).

TraceFlight uses a **pass-through tee stream**:

1. Upstream headers are forwarded immediately (`res.writeHead(statusCode, headers)`) with `accept-encoding: identity` requested upstream so the proxy can inspect wire frames without zlib decompression latency or buffer bloat.
2. On every upstream `data` event:
   - The raw `Buffer` is written synchronously to the downstream client socket (`res.write(chunk)`).
   - A view of the chunk is decoded through a stateful `StringDecoder('utf8')` (preventing split multi-byte UTF-8 CJK/emoji corruption across TCP packet boundaries) and fed into `IncrementalSseParser`.
3. `StreamResponseAccumulator` tracks:
   - Exact `firstTokenAtMs` on the first non-empty text or tool-argument delta (`TTFT = firstTokenAtMs - startedAt`).
   - Incremental assembly of fragmented `tool_calls` (OpenAI `delta.tool_calls[index].function.arguments`, Anthropic `content_block_delta` `input_json_delta`, Gemini `functionCall`).
   - Final provider usage chunks (`usage`, `message_delta`, `usageMetadata`), falling back to a CJK-aware heuristic token estimator only if omitted.

---

## 3. Canonical Intermediate Representation & Auto-Clustering

To avoid coupling the Studio UI, Anomaly Detector, and Replay Engine to any single vendor schema, `src/core/adapters.ts` normalizes all provider formats into a single canonical `Span`:

- **Providers supported**: OpenAI Chat Completions / Responses, Anthropic Messages, Gemini `generateContent` / `streamGenerateContent`.
- **Automatic Trace Correlation**: Many developers want zero-instrumentation tracing without injecting custom headers. If `x-traceflight-trace-id` is absent, TraceFlight computes:
  ```text
  traceId = "trace_" + sha256(provider + "::" + firstSystemPrompt + "::" + firstUserMessage).slice(0, 12)
  ```
  Because multi-turn Agent loops preserve the initial system + user prefix across steps $1 \dots N$, all steps automatically cluster into a single trajectory timeline.

---

## 4. Storage & Analytics Engine: Built-in SQLite (`node:sqlite`) WAL + FTS5

| Criterion | Native Addon (`better-sqlite3`) | In-Memory JSONL | Built-in `node:sqlite` WAL + FTS5 (v2.0 Chosen) |
| :--- | :--- | :--- | :--- |
| Zero C++ / `node-gyp` build failures | Fails on mismatched Node ABI / missing Xcode | Zero native deps | **Zero native deps** (built into Node >= 22.5) |
| Cross-process concurrency (`run` + `mcp` + `start`) | WAL mode | Requires manual byte-offset tailing | **Native ACID SQLite WAL concurrent readers & writer** |
| Full-text search across 100k+ prompts/errors | FTS5 | $O(N)$ linear string scan | **Sub-ms FTS5 `bm25()` + highlighted `snippet()`** |
| Cost & TTFT analytics | SQL `GROUP BY` | Full JS array scan | **Native SQL `GROUP BY model, provider` aggregations** |

**Active Circuit Breaker (`src/core/circuit-breaker.ts`)**: Because trace spend (`SUM(cost_usd)`) and historical tool calls are indexed in SQLite, `TraceProxyServer` evaluates per-trace budget caps (`maxTraceCostUsd`) and JSON-key-normalized identical tool-loop limits (`maxIdenticalToolLoops`) **before** opening the upstream HTTP request, short-circuiting runaways with HTTP `429` and recording a `blocked` span.

---

## 5. Anomaly Detection Heuristics (`src/core/anomaly-detector.ts`)

1. **Tool-Call Loop (`tool_loop`)**: Canonicalizes JSON arguments by recursively sorting object keys before hashing `toolName:canonicalArgs`. Catches loops even when the LLM permutes JSON key order between retries (`{"a":1,"b":2}` vs `{"b":2,"a":1}`).
2. **Context Bloat (`context_bloat`)**: Flags trajectories where prompt tokens grow $\ge 2.5\times$ from step 1 and exceed 4,000 tokens.
3. **Cost & Latency Spikes (`high_cost`, `latency_spike`)**: Evaluates per-trace USD spend (accounting for cached input token discounts) and per-span TTFT / total latency outliers.
4. **Error Cascade (`error_cascade`)**: Surfaces HTTP 4xx/5xx and provider error payloads inline on the waterfall.

---

## 6. Security & Privacy Model

Local developer tools running on `localhost` are frequent targets for DNS rebinding, CSRF from malicious browser tabs, and accidental secret leakage in bug reports.

- **Bind to Loopback Only**: Defaults strictly to `127.0.0.1` (never `0.0.0.0` unless explicitly configured).
- **Fetch Metadata CSRF Protection**: Rejects `POST` requests carrying `Sec-Fetch-Site` outside `same-origin` / `none` with HTTP `403`.
- **XSS-Proof UI**: Strict per-request cryptographic CSP nonce (`script-src 'nonce-...' 'strict-dynamic'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and zero `innerHTML` usage across `ui/app.js`.
- **Defense-in-Depth Redaction**: Sensitive headers (`authorization`, `x-api-key`, `x-goog-api-key`, `cookie`) are scrubbed *before* persisting to disk; exported Markdown postmortems and regression test fixtures pass through regex + recursive object redaction (`sk-*`, `sk-ant-*`, `AIza*`, JWTs, emails).
- **Resource Exhaustion Guards**: 10 MiB proxy body cap, 2 MiB Studio API body cap, and 250k-cell DP matrix ceiling in the LCS diff engine.

---

## 7. Scaling to a Multi-Tenant Production Platform (Design Notes)

If evolving TraceFlight from a local CLI into an enterprise platform:
1. **Ingestion**: Replace direct disk WAL with an async batching collector writing to Kafka/Redpanda -> ClickHouse (hot traces/metrics) + S3/GCS Parquet (cold raw payloads).
2. **Privacy**: Run PII/secret redaction in a sidecar proxy at the VPC boundary before telemetry leaves the cluster.
3. **Evaluation Loop**: Turn exported regression tests into scheduled CI eval suites with semantic LLM-as-a-Judge assertions alongside deterministic tool-call assertions.
