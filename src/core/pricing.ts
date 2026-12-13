import type { TokenUsage } from '../types/trace.js';

export interface ModelPrice {
  /** USD per 1M input tokens */
  inputPerMillion: number;
  /** USD per 1M output tokens */
  outputPerMillion: number;
  /** USD per 1M cached input tokens (optional) */
  cachedInputPerMillion?: number;
}

/**
 * Extensible reference pricing table (USD per 1M tokens).
 * Prefix matching is used so dated snapshots like gpt-4o-2024-08-06 resolve automatically.
 */
const MODEL_PRICING: ReadonlyArray<readonly [prefix: string, price: ModelPrice]> = [
  ['gpt-4.1-mini', { inputPerMillion: 0.4, outputPerMillion: 1.6, cachedInputPerMillion: 0.1 }],
  ['gpt-4.1-nano', { inputPerMillion: 0.1, outputPerMillion: 0.4, cachedInputPerMillion: 0.025 }],
  ['gpt-4.1', { inputPerMillion: 2.0, outputPerMillion: 8.0, cachedInputPerMillion: 0.5 }],
  ['gpt-4o-mini', { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.075 }],
  ['gpt-4o', { inputPerMillion: 2.5, outputPerMillion: 10.0, cachedInputPerMillion: 1.25 }],
  ['o3-mini', { inputPerMillion: 1.1, outputPerMillion: 4.4, cachedInputPerMillion: 0.55 }],
  ['o3', { inputPerMillion: 2.0, outputPerMillion: 8.0, cachedInputPerMillion: 0.5 }],
  ['claude-3-5-haiku', { inputPerMillion: 0.8, outputPerMillion: 4.0, cachedInputPerMillion: 0.08 }],
  ['claude-3-5-sonnet', { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.3 }],
  ['claude-3-7-sonnet', { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.3 }],
  ['claude-sonnet-4', { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.3 }],
  ['claude-opus-4', { inputPerMillion: 15.0, outputPerMillion: 75.0, cachedInputPerMillion: 1.5 }],
  ['gemini-2.5-flash', { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.0375 }],
  ['gemini-2.5-pro', { inputPerMillion: 1.25, outputPerMillion: 10.0, cachedInputPerMillion: 0.3125 }],
  ['gemini-2.0-flash', { inputPerMillion: 0.1, outputPerMillion: 0.4, cachedInputPerMillion: 0.025 }],
  ['deepseek-reasoner', { inputPerMillion: 0.55, outputPerMillion: 2.19, cachedInputPerMillion: 0.14 }],
  ['deepseek-chat', { inputPerMillion: 0.27, outputPerMillion: 1.1, cachedInputPerMillion: 0.07 }],
  ['deepseek-flash', { inputPerMillion: 0.27, outputPerMillion: 1.1, cachedInputPerMillion: 0.07 }],
];

const DEFAULT_FALLBACK_PRICE: ModelPrice = {
  inputPerMillion: 1.0,
  outputPerMillion: 4.0,
};

export function lookupModelPrice(model: string): ModelPrice {
  const normalized = model.trim().toLowerCase();
  for (const [prefix, price] of MODEL_PRICING) {
    if (normalized.startsWith(prefix)) {
      return price;
    }
  }
  return DEFAULT_FALLBACK_PRICE;
}

export function calculateCostUsd(model: string, usage: TokenUsage): number {
  const price = lookupModelPrice(model);
  const cachedTokens = Math.min(usage.cachedTokens ?? 0, usage.promptTokens);
  const uncachedPromptTokens = Math.max(0, usage.promptTokens - cachedTokens);

  const inputCost = (uncachedPromptTokens / 1_000_000) * price.inputPerMillion;
  const cachedCost =
    (cachedTokens / 1_000_000) * (price.cachedInputPerMillion ?? price.inputPerMillion);
  const outputCost = (usage.completionTokens / 1_000_000) * price.outputPerMillion;

  return Number((inputCost + cachedCost + outputCost).toFixed(6));
}

/**
 * Lightweight heuristic token estimator (~4 chars/token for ASCII, ~1.5 chars/token for CJK)
 * used only when an upstream provider omits usage metadata in streaming responses.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjkChars++;
    }
  }
  const otherChars = text.length - cjkChars;
  return Math.max(1, Math.ceil(cjkChars / 1.5 + otherChars / 4));
}
