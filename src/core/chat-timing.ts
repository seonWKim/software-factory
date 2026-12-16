// What a chat turn's time goes to (design 04-chat-agent): every model call, every read and the first text, measured
// from the turn's start on the injected clock. The timer wraps the turn's provider, broker and text callback, so the
// step loop (chat-turn-loop.ts) knows nothing of it. chat.send answers `timing`; nothing is stored.

import { isRecord } from "../shared/is-record.js";
import type { LLMProvider } from "../shared/llm-provider.js";
import type { ToolBroker } from "../shared/tool-broker.js";

interface Span { start_ms: number; ms: number }

export interface ChatTiming {
  /** Each model call in order, a history summary's too. */
  model_calls: Span[];
  /** Each read in order: the tool's name, or the feature id of an answered call_feature. */
  reads: (Span & { name: string })[];
  /** When the model's first text came; absent when none was streamed. */
  first_text_ms?: number;
}

/** A turn's timer, started now. `timing` fills as the wrapped parts are used; a call that fails is timed too. */
export function chatTimer(clock: { now(): Date }) {
  const started = clock.now().getTime();
  const timing: ChatTiming = { model_calls: [], reads: [] };
  const since = (from: number) => clock.now().getTime() - from;
  const timed = async <T>(run: () => Promise<T>, done: (span: Span) => void): Promise<T> => {
    const start_ms = since(started);
    try {
      return await run();
    } finally {
      done({ start_ms, ms: since(started) - start_ms });
    }
  };
  const read = <T>(name: () => string, run: () => Promise<T>) => timed(run, (span) => timing.reads.push({ name: name(), ...span }));
  return {
    timing,
    read: <T>(name: string, run: () => Promise<T>) => read(() => name, run),
    llm: (llm: LLMProvider): LLMProvider => ({ complete: (req) => timed(() => llm.complete(req), (span) => timing.model_calls.push(span)) }),
    broker: (broker: ToolBroker): ToolBroker => ({
      listTools: (grants) => broker.listTools(grants),
      allTools: () => broker.allTools(),
      call: (ctx, tool, args) => {
        let name = tool;
        return read(() => name, async () => {
          const r = await broker.call(ctx, tool, args);
          // Only an answered id is a feature's: any other is the model's own text.
          if (r.ok && tool === "call_feature" && isRecord(args) && typeof args.id === "string") name = args.id;
          return r;
        });
      },
    }),
    onText: (write: (piece: string) => void) => (piece: string) => {
      timing.first_text_ms ??= since(started);
      write(piece);
    },
  };
}
