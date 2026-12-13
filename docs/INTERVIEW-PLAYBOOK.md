# TraceFlight 求职面试 & 简历包装手册 (Interview Playbook)

这份文档专为**冲刺高薪 AI 应用 / AI Infra / 全栈开发 Offer** 准备，包含可直接写进简历的 STAR 项目经历、以及面试官大概率会深挖的 10 个硬核技术追问与参考答法。

---

## 一、简历写法（中文版 / English Version）

### 中文简历模板（可直接微调数据放入项目经历）

**TraceFlight — 本地优先的 AI Agent 流式代理与时间旅行调试器（开源项目）**  
`TypeScript` · `Node.js` · `HTTP/SSE Proxy` · `LLM Observability` · `Zero Dependencies`
- **背景与架构**：针对 AI Agent 开发中多步 Tool Calling 排障难、重跑成本高、SaaS 监控隐私泄露等痛点，独立设计并实现了零运行时依赖的本地 LLM 代理与 Studio 调试台，通过环境变量零侵入接入 OpenAI / Anthropic / Gemini。
- **零缓冲流式代理与 MCP 拦截（v0.2）**：设计流式旁路分流（Tee）转发架构，结合 `StringDecoder` 与增量 SSE 状态机精准还原跨包切片的文本、`tool_calls` 参数与 Token/费用统计；实测 25 并发 150 路 SSE 流下 **TTFT p50 仅增加 +0.96 ms**，吞吐达 **519 req/s（9,347 chunks/s）**、堆内存增量仅 2.45 MB、Span 捕获率 100%。同时支持 **MCP Streamable HTTP（`/mcp`）与 Stdio 透明包裹（`traceflight mcp -- <cmd>`）** 拦截 `tools/call` 与错误诊断。
- **异常检测与时间旅行回放**：实现基于 Canonical IR 的多厂商协议适配层与异常诊断引擎（JSON 键序归一化识别死循环工具调用、上下文膨胀检测、延迟/费用告警）；构建单步 **Time-Travel Replay** 引擎，支持在第 $N$ 步热改 Prompt、Mock 工具返回值与切换模型，并输出 LCS 行级 Diff 与 Token/费用变化对比。
- **工程化与安全加固**：实现追加式 JSONL WAL 崩溃安全存储、PII/API Key 自动脱敏导出（Markdown 复盘报告 + 可执行 `node:test` 回归测试）、Per-Request CSP Nonce 与 Fetch Metadata 防跨站攻击，覆盖 16 项单元与全链路 E2E 流式/MCP 集成测试。

### English Resume Bullets (For Global / Top AI Startups)

**TraceFlight — Local-First AI Agent Flight Recorder & Time-Travel Debugger**  
*TypeScript, Node.js, HTTP/SSE Streaming Proxy, Observability*
- Architected a zero-dependency local LLM reverse proxy and DevTools Studio supporting OpenAI, Anthropic, and Gemini SDKs via drop-in `BASE_URL` routing with automatic multi-turn trace clustering.
- Engineered a zero-buffering SSE tee proxy using stateful UTF-8 decoding and an incremental SSE parser to capture exact TTFT, streaming `tool_calls` deltas, and cached-token cost telemetry with zero added client streaming latency.
- Built an Agent anomaly detector (canonicalized JSON tool-loop detection, context-bloat & latency-spike alerts) and a step-level Time-Travel Replay engine with tool-output mocking, bounded LCS line diffing, and secret-redacted regression test export.
- Hardened local Studio security with per-request CSP nonces, Fetch Metadata CSRF enforcement, zero `innerHTML` DOM sinks, and end-to-end streaming proxy integration tests.

---

## 二、面试官必问的 10 个硬核深挖题（Staff Engineer 视角）

### Q1：你的代理是怎么做到“不增加首字延迟（TTFT）”同时又能解析完整响应的？
**考察点**：Node.js Stream、背压、HTTP 转发细节。  
**高分答法**：
- 绝对不能 `await response.text()` 缓冲完再转发，那会把流式体验退化成阻塞请求。
- 在 `upstreamRes.on('data', chunk)` 里做**双路分流（Tee）**：第一行直接 `res.write(chunk)` 推给下游客户端；第二路把 `chunk` 喂给 `StringDecoder('utf8')` 和增量 `IncrementalSseParser`。
- 关键坑点 1：**TCP 分包可能把一个 3 字节中文 UTF-8 字符劈成两半**，直接 `chunk.toString('utf8')` 会出现乱码 ``，所以必须用有状态的 `StringDecoder('utf8')` 缓存残缺字节。
- 关键坑点 2：上游默认可能返回 gzip/br 压缩流，转发代理显式设置 `accept-encoding: identity`，避免额外解压重压开销。

### Q2：OpenAI / Anthropic 的流式 `tool_calls` 参数是被拆成碎片发过来的，你怎么还原？
**考察点**：协议理解深度、边界条件处理。  
**高分答法**：
- OpenAI 流式响应中，`delta.tool_calls` 按 `index` 分片到达：首个 chunk 带 `id` 和 `function.name`，后续多个 chunk 只带 `function.arguments` 的部分 JSON 字符串片段。我在 `StreamResponseAccumulator` 里用 `Map<number, PartialToolCall>` 按索引增量拼接，在流结束时按索引排序产出完整 `CanonicalToolCall[]`。
- Anthropic 则是事件驱动：`content_block_start` 声明 `tool_use` 的 `id`/`name`，后续 `content_block_delta` 中的 `input_json_delta.partial_json` 持续追加。
- 这种抽象统一进了 Canonical IR，让上层 UI、异常检测和回放完全与厂商协议解耦。

### Q3：如果用户没有传自定义 `trace-id` Header，你怎么把 Agent 的多步调用聚合成一条 Trace？
**考察点**：产品直觉 + 工程巧思。  
**高分答法**：
- 优先读取 `x-traceflight-trace-id` 显式透传；如果未传，对 `provider + 首条 system prompt 前缀 + 首条 user message 前缀` 计算 SHA-256 取前 12 位作为自动 `traceId`。
- 因为绝大多数 Agent 框架（LangGraph / CrewAI / 原生循环）在多轮 Tool Calling 中都会不断往 `messages` 尾部追加消息，而开头 `system + user` 保持不变，因此无需侵入业务代码即可自动串联整条轨迹。
- *主动补一句边界权衡*：如果同一用户并发发起两条完全相同 Prompt 的会话，会产生哈希碰撞；生产级方案可叠加短时间窗口（如 5 分钟滑动窗口）或推荐注入请求级 Header。

### Q4：你怎么检测 Agent 陷入“工具调用死循环”？如果模型每次输出的 JSON 字段顺序不同怎么办？
**考察点**：算法细节与真实 LLM 行为认知。  
**高分答法**：
- 不能直接对原始 `arguments` 字符串做相等比较，因为 LLM 在第 1 次可能输出 `{"a":1,"b":2}`，第 2 次输出 `{"b":2,"a":1}`。
- 我在 `normalizeToolSignature` 中先 `JSON.parse`，对对象 Key 字典序排序后再序列化生成规范签名，解析失败才退化为 `trim()` 文本比对。同一签名出现 $\ge 2$ 次触发 Warning，$\ge 3$ 次升级 Critical。

### Q5：为什么本地存储选追加式 JSONL WAL 而不是直接上 SQLite？
**考察点**：技术选型与 Trade-off 思维（面试官最看重！）。  
**高分答法**：
- 明确说清约束：**本地 CLI 工具最怕安装翻车**。`better-sqlite3` 依赖原生 C++ 编译，在用户/面试官的不同 Node 版本或无 Xcode 环境下经常 `node-gyp` 报错；而 Node 24 内置 `node:sqlite` 目前仍带 ExperimentalWarning 且不兼容 Node 20。
- 追加式 JSONL WAL 的优势：零原生依赖、$O(1)$ 顺序写盘、进程异常崩溃时启动加载自动跳过末尾残缺行、明文文件可直接附带在 GitHub Issue 里复现。
- 同时诚实指出局限：受限于单机内存（适合本地开发几万条 Span）；因此我把 `TraceStore` 抽象成独立仓储层，需要团队化部署时可直接无缝替换成 SQLite / ClickHouse。

### Q6：LCS 行级 Diff 在大文本下是 $O(N \times M)$ 复杂度，如果模型吐出 5000 行日志把进程打爆怎么办？
**考察点**：防御性编程与复杂度意识。  
**高分答法**：
- 在 `computeLineDiff` 里设置了显式保护阈值（`a.length * b.length > 250_000`），超过上限自动降级为块级展示，避免 CPU 阻塞和内存 OOM；同时 DP 表用紧凑的 `Uint32Array` 而非普通 JS 对象数组，降低 GC 压力。
- 代理层也加了 10 MiB 请求体上限，超过直接返回 HTTP 413 并销毁流。

### Q7：本地工具为什么还要做 CSP Nonce、Fetch Metadata 防护和零 `innerHTML`？
**考察点**：安全意识（大厂 Senior/Staff 极高加分项）。  
**高分答法**：
- **本地服务并不安全**：用户开着恶意网页标签页时，恶意 JS 可以向 `http://127.0.0.1:4319/api/replay` 发起跨站 POST（CSRF）甚至利用 DNS Rebinding 窃取本地 Trace 里的 Prompt/代码。
- 防护纵深：
  1. 严格绑定 `127.0.0.1`；
  2. 对 `POST` 校验 `Sec-Fetch-Site`，直接拦截 `cross-site` 请求；
  3. Trace 里可能包含攻击者构造的网页/邮件 Prompt 注入内容（如 `<img src=x onerror=...>`），所以前端严禁 `innerHTML`，全部用 `document.createElement` + `textContent` 构建 DOM，并叠加每请求随机加密 CSP Nonce 与 `X-Frame-Options: DENY`。

### Q8：Time-Travel Replay 如果在真实生产环境用，有什么局限？怎么演进？
**考察点**：系统设计视野。  
**高分答法**：
- 目前单步 Replay 能完美验证“改了 Prompt / 换了模型 / Mock 了工具返回值后，这一步的输出和工具选择是否修正”。
- 如果想做到**多步连贯时间旅行（Multi-step Branching Replay）**，需要把工具执行层也抽象成可录制/可回放的 MCP Proxy（对只读工具直接重放录制缓存，对有副作用的写工具自动进入 Dry-run / Mock 沙箱）。这正是项目下一步（v0.2）的演进方向。

### Q9：如果公司要把这个工具推广给 500 人的研发团队用，架构怎么改造？
**考察点**：从单机到分布式的系统设计能力。  
**高分答法**：
- **接入层**：保留无侵入 Proxy 思路，改为组织级 AI Gateway（Envoy / Nginx + Go/Node 轻量旁路）；
- **脱敏前置**：在数据出 VPC 前，在网关旁路完成 PII / Secret 脱敏；
- **异步采集与存储分层**：Kafka 削峰 -> ClickHouse 存高频聚合指标与 Trace 索引（支持毫秒级按模型/成本/异常筛选）+ 对象存储（S3/OSS Parquet）存冷数据大报文；
- **评测闭环**：把 Studio 导出的回归测试直接接入 GitHub Actions / CI，在每次 Prompt 或模型升级 PR 时自动跑回归评测，防线上退化。

### Q10：你拿这个项目跑真实线上大模型时，踩过最真实、最出乎意料的坑是什么？（大厂最爱问的“真伪鉴别题”）
**高分答法（3 个真实排查出来的线上级深坑）**：
1. **RFC 9112 逐跳头冲突坑**：当客户端以 `Transfer-Encoding: chunked` 发 POST 给代理、代理读取完 Body 后补上 `Content-Length` 转发给上游，如果没把 `transfer-encoding` 从透传头里剥离，严格 HTTP 解析器（Node 24 / Nginx / Envoy）会判定为 HTTP 请求走私风险直接拒掉连接。修复方案是显式维护 RFC 9110/9112 Hop-by-Hop 剥离集。
2. **模型请求名与响应别名漂移坑（真实 DeepSeek API 实战抓出）**：实测发往 DeepSeek `model: "deepseek-chat"` 的流式请求，上游响应体里返回的是内部别名 `model: "deepseek-flash"`；直接拿响应里的 `span.model` 做 Live Time-Travel Replay 会被上游网关拒绝。最终在 Canonical Span 中拆分 `requestedModel`（用于重放）与 `model`（用于计费/观测），彻底根治。
3. **客户端中止连接与背压坑**：不能监听 `req.on('close')`（Node 16+ 读完请求体就触发），必须监听 `res.on('close') && !res.writableEnded` 立刻 `upstreamReq.destroy()` 防继续扣费并落盘 `499 aborted` 残缺 Span；同时在 `res.write(chunk)` 返回 `false` 时 `upstreamRes.pause()` 等 `drain` 恢复，防止慢客户端打爆代理内存。
