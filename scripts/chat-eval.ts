// `npm run eval:chat` (design 04-chat-agent): runs the chat's eval suite against this checkout. It reads
// tests/chat-eval/owner-questions.json, sends each question through chatTurn in a new session on a throwaway store,
// with the four feature-map tools and the Ask model (settings.ask.llm: the configured Model plugin, as chat.send
// uses), and has the judge (the same LLMProvider, model_class "standard") grade each reply against its
// judged_answer (src/core/chat-eval.ts). The file's multi-turn `sessions` run once each, a simulated owner on the cheap model writing the follow-ups and Edits, one judge verdict per session; they print after the questions and count toward no bar. `--replays <1-10>` (default 1) runs each question that many times; a question
// passes when more than half its replays pass. It prints one line per question (passes over replays, tokens) and the
// passed count with the total tokens, and exits 1 below CHAT_EVAL_PASS_BAR, 0 at it or more. `--json <file>` saves
// the report; `--compare <base.json>` prints each question's base and head pass rate and exits 1 when one fell by more
// than `--margin` (default 0.05). A bad flag prints the usage line and exits 1 before any model call. Model calls go
// only through the LLMProvider plugin; this file holds no credential. Kept out of `npm test` (heavy tests run on a schedule): the controller's chat-eval unit runs it daily.
// Started by scripts/chat-eval.mjs, which lets Node load the TypeScript sources.

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CHAT_EVAL_QUESTIONS, CHAT_EVAL_USAGE, type ChatEvalDeps, chatEvalExitCode, chatEvalJson, chatEvalLines, compareChatEval, parseChatEvalArgs, parseChatEvalQuestions,
  parseChatEvalReport, parseChatEvalSessions, runChatEval,
} from "../src/core/chat-eval.js";

/** What the run needs: the eval's deps and the questions file's text. */
interface ChatEvalWiring { deps: ChatEvalDeps; questions: string }

/** The configured Model plugin, egress scanner and Clock, the API registry's feature map, and the checked-in questions. */
async function wireFromConfig(root = process.cwd()): Promise<ChatEvalWiring> {
  const [{ loadConfig }, { Plugins }, { readFeatureMap }, { REGISTRY }] = await Promise.all([
    import("../src/load-config.js"), import("../src/plugin-set.js"), import("../src/api/feature-map.js"), import("../src/api/index.js"),
  ]);
  const p = new Plugins(await loadConfig(root));
  const secrets = await p.secrets();
  const llm = await p.llm(secrets);
  const deps: ChatEvalDeps = {
    llm, judge: llm, read: (path) => readFeatureMap(REGISTRY, path), scanner: await p.scanner(secrets), clock: await p.clock(), newId: randomUUID,
  };
  return { deps, questions: await readFile(join(root, CHAT_EVAL_QUESTIONS), "utf8") };
}

/**
 * Runs the suite with the flags in `argv` (scripts/chat-eval.mjs passes the command line; none: one replay), prints
 * its lines, and answers the exit code: 1 on a bad flag or base report (before any model call), below the pass bar,
 * or on a compare drop beyond the margin; else 0.
 */
export async function main(wire: () => Promise<ChatEvalWiring> = wireFromConfig, print: (line: string) => void = console.log, argv: readonly string[] = []): Promise<number> {
  const args = parseChatEvalArgs(argv);
  if ("error" in args) {
    print(`chat eval: ${args.error}`);
    print(CHAT_EVAL_USAGE);
    return 1;
  }
  let base: ReturnType<typeof parseChatEvalReport> | undefined;
  if (args.compare !== undefined) {
    try {
      base = parseChatEvalReport(await readFile(args.compare, "utf8"));
    } catch (e) {
      print(`chat eval: cannot read the base report ${args.compare}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  const { deps, questions } = await wire();
  const report = await runChatEval(deps, parseChatEvalQuestions(questions), args.replays, parseChatEvalSessions(questions));
  for (const line of chatEvalLines(report)) print(line);
  if (args.json !== undefined) await writeFile(args.json, `${JSON.stringify(chatEvalJson(report), null, 2)}\n`);
  const code = chatEvalExitCode(report.passed);
  if (base === undefined) return code;
  const compare = compareChatEval(base, report, args.margin);
  for (const line of compare.lines) print(line);
  return compare.ok ? code : 1;
}
