# RFC-001: TraceFlight Architecture & Engineering Trade-Offs

- **Status**: Implemented (v0.1.0)
- **Author**: TraceFlight Engineering
- **Scope**: Streaming LLM Proxy, Canonical Trace IR, Anomaly Detection, Time-Travel Replay, Local Storage & Security Model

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

## 4. Storage Engine Trade-Off: JSONL WAL vs. SQLite

| Criterion | Native SQLite (`better-sqlite3`) | Node `node:sqlite` | Append-Only JSONL WAL + In-Memory Index (Chosen) |
| :--- | :--- | :--- | :--- |
| Zero native C++ build failures | Fails on mismatched Node ABI / Xcode | Built-in, but Node 22.5+ & emits `ExperimentalWarning` | Works on all Node >= 20, zero warnings |
| Append write complexity | $O(\log N)$ B-tree | $O(\log N)$ B-tree | $O(1)$ sequential append |
| Crash resilience | WAL mode | WAL mode | Partial trailing line safely ignored on boot |
| Human debuggability & sharing | Binary file | Binary file | Plaintext `.jsonl` attachable to bug tickets |
| Memory ceiling | Disk-backed | Disk-backed | Bounded by RAM (ideal for local dev < 50k spans) |

**Migration path**: Because `TraceStore` exposes a minimal repository interface (`addSpan`, `getSpan`, `getTrace`, `listTraces`), swapping the backing engine to SQLite or ClickHouse/PostgreSQL for a team deployment requires zero changes to proxy, UI, or core engines.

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
