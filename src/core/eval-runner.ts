import type { CanonicalMessage, Span, TraceDetail } from '../types/trace.js';
import { executeTimeTravelReplay, type ReplayOptions } from './replay.js';
import { redactUnknown } from './redactor.js';

export interface EvalCaseAssertions {
  maxCostUsd?: number;
  maxLatencyMs?: number;
  maxToolRepeats?: number;
  mustCallTool?: string;
  forbidTool?: string;
  outputIncludes?: string[];
  outputExcludes?: string[];
  validJsonOutput?: boolean;
}

export interface EvalCase {
  id: string;
  description: string;
  provider?: Span['provider'];
  model: string;
  messages: CanonicalMessage[];
  mockToolOutputs?: Record<string, string>;
  assertions: EvalCaseAssertions;
}

export interface EvalSuite {
  name: string;
  version: string;
  sourceTraceId?: string;
  cases: EvalCase[];
}

export interface EvalAssertionResult {
  rule: string;
  passed: boolean;
  detail: string;
}

export interface EvalCaseReport {
  id: string;
  description: string;
  model: string;
  passed: boolean;
  latencyMs: number;
  costUsd: number;
  assertions: EvalAssertionResult[];
  outputPreview: string;
}

export interface EvalSuiteReport {
  suiteName: string;
  mode: 'mock' | 'live';
  passed: boolean;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  totalCostUsd: number;
  totalLatencyMs: number;
  results: EvalCaseReport[];
}

function tryExtractJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    JSON.parse(candidate);
    return true;
  } catch {
    return false;
  }
}

function evaluateSpanAssertions(span: Span, rules: EvalCaseAssertions): EvalAssertionResult[] {
  const checks: EvalAssertionResult[] = [];

  if (rules.maxCostUsd !== undefined) {
    const ok = span.metrics.costUsd <= rules.maxCostUsd;
    checks.push({
      rule: `maxCostUsd <= $${rules.maxCostUsd}`,
      passed: ok,
      detail: `actual $${span.metrics.costUsd.toFixed(6)}`,
    });
  }

  if (rules.maxLatencyMs !== undefined) {
    const ok = span.metrics.latencyMs <= rules.maxLatencyMs;
    checks.push({
      rule: `maxLatencyMs <= ${rules.maxLatencyMs}ms`,
      passed: ok,
      detail: `actual ${span.metrics.latencyMs}ms`,
    });
  }

  if (rules.mustCallTool !== undefined) {
    const called = span.toolCalls.map((t) => t.name);
    const ok = called.includes(rules.mustCallTool);
    checks.push({
      rule: `mustCallTool(${rules.mustCallTool})`,
      passed: ok,
      detail: called.length ? `called [${called.join(', ')}]` : 'no tool calls made',
    });
  }

  if (rules.forbidTool !== undefined) {
    const called = span.toolCalls.map((t) => t.name);
    const ok = !called.includes(rules.forbidTool);
    checks.push({
      rule: `forbidTool(${rules.forbidTool})`,
      passed: ok,
      detail: ok ? 'not invoked' : `forbidden tool ${rules.forbidTool} was invoked`,
    });
  }

  if (rules.maxToolRepeats !== undefined) {
    const counts = new Map<string, number>();
    let worst = 0;
    for (const tc of span.toolCalls) {
      const sig = `${tc.name}:${tc.arguments}`;
      const next = (counts.get(sig) ?? 0) + 1;
      counts.set(sig, next);
      if (next > worst) worst = next;
    }
    const ok = worst <= rules.maxToolRepeats;
    checks.push({
      rule: `maxToolRepeats <= ${rules.maxToolRepeats}`,
      passed: ok,
      detail: `max identical tool repeats = ${worst}`,
    });
  }

  if (rules.outputIncludes) {
    const lower = span.outputText.toLowerCase();
    for (const expected of rules.outputIncludes) {
      const ok = lower.includes(expected.toLowerCase());
      checks.push({
        rule: `outputIncludes("${expected}")`,
        passed: ok,
        detail: ok ? 'matched' : 'substring missing from output',
      });
    }
  }

  if (rules.outputExcludes) {
    const lower = span.outputText.toLowerCase();
    for (const forbidden of rules.outputExcludes) {
      const ok = !lower.includes(forbidden.toLowerCase());
      checks.push({
        rule: `outputExcludes("${forbidden}")`,
        passed: ok,
        detail: ok ? 'absent' : `forbidden substring "${forbidden}" found`,
      });
    }
  }

  if (rules.validJsonOutput) {
    const ok = tryExtractJson(span.outputText);
    checks.push({
      rule: 'validJsonOutput',
      passed: ok,
      detail: ok ? 'valid JSON' : 'output is not valid JSON',
    });
  }

  return checks;
}

/**
 * Runs an executable TraceFlight Eval Suite (CI Gate) in mock or live mode.
 * Non-zero failure count allows CI pipelines to block prompt/model regressions automatically.
 */
export async function runEvalSuite(
  suite: EvalSuite,
  options: { mode?: 'mock' | 'live'; apiKey?: string; upstreamUrl?: string } & ReplayOptions = {},
): Promise<EvalSuiteReport> {
  const mode = options.mode ?? (options.apiKey ? 'live' : 'mock');
  const results: EvalCaseReport[] = [];

  for (const evalCase of suite.cases) {
    const syntheticSource: Span = {
      id: `eval_src_${evalCase.id}`,
      traceId: suite.sourceTraceId ?? `eval_${suite.name}`,
      stepIndex: 1,
      provider: evalCase.provider ?? 'openai',
      model: evalCase.model,
      requestedModel: evalCase.model,
      endpoint: '/v1/chat/completions',
      method: 'POST',
      statusCode: 200,
      status: 'ok',
      stream: false,
      startedAt: Date.now(),
      endedAt: Date.now() + 500,
      messages: evalCase.messages,
      outputText: '',
      toolCalls: evalCase.assertions.forbidTool
        ? [{ id: 'prev_loop', name: evalCase.assertions.forbidTool, arguments: '{}' }]
        : [],
      metrics: {
        latencyMs: 500,
        ttftMs: 120,
        tokensPerSec: 40,
        costUsd: 0.001,
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      requestHeaders: {},
      rawRequest: { model: evalCase.model, messages: evalCase.messages },
      rawResponse: {},
    };

    const replay = await executeTimeTravelReplay(
      syntheticSource,
      {
        sourceSpanId: syntheticSource.id,
        mode,
        model: evalCase.model,
        messages: evalCase.messages,
        mockToolOutputs: evalCase.mockToolOutputs,
        apiKey: options.apiKey,
        upstreamUrl: options.upstreamUrl,
      },
      options,
    );

    const assertions = evaluateSpanAssertions(replay.replayedSpan, evalCase.assertions);
    const passed = replay.replayedSpan.status !== 'error' && assertions.every((a) => a.passed);

    results.push({
      id: evalCase.id,
      description: evalCase.description,
      model: replay.replayedSpan.model,
      passed,
      latencyMs: replay.replayedSpan.metrics.latencyMs,
      costUsd: replay.replayedSpan.metrics.costUsd,
      assertions,
      outputPreview: replay.replayedSpan.outputText.replace(/\s+/g, ' ').slice(0, 120),
    });
  }

  const passedCases = results.filter((r) => r.passed).length;
  const failedCases = results.length - passedCases;

  return {
    suiteName: suite.name,
    mode,
    passed: failedCases === 0,
    totalCases: results.length,
    passedCases,
    failedCases,
    totalCostUsd: Number(results.reduce((sum, r) => sum + r.costUsd, 0).toFixed(6)),
    totalLatencyMs: results.reduce((sum, r) => sum + r.latencyMs, 0),
    results,
  };
}

/**
 * Exports a recorded TraceFlight trace into a ready-to-run redacted EvalSuite JSON
 * for `traceflight eval <file.json>` CI regression gating.
 */
export function exportTraceToEvalSuite(trace: TraceDetail): EvalSuite {
  const primarySpans = trace.spans.filter((s) => s.status !== 'replayed' && s.provider !== 'mcp');
  const loopAnomaly = trace.anomalies.find((a) => a.kind === 'tool_loop');
  const loopingToolName = loopAnomaly?.title.match(/:\s*([^\s(]+)/)?.[1];

  const cases: EvalCase[] = primarySpans.slice(-2).map((span, idx) => {
    const isLast = idx === Math.min(primarySpans.length, 2) - 1;
    return {
      id: `${trace.traceId}_step_${span.stepIndex}`,
      description: `Regression gate for Step ${span.stepIndex} (${span.requestedModel ?? span.model})`,
      provider: span.provider,
      model: span.requestedModel ?? span.model,
      messages: redactUnknown(span.messages),
      assertions: {
        maxCostUsd: Math.max(0.01, Number((span.metrics.costUsd * 1.5).toFixed(4))),
        maxLatencyMs: Math.max(5_000, Math.round(span.metrics.latencyMs * 1.5)),
        maxToolRepeats: 1,
        ...(isLast && loopingToolName ? { forbidTool: loopingToolName } : {}),
      },
    };
  });

  return {
    name: `regression_${trace.traceId}`,
    version: '1.0',
    sourceTraceId: trace.traceId,
    cases,
  };
}
