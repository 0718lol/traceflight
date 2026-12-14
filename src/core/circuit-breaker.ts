import type { CanonicalMessage, GuardrailDecision, GuardrailPolicy } from '../types/trace.js';

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicy = {
  enabled: false,
  maxTraceCostUsd: 1.0,
  maxIdenticalToolLoops: 3,
  blockSecretExfiltration: true,
  enableDevCache: false,
};

interface SecretDetector {
  label: string;
  pattern: RegExp;
}

const OUTBOUND_SECRET_DETECTORS: readonly SecretDetector[] = [
  { label: 'Private Key Block', pattern: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/ },
  { label: 'AWS Access Key ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'Anthropic API Key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'OpenAI / DeepSeek API Key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub PAT', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'Stripe Live Secret Key', pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { label: 'Google API Key', pattern: /\bAIza[0-9A-Za-z_-]{25,}\b/ },
  { label: 'Database URL w/ Password', pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]{6,}@[^\s/]+/i },
];

export function detectOutboundSecrets(messages: CanonicalMessage[]): string[] {
  const hits = new Set<string>();
  for (const msg of messages) {
    const text = `${msg.content}${msg.toolCalls ? JSON.stringify(msg.toolCalls) : ''}`;
    for (const detector of OUTBOUND_SECRET_DETECTORS) {
      if (detector.pattern.test(text)) {
        hits.add(detector.label);
      }
    }
  }
  return [...hits];
}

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
 * Active Runaway Circuit Breaker & Outbound DLP Firewall:
 * Evaluates BEFORE forwarding an LLM request upstream so secret leaks, looping agents,
 * and over-budget runs are stopped with HTTP 429 before leaving localhost.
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

  // 1. Outbound DLP Secret Firewall (runs first so secrets never leave localhost)
  if (policy.blockSecretExfiltration) {
    const secrets = detectOutboundSecrets(incomingMessages);
    if (secrets.length > 0) {
      return {
        blocked: true,
        rule: 'secret_exfiltration',
        matchedSecrets: secrets,
        reason: `TraceFlight DLP Firewall: Blocked outbound prompt containing sensitive credential(s): ${secrets.join(', ')}. Zero bytes were sent upstream.`,
      };
    }
  }

  // 2. Per-trace USD budget cap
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

  // 3. Identical tool-call loop kill switch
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
