# TraceFlight 开源冷启动与流量引爆手册（Launch Kit）

这份手册按**真实开发者社区的传播规律**设计，核心原则：**不发广告味软文，用“痛点 + 可点击 1 秒体验的在线 Playground + 真实硬核压测数据（+0.96ms p50 TTFT）”自然换取高转化 Star。**

- **GitHub 仓库**：`https://github.com/0718lol/traceflight`
- **1 秒免安装在线体验（GitHub Pages）**：`https://0718lol.github.io/traceflight/`

---

## 1. Show HN 英文首发帖（高含金量海外流量主阵地）

**最佳发布时间**：北京时间周二/周三/周四 **21:30–23:00**（美国东部上午 8:30–10:00）。

**Title（严格控制 80 字符内，零营销词）**：
> Show HN: TraceFlight – Local-first LLM/MCP flight recorder and time-travel debugger

**URL**：`https://github.com/0718lol/traceflight`

**First Comment（发布后立刻自己发第一条评论，HN 极其看重作者亲述工程细节）**：
> Hi HN! I built TraceFlight because debugging multi-step AI agents kept costing me both money and sanity: when step 7 of an agent gets stuck in a tool-call loop, re-running steps 1–6 from scratch burns tokens and triggers side effects, and existing cloud observability tools require sending private prompts off-machine.
>
> TraceFlight is a zero-runtime-dependency Node.js/TypeScript reverse proxy + local Studio UI:
>
> - **Zero-buffering SSE tee proxy**: Forwards every upstream TCP chunk downstream immediately while reconstructing fragmented `tool_calls` deltas, UTF-8 text (via stateful `StringDecoder`), cached token costs, and exact TTFT. On local benchmarks (150 SSE streams, concurrency=25), p50 TTFT overhead is **+0.96 ms** at ~519 req/s (9,347 SSE chunks/s).
> - **MCP HTTP + stdio interception**: Intercepts `/mcp` JSON-RPC 2.0 calls and includes `traceflight mcp -- <cmd>` to wrap any local stdio MCP server transparently.
> - **Time-Travel Replay**: Pause at step N, edit the system prompt, switch models, or mock a tool return value, and view a side-by-side line diff + cost/latency delta without re-running steps 1..(N-1).
> - **Instant browser playground** (no install / no API key): https://0718lol.github.io/traceflight/
>
> Happy to discuss any of the trade-offs (e.g. JSONL WAL vs SQLite, auto-clustering traces via conversation prefix hashes, or local security hardening with CSP nonces & Fetch Metadata). Feedback and brutal critiques welcome!

---

## 2. Reddit 精准垂直板块（`r/LocalLLaMA` / `r/ClaudeAI` / `r/MCP` / `r/node`）

**Title（以 r/MCP & r/LocalLLaMA 为例）**：
> I built a zero-dependency local "black box" proxy for AI Agents & MCP servers — +0.96ms TTFT overhead, detects tool loops, and lets you time-travel replay any step

**Body**：
> Every time my agent got stuck repeating the same broken tool call 5 times in a row, I either had to dig through messy console logs or send private prompts to a hosted observability SaaS.
>
> So I built **TraceFlight** — 100% local (`127.0.0.1`), zero runtime npm dependencies, drop-in via `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GEMINI_BASE_URL`, `/mcp`, or `traceflight mcp -- <stdio-server-cmd>`.
>
> What it does:
> 1. **Zero-buffering SSE proxy** (`+0.96ms` p50 TTFT overhead in local benchmarks)
> 2. **Automatic anomaly detection** (JSON-key-normalized tool loops, context bloat, latency/cost spikes)
> 3. **Time-Travel Replay**: Edit a prompt or mock a tool result right at step 4 and inspect the exact output/token/cost diff
> 4. **Secret-redacted export**: One-click Markdown incident report or runnable `node:test` regression test
>
> You can try the interactive playground directly in your browser (no install / no API key):
> https://0718lol.github.io/traceflight/
>
> Repo (MIT): https://github.com/0718lol/traceflight

---

## 3. 中文开发者社区（掘金 / V2EX 分享创造 / 知乎）

**黄金原则**：不要写“我做了一个工具求 Star”，要写**硬核工程实战复盘**，把项目作为开源产物自然附在文末和首屏 Demo 链接里。

**标题（二选一）**：
- V2EX / 分享创造：`写了个零依赖的 AI Agent & MCP 本地黑匣子：+0.96ms 转发开销，支持第 N 步时间旅行回放 + 在线 Demo`
- 掘金 / 知乎：`写 AI Agent 总被工具死循环烧光 Token？我用零依赖 Node.js 撸了个 <1ms 开销的流式代理与时间旅行调试器`

**正文骨架（可直接发）**：
1. **痛点切入**：做多步 Tool Calling / MCP Agent 时，第 7 步一旦进入工具死循环或上下文膨胀，从第 1 步重跑既慢又烧钱，上云端 SaaS 监控公司代码/Prompt 又不合规。
2. **最核心的 3 个工程坑（干货拉满，吸引收藏和转发）**：
   - **坑 1：普通代理会毁掉 TTFT** —— 用 `upstreamRes.on('data')` 旁路 Tee 分流 + `StringDecoder('utf8')` 防止中文多字节 UTF-8 跨 TCP 分包乱码，实测 25 并发下 p50 TTFT 仅多 **+0.96 ms**（吞吐 519 req/s，9,347 chunks/s）。
   - **坑 2：LLM 重试时 JSON 字段顺序会变** —— 检测工具死循环不能直接比对原始字符串，对 `arguments` JSON Key 排序归一化才能抓出隐蔽死循环。
   - **坑 3：不改业务 SDK 代码怎么把多步聚合成一条 Trace** —— 用首条 `system + user` 前缀 SHA-256 自动聚类，MCP HTTP 按 `mcp-session-id` 聚合，还做了 `traceflight mcp -- <cmd>` 透明包裹任意本地 Stdio MCP Server。
3. **1 秒在线交互体验（转化 Star 的核心钩子）**：
   - 不用 clone、不用 API Key，点开直接体验时间旅行修复死循环：https://0718lol.github.io/traceflight/
   - GitHub（MIT 开源，含架构 RFC 和 16 项 E2E 测试）：https://github.com/0718lol/traceflight

---

## 4. YouTube / B站 / X 60 秒高转化演示视频分镜（用你的 Google 账号发 YouTube 并嵌进 README）

- **0:00–0:08（视觉冲击）**：直接录屏打开 `https://0718lol.github.io/traceflight/`，画面高亮红色 `[CRITICAL] Repeated tool call loop: search_orders (4x)` 和 `Context bloat 11.4x`。字幕：*“Agent 在第 4 步死循环烧钱，别再从头重跑了。”*
- **0:08–0:22（核心痛点展示）**：点击瀑布流 Step 1 → Step 4，展示 TTFT 黄色条暴涨到 3.78s，Prompt 从 1,180 飙到 13,480 Token。
- **0:22–0:42（杀手级高潮：Time-Travel Replay）**：切到 **Time-Travel Replay** 标签页 → 点 **Insert Loop-Guard Fix** → 模型改成 `gpt-4.1-mini` → 点 **Replay Step & Compute Diff** → 画面弹出红绿行级 Diff、`Cost: -$0.0342`、`Latency: -12.5s`。
- **0:42–0:53（MCP + 脱敏导出）**：切到 `MCP Postgres Tools` 展示 HTTP/Stdio MCP 拦截，再点 **Export & Test** 生成脱敏后的 `node:test` 回归测试代码。
- **0:53–1:00（结尾号召）**：终端跑一行 `npm run bench` 闪过 `+0.96ms p50 TTFT`，打出仓库地址 `github.com/0718lol/traceflight`。

---

## 5. 48 小时发布节奏表（把一波流量叠加进 GitHub Trending）

1. **T+0h（晚上 21:00）**：先确认 GitHub Pages 在线 Playground 绿灯可访问，录一段 45 秒无声高清录屏（或按上面分镜配字幕发 YouTube + X）。
2. **T+1h（晚上 22:00）**：同步发 **Show HN** + **X Thread**（带 45 秒录屏）。
3. **T+12h（次日上午 10:00）**：发 **V2EX 分享创造** + **掘金深度技术复盘**（中文上班黄金时间）。
4. **T+24h（次日晚上 22:00）**：发 **Reddit (`r/MCP`, `r/LocalLLaMA`)**，把前一天收到的真实社区反馈/小 PR 顺手合并进去，保持仓库活跃度。
