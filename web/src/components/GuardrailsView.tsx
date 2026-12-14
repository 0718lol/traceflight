import { ShieldCheck, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import type { GuardrailPolicy } from '../types';

interface Props {
  policy: GuardrailPolicy;
  onChange: (next: GuardrailPolicy) => void;
}

export function GuardrailsView({ policy, onChange }: Props) {
  const [costInput, setCostInput] = useState(String(policy.maxTraceCostUsd ?? 1.0));
  const [loopInput, setLoopInput] = useState(String(policy.maxIdenticalToolLoops ?? 3));
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');

  const savePolicy = async (patch: Partial<GuardrailPolicy>) => {
    setSaving(true);
    setSavedMsg('');
    try {
      const { policy: updated } = await api.setGuardrails(patch);
      onChange(updated);
      setSavedMsg('Circuit breaker policy updated live on running proxy.');
    } catch (err) {
      setSavedMsg(`Update failed: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-5 p-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
          Active Runaway Circuit Breaker
        </h1>
        <p className="mt-0.5 text-xs text-zinc-400">
          Short-circuits runaway loops and over-budget Agent trajectories with HTTP 429{' '}
          <strong className="text-zinc-200">before</strong> requests reach upstream LLM APIs.
        </p>
      </div>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {policy.enabled ? (
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
                <ShieldCheck className="h-5 w-5" />
              </div>
            ) : (
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-zinc-800 text-zinc-400">
                <ShieldOff className="h-5 w-5" />
              </div>
            )}
            <div>
              <div className="text-sm font-semibold text-zinc-100">
                Circuit Breaker Protection is {policy.enabled ? 'ACTIVE' : 'PAUSED'}
              </div>
              <div className="text-xs text-zinc-400">
                Changes apply instantaneously to all requests passing through the proxy.
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => void savePolicy({ enabled: !policy.enabled })}
            className={`rounded-lg px-4 py-2 text-xs font-semibold transition ${
              policy.enabled
                ? 'border border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                : 'bg-emerald-600 text-white hover:bg-emerald-500'
            }`}
          >
            {policy.enabled ? 'Disable Guardrails' : 'Enable Guardrails'}
          </button>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4">
            <label htmlFor="max-cost-cap" className="block text-xs font-semibold text-zinc-200">
              Max Spend per Trace (USD)
            </label>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Kills the trace once cumulative SQLite cost reaches this dollar ceiling.
            </p>
            <input
              id="max-cost-cap"
              type="number"
              step="0.05"
              min="0.01"
              value={costInput}
              onChange={(e) => setCostInput(e.target.value)}
              className="mt-3 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none"
            />
            <div className="mt-2 flex gap-1.5">
              {['0.10', '0.50', '1.00', '5.00'].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setCostInput(preset)}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-400 hover:border-indigo-500/60 hover:text-zinc-100"
                >
                  ${preset}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4">
            <label htmlFor="max-loop-cap" className="block text-xs font-semibold text-zinc-200">
              Max Identical Tool-Call Loops
            </label>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Kills requests after an Agent repeats the same JSON-normalized tool call N times.
            </p>
            <input
              id="max-loop-cap"
              type="number"
              step="1"
              min="2"
              max="20"
              value={loopInput}
              onChange={(e) => setLoopInput(e.target.value)}
              className="mt-3 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none"
            />
            <div className="mt-2 flex gap-1.5">
              {['2', '3', '5'].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setLoopInput(preset)}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-400 hover:border-indigo-500/60 hover:text-zinc-100"
                >
                  {preset}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            disabled={saving}
            onClick={() =>
              void savePolicy({ blockSecretExfiltration: !policy.blockSecretExfiltration })
            }
            className={`rounded-lg border p-3.5 text-left transition ${
              policy.blockSecretExfiltration
                ? 'border-emerald-500/40 bg-emerald-500/10'
                : 'border-zinc-800 bg-zinc-950/70'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-semibold text-zinc-100">
              <span>Outbound DLP Secret Firewall</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] ${
                  policy.blockSecretExfiltration
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-zinc-800 text-zinc-400'
                }`}
              >
                {policy.blockSecretExfiltration ? 'ON' : 'OFF'}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-zinc-400">
              Blocks prompts containing private keys, AWS AKIA keys, API tokens, or DB passwords with HTTP 429 before leaving localhost.
            </p>
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void savePolicy({ enableDevCache: !policy.enableDevCache })}
            className={`rounded-lg border p-3.5 text-left transition ${
              policy.enableDevCache
                ? 'border-indigo-500/40 bg-indigo-500/10'
                : 'border-zinc-800 bg-zinc-950/70'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-semibold text-zinc-100">
              <span>Deterministic Dev Response Cache</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] ${
                  policy.enableDevCache
                    ? 'bg-indigo-500/20 text-indigo-300'
                    : 'bg-zinc-800 text-zinc-400'
                }`}
              >
                {policy.enableDevCache ? 'ON' : 'OFF'}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-zinc-400">
              Serves exact repeat deterministic dev requests (temperature=0) from SQLite in &lt;1ms at $0.00 cost.
            </p>
          </button>
        </div>

        <div className="mt-5 flex items-center justify-between">
          <span className="text-xs text-zinc-400">{savedMsg}</span>
          <button
            type="button"
            disabled={saving}
            onClick={() =>
              void savePolicy({
                maxTraceCostUsd: Math.max(0.001, Number(costInput) || 1.0),
                maxIdenticalToolLoops: Math.max(2, Math.trunc(Number(loopInput) || 3)),
              })
            }
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            Apply Thresholds
          </button>
        </div>
      </div>
    </div>
  );
}
