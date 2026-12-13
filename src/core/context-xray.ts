import type { Span } from '../types/trace.js';
import { estimateTokens } from './pricing.js';

export interface ContextXraySegment {
  index: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  label: string;
  chars: number;
  estimatedTokens: number;
  percentOfPrompt: number;
  attributedCostUsd: number;
  preview: string;
}

export interface ContextXrayReport {
  spanId: string;
  model: string;
  totalPromptTokens: number;
  totalAttributedPromptCostUsd: number;
  byRole: Record<'system' | 'user' | 'assistant' | 'tool', { tokens: number; percent: number }>;
  segments: ContextXraySegment[];
  topOffender: ContextXraySegment | null;
  recommendations: string[];
}

/**
 * Context X-Ray: decomposes a single LLM step's input context into per-message
 * token & USD cost shares so engineers immediately see which system prompt,
 * conversation turn, or bloated tool output is inflating context window spend.
 */
export function analyzeContextXray(span: Span): ContextXrayReport {
  const rawEstimates = span.messages.map((msg, index) => {
    const serialized = `${msg.content}${msg.toolCalls ? JSON.stringify(msg.toolCalls) : ''}`;
    const tokens = Math.max(1, estimateTokens(serialized));
    const label =
      msg.role === 'tool'
        ? `tool:${msg.name ?? msg.toolCallId ?? `#${index}`}`
        : msg.name
          ? `${msg.role}:${msg.name}`
          : `${msg.role}#${index + 1}`;
    return { msg, index, label, chars: serialized.length, tokens };
  });

  const sumEstimated = rawEstimates.reduce((acc, item) => acc + item.tokens, 0) || 1;
  const actualPromptTokens = Math.max(span.metrics.usage.promptTokens, sumEstimated);

  // Estimate prompt-only share of span USD cost (weighted by prompt vs completion tokens)
  const totalTok = Math.max(1, span.metrics.usage.totalTokens);
  const promptCostShare =
    span.metrics.costUsd * (span.metrics.usage.promptTokens / totalTok);

  const byRoleTokens: Record<'system' | 'user' | 'assistant' | 'tool', number> = {
    system: 0,
    user: 0,
    assistant: 0,
    tool: 0,
  };

  const segments: ContextXraySegment[] = rawEstimates.map((item) => {
    const ratio = item.tokens / sumEstimated;
    const scaledTokens = Math.max(1, Math.round(ratio * actualPromptTokens));
    byRoleTokens[item.msg.role] += scaledTokens;
    return {
      index: item.index,
      role: item.msg.role,
      label: item.label,
      chars: item.chars,
      estimatedTokens: scaledTokens,
      percentOfPrompt: Number((ratio * 100).toFixed(1)),
      attributedCostUsd: Number((promptCostShare * ratio).toFixed(6)),
      preview: item.msg.content.replace(/\s+/g, ' ').slice(0, 110),
    };
  });

  const byRole: ContextXrayReport['byRole'] = {
    system: {
      tokens: byRoleTokens.system,
      percent: Number(((byRoleTokens.system / actualPromptTokens) * 100).toFixed(1)),
    },
    user: {
      tokens: byRoleTokens.user,
      percent: Number(((byRoleTokens.user / actualPromptTokens) * 100).toFixed(1)),
    },
    assistant: {
      tokens: byRoleTokens.assistant,
      percent: Number(((byRoleTokens.assistant / actualPromptTokens) * 100).toFixed(1)),
    },
    tool: {
      tokens: byRoleTokens.tool,
      percent: Number(((byRoleTokens.tool / actualPromptTokens) * 100).toFixed(1)),
    },
  };

  const topOffender =
    segments.length > 0
      ? segments.reduce((best, cur) =>
          cur.estimatedTokens > best.estimatedTokens ? cur : best,
        )
      : null;

  const recommendations: string[] = [];
  if (byRole.tool.percent >= 45 && topOffender) {
    recommendations.push(
      `Tool outputs account for ${byRole.tool.percent}% of prompt tokens (top offender: ${topOffender.label} at ${topOffender.percentOfPrompt}%). Truncate debug payloads or return projected JSON fields only.`,
    );
  }
  if (byRole.system.percent >= 40 && actualPromptTokens >= 1500) {
    recommendations.push(
      `System prompt consumes ${byRole.system.percent}% (${byRole.system.tokens.toLocaleString()} tok). Enable provider prompt caching or move static few-shot examples into retrievable tools.`,
    );
  }
  if (span.messages.length >= 12) {
    recommendations.push(
      `Conversation history has ${span.messages.length} messages. Apply sliding-window compaction or summarize resolved tool turns.`,
    );
  }
  if (recommendations.length === 0) {
    recommendations.push('Prompt token distribution looks balanced with no single bloated segment.');
  }

  return {
    spanId: span.id,
    model: span.model,
    totalPromptTokens: actualPromptTokens,
    totalAttributedPromptCostUsd: Number(promptCostShare.toFixed(6)),
    byRole,
    segments,
    topOffender,
    recommendations,
  };
}
