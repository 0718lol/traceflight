import type { CanonicalMessage, GuardrailDecision, GuardrailPolicy } from '../types/trace.js';

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicy = {
  enabled: false,
  maxTraceCostUsd: 1.0,
  maxIdenticalToolLoops: 3,
};

function normalizeToolSignature(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sorted = Object.keys(parsed as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (parsed as Record<string, unknown>)[key];
          return acc;
        }, {});
      return `${name}:${JSON.stringify(sorted)}`;
    }
    return `${name}:${JSON.stringify(parsed)}`;
  } catch {
    return `${name}:${args.trim()}`;
  }
}

/**
 * Active Runaway Circuit Breaker:
 * Evaluates BEFORE forwarding an LLM request upstream so a looping or budget-draining
 * Agent is stopped with HTTP 429 before burning tokens and money.
 */
export function evaluateGuardrails(
  policy: GuardrailPolicy,
  currentTraceCostUsd: number,
  incomingMessages: CanonicalMessage[],
  historicalToolCalls: Array<{ name: string; arguments: string }> = [],
): GuardrailDecision {
  if (!policy.enabled) {
    return { blocked: false };
  }

  // 1. Per-trace USD budget cap
  if (
    policy.maxTraceCostUsd !== null &&
    policy.maxTraceCostUsd > 0 &&
    currentTraceCostUsd >= policy.maxTraceCostUsd
  ) {
    return {
      blocked: true,
      rule: 'max_trace_cost',
      reason: `TraceFlight Circuit Breaker: Trace cost ($${currentTraceCostUsd.toFixed(4)}) reached budget cap ($${policy.maxTraceCostUsd.toFixed(2)}). Request short-circuited before billing upstream.`,
    };
  }

  // 2. Identical tool-call loop kill switch (checks both recorded trace history & incoming history)
  if (policy.maxIdenticalToolLoops !== null && policy.maxIdenticalToolLoops >= 2) {
    const sigCounts = new Map<string, { name: string; count: number }>();

    const countCall = (name: string, args: string) => {
      const sig = normalizeToolSignature(name, args);
      const entry = sigCounts.get(sig) ?? { name, count: 0 };
      entry.count++;
      sigCounts.set(sig, entry);
    };

    if (historicalToolCalls.length > 0) {
      for (const tc of historicalToolCalls) {
        countCall(tc.name, tc.arguments);
      }
    } else {
      for (const msg of incomingMessages) {
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            countCall(tc.name, tc.arguments);
          }
        }
      }
    }

    for (const [sig, info] of sigCounts.entries()) {
      if (info.count >= policy.maxIdenticalToolLoops) {
        return {
          blocked: true,
          rule: 'max_tool_loops',
          reason: `TraceFlight Circuit Breaker: Agent repeated identical tool call "${sig.slice(0, 100)}" ${info.count} times (limit: ${policy.maxIdenticalToolLoops}). Request killed to stop infinite loop.`,
        };
      }
    }
  }

  return { blocked: false };
}
