// The suggest action's ports as compose binds them (design 08-suggestions): the store's activity source,
// activity event, page step and suggestion calls, the LLM provider compose builds (one plain completion, no tools, at most
// SUGGEST_TIMEOUT_MS), the egress scanner (log channel), the live settings and prompts/suggest.md. Each is matched by
// shape, so this folder imports nothing outside the controller.

import type { NewSuggestRow, SuggestDeps, SuggestEvent, SuggestRow, SuggestStep } from "../ports.js";

const SUGGEST_TIMEOUT_MS = 120_000;
const SUGGEST_MAX_TOKENS = 4_000;

/** The store calls a suggest run makes (FactoryStore's, by shape). */
export interface SuggestStore {
  listActivitySources(): Promise<readonly { enabled: boolean }[]>;
  listActivityEvents(limit: number): Promise<readonly SuggestEvent[]>;
  listFlowSteps(limit: number): Promise<readonly SuggestStep[]>;
  listSuggestions(limit: number): Promise<readonly SuggestRow[]>;
  insertSuggestion(s: NewSuggestRow): Promise<{ id: string }>;
}

/** The LLM provider's call (LLMProvider's, by shape). */
export interface SuggestLlm {
  complete(req: {
    model_class: "standard"; system: string; messages: readonly { role: "user"; content: string }[]; max_tokens: number;
    output_schema: Record<string, unknown>; data_env: "test"; signal: AbortSignal;
  }): Promise<{ text: string; parsed?: unknown; stop_reason: string; usage: { input_tokens: number; output_tokens: number; cost_usd: number | null } }>;
}

/** The egress scanner (EgressScanner's, by shape). */
export interface SuggestScanner { scan(channel: "log", content: string): Promise<{ clean: true } | { clean: false; findings: readonly { rule: string }[] }> }

/** The suggest action's ports over `d`; `llm` null (no provider could be built) leaves `model` null. */
export const suggestDeps = (d: {
  store: SuggestStore; llm: SuggestLlm | null; scanner: SuggestScanner;
  settings: () => { suggestions_max_per_run: number; suggestions_window_days: number }; prompt: () => Promise<string | null>;
}): SuggestDeps => {
  const llm = d.llm;
  return {
    enabled: async () => (await d.store.listActivitySources()).some((s) => s.enabled),
    events: (limit) => d.store.listActivityEvents(limit),
    steps: (limit) => d.store.listFlowSteps(limit),
    suggestions: (limit) => d.store.listSuggestions(limit),
    insert: (s) => d.store.insertSuggestion(s),
    settings: () => { const v = d.settings(); return { suggestions_max_per_run: v.suggestions_max_per_run, suggestions_window_days: v.suggestions_window_days }; },
    prompt: d.prompt,
    scan: async (text) => { const r = await d.scanner.scan("log", text); return r.clean ? [] : r.findings.map((f) => f.rule); },
    model: llm === null ? null : async ({ system, message, output_schema }) => {
      try {
        const r = await llm.complete({
          model_class: "standard", system, messages: [{ role: "user", content: message }], max_tokens: SUGGEST_MAX_TOKENS,
          output_schema: { ...output_schema }, data_env: "test", signal: AbortSignal.timeout(SUGGEST_TIMEOUT_MS),
        });
        const tokens = r.usage.input_tokens + r.usage.output_tokens, ok = r.stop_reason === "end";
        return { ok, parsed: ok ? (r.parsed ?? parseJson(r.text)) : null, tokens, cost_usd: r.usage.cost_usd, ...(ok ? {} : { error: `the model stopped: ${r.stop_reason}` }) };
      } catch (e) {
        return { ok: false, parsed: null, tokens: 0, cost_usd: null, error: (e as Error).message };
      }
    },
  };
};

/** The JSON in `text`, or null. */
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
