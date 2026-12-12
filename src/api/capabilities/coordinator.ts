// The Coordinator capability (design 09-dashboard-system, 05-coordinator): what the Work page's Coordinator card reads.
// The query stays in src/ui/coordinator-api.ts; the handler is imported inside the run, so scripts/gen-api.mjs, which
// loads this file with Node's type stripping, never loads it.

import { type Declared, declare } from "../registry.js";
import { array, boolean, nullable, number, object, string } from "../schema.js";
import { refuse } from "../registry.js";

const ACTION = object({
  cycle_id: string(), seq: number(), command: string(), work_item_id: nullable(string()), outcome: string(), reason: string(), at: string(),
  transcript: nullable(string()),
});

const QUESTION = object({ id: string(), text: string(), options: array(string()) });

export const COORDINATOR: readonly Declared[] = [
  declare({
    id: "coordinator.status", area: "coordinator",
    description: "The coordinator's switch (the coordinator setting), when its next cycle is due (null before the first cycle) and its recent actions, newest first, the questions the coordinator asked in the Factory thread that no click has answered (id, text and options: the buttons), each with its outcome, reason and the storage key of its cycle's transcript (null when none is stored).",
    permission: "read", method: "GET", path: "/api/v1/coordinator", input: object({}),
    output: object({ as_of: string(), on: boolean(), next_check_at: nullable(string()), actions: array(ACTION), questions: array(QUESTION) }),
    run: async (c) => (await import("../../ui/coordinator-api.js")).readCoordinator(c.d),
  }),
  declare({
    id: "coordinator.answer", area: "coordinator",
    description: "The owner's click on one of the buttons of a coordinator question in the Factory thread: stores the option as the answer, and the coordinator's run resumes on its next controller tick. "
      + "Only this owner call answers a question, never an agent. 404 for a question the thread does not hold open (unknown or already answered), 400 for an option it did not offer.",
    permission: "owner", method: "POST", path: "/api/v1/coordinator/answer",
    input: object({ question: string(), option: string() }), output: object({ question: string(), option: string() }),
    run: async (c, i) => {
      const { FACTORY_THREAD, openQuestions, postToThread, threadLine } = await import("../../core/chat-agent.js");
      const open = openQuestions(await c.d.store.listChatMessages(FACTORY_THREAD)).find((q) => q.id === i.question);
      if (!open) return refuse(404, "The thread holds no open question with this id.");
      if (!open.options.includes(i.option)) return refuse(400, "The question did not offer this option.");
      if (!(await postToThread(c.d.store, [threadLine.answer(open.id, i.option)]))) return refuse(409, "The Factory thread changed while the answer was stored: click again.");
      return { question: open.id, option: i.option };
    },
  }),
];
