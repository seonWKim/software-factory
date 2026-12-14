// The Factory thread (design 04-chat-agent, 05-coordinator): the one chat session the coordinator answers in. It is stored in the
// chat message rows, so any worker can resume a run from them. A line's kind is its first word in brackets: `[progress]`, `[report]`,
// `[question <id>]` (its options after `||`), `[answer <id>]` and `[run <seq>]` (a worker took the owner message at that seq).
// Anything else from the owner is a message to the coordinator; anything else from the coordinator is its reply.

import type { ChatMessageRecord, FactoryStore } from "../interfaces/factory-store.js";
import { FACTORY_THREAD } from "../shared/stores/chat.js";

/** A message that starts like this in the Factory thread addresses the coordinator ("Coordinator, approve the safe plans"). */
export const COORDINATOR_ADDRESS = /^\s*coordinator\s*,/i;
export const OPTION_SEPARATOR = " || ";

export interface OpenQuestion { id: string; text: string; options: string[] }
type ThreadMessage = { role: "user" | "assistant"; content: string };

export const threadLine = {
  progress: (text: string): ThreadMessage => ({ role: "assistant", content: `[progress] ${text}` }),
  report: (text: string): ThreadMessage => ({ role: "assistant", content: `[report] ${text}` }),
  question: (q: OpenQuestion): ThreadMessage => ({ role: "assistant", content: `[question ${q.id}] ${q.text}${OPTION_SEPARATOR}${q.options.join(OPTION_SEPARATOR)}` }),
  answer: (id: string, option: string): ThreadMessage => ({ role: "user", content: `[answer ${id}] ${option}` }),
  run: (seq: number): ThreadMessage => ({ role: "assistant", content: `[run ${seq}] the coordinator is working on it` }),
};

const QUESTION = /^\[question ([\w-]+)\] ([\s\S]*)$/;
const ANSWER = /^\[answer ([\w-]+)\] /;

/** The questions no later `[answer]` line answers, oldest first. */
export function openQuestions(messages: readonly Pick<ChatMessageRecord, "role" | "content">[]): OpenQuestion[] {
  const answered = new Set(messages.flatMap((m) => (m.role === "user" ? [ANSWER.exec(m.content)?.[1]] : [])));
  return messages.flatMap((m) => {
    const hit = m.role === "assistant" ? QUESTION.exec(m.content) : null;
    if (!hit || answered.has(hit[1])) return [];
    const [text = "", ...options] = hit[2]!.split(OPTION_SEPARATOR);
    return [{ id: hit[1]!, text, options }];
  });
}

/** The seq of the newest owner line no `[run]` line has taken yet; null when every owner line was taken. */
export function pendingOwnerLine(messages: readonly Pick<ChatMessageRecord, "seq" | "role" | "content">[]): number | null {
  const taken = new Set(messages.flatMap((m) => (m.role === "assistant" ? [/^\[run (\d+)\]/.exec(m.content)?.[1]] : [])));
  const last = messages.findLast((m) => m.role === "user");
  return last && !taken.has(String(last.seq)) ? last.seq : null;
}

/** Appends `lines` to the Factory thread, together, after whatever it holds by then. */
export async function postToThread(store: Pick<FactoryStore, "appendChatMessages">, lines: readonly ThreadMessage[]): Promise<void> {
  await store.appendChatMessages(FACTORY_THREAD, lines.map((l, seq) => ({ ...l, seq })), {});
}
