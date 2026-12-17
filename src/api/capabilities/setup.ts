// The setup capabilities (design 09-api-registry, the setup capabilities): setup.state (GET /api/v1/setup) lists the
// steps of `factory setup` in order with their declared questions and the done names of the progress record;
// setup.step (POST /api/v1/setup/step) runs one non-secret step with its answers by question id, the same call
// `factory setup` makes in process. The secret steps stay in the terminal: setup.step answers 400 for them, and
// neither capability reads a secret. The handlers stay in src/ui/setup-api.ts, imported inside each run, so
// scripts/gen-api.mjs never loads them.

import { type Declared, type Refusal, declare, refuse } from "../registry.js";
import { type Infer, array, boolean, jsonObject, object, optional, string } from "../schema.js";

const QUESTION = object({
  id: string(), kind: string(), prompt: string(), options: array(string()), default: string(),
  when: optional(object({ id: string(), is: string() })),
});

const STATE_OUTPUT = object({
  steps: array(object({ name: string(), title: string(), why: string(), secret: boolean(), questions: array(QUESTION) })),
  done: array(string()),
});

const STEP_INPUT = object({ name: string(), answers: optional(jsonObject()) });
/** The step's ✓ or ✗ line, `stop` when setup cannot go on, what it printed, and the done names after it. */
const STEP_OUTPUT = object({ ok: boolean(), line: string(), stop: boolean(), lines: array(string()), done: array(string()) });

const api = () => import("../../ui/setup-api.js");

export const SETUP: readonly Declared[] = [
  declare({
    id: "setup.state", area: "setup", description: "Every step of factory setup in order (name, title, why, whether it handles secrets, its questions with their defaults) and the steps already done.",
    permission: "read", method: "GET", path: "/api/v1/setup", input: object({}), output: STATE_OUTPUT,
    run: async () => (await (await api()).readSetupState()) as Infer<typeof STATE_OUTPUT>,
  }),
  declare({
    id: "setup.step", area: "setup", description: "Run one non-secret setup step with its answers by question id; an unanswered question takes its default. Secret steps run only in a terminal (npm run setup).",
    permission: "owner", method: "POST", path: "/api/v1/setup/step", input: STEP_INPUT, output: STEP_OUTPUT,
    run: async (_c, body): Promise<Infer<typeof STEP_OUTPUT> | Refusal> => {
      const r = await (await api()).runSetupStepCall(body);
      return "error" in r ? refuse(r.status, r.error) : r;
    },
  }),
];
