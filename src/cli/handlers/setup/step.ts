// The one setup step frame (owner decision 2026-11-08, one frame since issue #501) and its declared questions
// (design 09-api-registry, the setup capabilities): a step names the questions it asks, so the terminal and the
// dashboard's `setup.step` give it the same answers object. `replayAsk` answers a step from that object.

import type { Ask } from "./ask.js";

/** How a setup step talks to the person: questions with a default, hidden input for a secret, and output. */
export interface SetupIo {
  ask: Ask;
  /** Hidden input. Never called under `--yes` (`ask.interactive` false): a missing secret is reported instead. */
  secret(prompt: string): Promise<string>;
  print(line: string): void;
}

/** A step's outcome: its ✓ or ✗ line. `stop`: setup cannot go on (the next run continues from this step). */
export interface StepResult {
  ok: boolean;
  line: string;
  stop?: boolean;
}

/**
 * One question a step asks, declared so a caller can ask it first. `prompt` is the text the step asks, without its
 * indent. Every answer is text: a yes/no answer is `yes` or `no`, a choice one of `options`. `default` is the
 * built-in one; a step's `defaults` gives the current value instead. `when`: asked only when the answer to question
 * `id` is `is`. `check` returns why a text answer is refused.
 */
export interface SetupQuestion {
  readonly id: string;
  readonly kind: "choose" | "yesNo" | "text";
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly default: string;
  readonly when?: { readonly id: string; readonly is: string };
  readonly check?: (answer: string) => string | null;
}

/** A step's answers by question id; a question left out takes its default. */
export type SetupAnswers = Readonly<Record<string, string>>;

/**
 * One `factory setup` step. `name` goes to the progress record; `why` is one line. `run` asks at least one question
 * with its default, then acts. `questions`: what `run` asks, so the CLI and `setup.step` can answer it by id; a step
 * without them runs only in the terminal. `secret`: the step reads or writes a credential, so it runs only in the
 * terminal (never through `setup.step`). `defaults`: the current value of each question whose default depends on the
 * config or the store, so the terminal shows it.
 */
export interface SetupStep<S> {
  readonly name: string;
  readonly title: string;
  readonly why: string;
  readonly secret?: true;
  readonly questions?: readonly SetupQuestion[];
  defaults?(s: S): Promise<SetupAnswers>;
  run(s: S, io: SetupIo): Promise<StepResult>;
}

const yesNoText = (v: boolean) => (v ? "yes" : "no");

/** A yes/no question, default yes unless `dflt` says no. */
export const yesNoQuestion = (id: string, prompt: string, dflt: "yes" | "no" = "yes"): SetupQuestion => ({ id, kind: "yesNo", prompt, default: dflt });

/**
 * The one step frame: `n. title`, the why line, the step's questions (each with its default), then a ✓ or ✗ line
 * (`checkedRun`).
 */
export async function runStep<S>(n: number, step: SetupStep<S>, s: S, io: SetupIo): Promise<StepResult> {
  stepHeader(n, step, io.print);
  return checkedRun(step, s, io);
}

export function stepHeader(n: number, step: Pick<SetupStep<unknown>, "title" | "why">, print: (line: string) => void): void {
  print(`\n${n}. ${step.title}`);
  print(`   ${step.why}`);
}

/** Runs `step` and prints its ✓ or ✗ line. A step that succeeds without asking anything is a bug in the step, so it throws. */
export async function checkedRun<S>(step: SetupStep<S>, s: S, io: SetupIo): Promise<StepResult> {
  let asked = 0;
  const ask: Ask = {
    interactive: io.ask.interactive,
    choose: (q, options, dflt) => (asked++, io.ask.choose(q, options, dflt)),
    yesNo: (q, dflt) => (asked++, io.ask.yesNo(q, dflt)),
    text: (q, dflt, check) => (asked++, io.ask.text(q, dflt, check)),
  };
  const r = await step.run(s, { ...io, ask });
  if (r.ok && asked === 0) throw new Error(`setup step "${step.name}" asked no question`);
  io.print(`   ${r.ok ? "✓" : "✗"} ${r.line}`);
  return r;
}

/** A request `setup.step` refuses (400): an unknown or secret step, or an answer its question does not take. */
export class SetupRefusal extends Error {}

/**
 * An `Ask` that answers each of `questions` from `answers` by its id, and with the default the step gives for one
 * with no answer. Nothing reads a terminal (`interactive` false). Refuses at once an answer to no declared question,
 * a yes/no answer that is not `yes` or `no`, a choice outside its options and a text answer its check refuses; a
 * question the step asks that it did not declare throws when asked.
 */
export function replayAsk(questions: readonly SetupQuestion[], answers: SetupAnswers): Ask {
  for (const [id, a] of Object.entries(answers)) {
    const q = questions.find((x) => x.id === id);
    if (!q) throw new SetupRefusal(`no question "${id}" in this step`);
    if (typeof a !== "string") throw new SetupRefusal(`${id}: the answer is not text`);
    if (q.kind === "yesNo" && a !== "yes" && a !== "no") throw new SetupRefusal(`${id}: answer yes or no`);
    if (q.kind === "choose" && !(q.options ?? []).includes(a)) throw new SetupRefusal(`${id}: answer one of ${(q.options ?? []).join(", ")}`);
    const refused = q.kind === "text" ? (q.check?.(a.trim()) ?? null) : null;
    if (refused !== null) throw new SetupRefusal(`${id}: ${refused}`);
  }
  const answerOf = (asked: string): { q: SetupQuestion; a: string | undefined } => {
    const q = questions.find((x) => x.prompt === asked.trim());
    if (!q) throw new Error(`the step asked an undeclared question: ${asked.trim()}`);
    return { q, a: answers[q.id] };
  };
  return {
    interactive: false,
    async choose(question, options, dflt) {
      const { q, a } = answerOf(question);
      if (a === undefined) return dflt;
      const found = options.find((o) => o === a);
      if (found === undefined) throw new Error(`${q.id}: answer one of ${options.join(", ")}`);
      return found;
    },
    async yesNo(question, dflt) {
      const { q, a } = answerOf(question);
      if (a === undefined) return dflt;
      if (a !== "yes" && a !== "no") throw new Error(`${q.id}: answer yes or no`);
      return a === "yes";
    },
    async text(question, dflt, check) {
      const { q, a } = answerOf(question);
      if (a === undefined) return dflt;
      const refused = check?.(a.trim()) ?? null;
      if (refused !== null) throw new Error(`${q.id}: ${refused}`);
      return a.trim();
    },
  };
}

/**
 * Asks `questions` through `ask`, each indented as a step line, with the current default (`defaults`, else the
 * declared one); a question whose `when` does not hold is skipped. The typed answers, by id. Under `--yes`
 * (`ask.interactive` false) each question still prints with its default, and the answers are empty: every question
 * then takes the default the step gives.
 */
export async function askQuestions(questions: readonly SetupQuestion[], defaults: SetupAnswers, ask: Ask): Promise<SetupAnswers> {
  const answers: Record<string, string> = {};
  const shown: Record<string, string> = {};
  for (const q of questions) {
    if (q.when && shown[q.when.id] !== q.when.is) continue;
    const dflt = defaults[q.id] ?? q.default;
    const prompt = `   ${q.prompt}`;
    const a =
      q.kind === "yesNo" ? yesNoText(await ask.yesNo(prompt, dflt === "yes"))
      : q.kind === "choose" ? await ask.choose(prompt, q.options ?? [], dflt)
      : await ask.text(prompt, dflt, q.check);
    shown[q.id] = a;
    if (ask.interactive) answers[q.id] = a;
  }
  return answers;
}
