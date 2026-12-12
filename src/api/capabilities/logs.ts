// The process logs (design 04-chat-agent, 09-api-registry): logs.tail answers the last lines of one of the state
// folder's log files (state/logs/<source>.log, which every ConsoleLogger of the controller process appends to). Every
// line is a string in the output schema, so the registry's serve runs the Withholder over each one before it leaves:
// secrets are removed from the whole tail first (src/core/secret-guard.ts). The chat (call_feature), the dashboard and `factory logs tail` read the same capability. Read only: nothing here
// writes, rotates or removes a log. Code outside src/api/ is imported inside the run, so scripts/gen-api.mjs never loads it.

import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The state folder's log folder (compose.ts buildUiParts). Absent: logs.tail answers 404. */
    logs?: { dir: string };
  }
}

/** The log files, as console-logger.ts LOG_SOURCES names them (tests/api-logs.test.ts checks they match). */
const SOURCES = ["controller", "worker", "loop"] as const;
/** The lines logs.tail answers when the call names none. */
const LOGS_TAIL_DEFAULT_LINES = 100;
/** The most lines one logs.tail answers; a larger `lines` is cut to it. */
export const LOGS_TAIL_MAX_LINES = 1_000;
/** The most bytes of a log one logs.tail reads from its end, so a long line cannot make a huge answer. */
const TAIL_BYTES = 512 * 1024;

export const LOGS: readonly Declared[] = [
  declare({
    id: "logs.tail", area: "logs", permission: "read", method: "GET", path: "/api/v1/logs/tail",
    description: `The last lines of one process log of the state folder: controller, worker or loop (every other component: outbound, schedules, the forge…). `
      + `Each line is one JSON log event as written, with secrets removed. lines: how many, default ${LOGS_TAIL_DEFAULT_LINES}, at most ${LOGS_TAIL_MAX_LINES}; `
      + `truncated says older lines were left out. A log that does not exist yet answers no lines.`,
    input: object({ source: string(), lines: optional(integer()) }),
    output: object({ source: oneOf(SOURCES), lines: array(string()), truncated: boolean() }),
    run: async (c, i) => {
      const dir = c.d.settings?.logs?.dir;
      if (dir === undefined) return refuse(404, "Not found.");
      const source = SOURCES.find((s) => s === i.source);
      if (source === undefined) return refuse(400, `No log ${JSON.stringify(i.source)}; the logs are ${SOURCES.join(", ")}.`);
      if (i.lines !== undefined && i.lines < 1) return refuse(400, "lines must be 1 or more.");
      const want = Math.min(i.lines ?? LOGS_TAIL_DEFAULT_LINES, LOGS_TAIL_MAX_LINES);
      const { readLogTail } = await import("../../impl/log/console-logger.js");
      const tail = await readLogTail(dir, source, TAIL_BYTES);
      // The whole tail loses its secrets before it is split or cut, so one written over several lines is found too.
      const { redactText } = await import("../../core/secret-guard.js");
      const all = (await redactText(c.d.scanner, tail?.text ?? "")).split("\n").filter((l) => l !== "");
      return { source, lines: all.slice(-want), truncated: all.length > want || (tail?.cut ?? false) };
    },
  }),
];
