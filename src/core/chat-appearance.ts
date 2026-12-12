// The chat's appearance_set (design 04-chat-agent, 08-settings): "use Nord", "go dark" or "turn on see-through" from
// the chat sets the owner's stored appearance through appearance.write, the capability the dashboard calls. It is the
// write `appearance set` through authorizeWrite as the owner's user ID: held in ask_all and ask_irreversible (it has
// no command table entry) and run in full through an injected setter, which chat.send binds to the registry's
// callWrite of appearance.write as the owner (core/ cannot import the registry). The held write's words are
// `--mode <m>`, `--theme <t>` and `--see-through <true|false>`, each only when given; appearanceOfWords reads them back.

import type { EgressScanner } from "../shared/egress-scanner.js";
import { APPEARANCE_MODES, type Appearance, THEMES } from "../shared/settings-keys.js";
import type { UserId } from "../shared/types.js";
import { CHAT_APPEARANCE, authorizeWrite } from "./authorize.js";
import type { ChatGateStore, ChatWriteTool } from "./chat-agent-tools.js";
import { isRecord } from "../shared/is-record.js";

/** appearance_set's input, as appearance.write takes it: any of the three fields. */
export type AppearanceInput = Partial<Appearance>;

/** The appearance write appearance_set runs, injected: `owner` is the gate's actor, `set` runs appearance.write as them. */
export interface AppearanceSetter {
  owner: UserId;
  set(input: AppearanceInput): Promise<{ status: number; value: unknown }>;
}

/** The held write's words for `input`, in field order. */
const wordsOf = (i: AppearanceInput): string[] => [
  ...(i.mode !== undefined ? ["--mode", i.mode] : []), ...(i.theme !== undefined ? ["--theme", i.theme] : []),
  ...(i.see_through !== undefined ? ["--see-through", String(i.see_through)] : []),
];

/** The input back from a held write's words (the confirm runs it through appearance.write, which checks each value). */
export function appearanceOfWords(words: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let n = 0; n < words.length; n += 2) {
    const [flag, value] = [words[n], words[n + 1]];
    if (flag === "--mode") out.mode = value;
    else if (flag === "--theme") out.theme = value;
    else if (flag === "--see-through") out.see_through = value === "true" ? true : value === "false" ? false : value;
  }
  return out;
}

/** The arguments as an AppearanceInput, or the reason they are not one. */
function inputOf(args: unknown): AppearanceInput | string {
  const a = isRecord(args) ? args : {};
  const out: AppearanceInput = {};
  if (a.mode !== undefined) {
    if (!(APPEARANCE_MODES as readonly unknown[]).includes(a.mode)) return `mode must be one of ${APPEARANCE_MODES.join(", ")}`;
    out.mode = a.mode as Appearance["mode"];
  }
  if (a.theme !== undefined) {
    if (!(THEMES as readonly unknown[]).includes(a.theme)) return `theme must be one of ${THEMES.join(", ")}`;
    out.theme = a.theme as Appearance["theme"];
  }
  if (a.see_through !== undefined) {
    if (typeof a.see_through !== "boolean") return "see_through must be true or false";
    out.see_through = a.see_through;
  }
  return Object.keys(out).length > 0 ? out : "name at least one of mode, theme and see_through";
}

/** appearance_set for the turn `turn_id`, keyed `ap_<turn_id>_<n>` for its nth call. */
export function appearanceSetTool(d: { store: ChatGateStore; scanner: Pick<EgressScanner, "scan"> }, s: AppearanceSetter, turn_id: string): ChatWriteTool {
  let calls = 0;
  return {
    descriptor: {
      name: CHAT_APPEARANCE.tool,
      read_only: false,
      description: "Sets the dashboard's appearance for every browser, as the owner, under the permission mode (it may be held for the owner's confirm): "
        + "mode (system, light or dark), theme (gongbang, nord, rose-pine, gruvbox, high-contrast or color-blind-safe) and see_through; a field left out keeps its value.",
      input_schema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: [...APPEARANCE_MODES], description: "Light or dark; system follows the computer's setting." },
          theme: { type: "string", enum: [...THEMES], description: "The colour theme: \"use Nord\" is nord, \"Rosé Pine\" rose-pine." },
          see_through: { type: "boolean", description: "See-through panels on or off." },
        },
        additionalProperties: false,
      },
    },
    async call(args) {
      const input = inputOf(args);
      if (typeof input === "string") return { ok: false, error_code: "bad_args", message: input };
      calls += 1;
      const gate = await authorizeWrite(d, {
        command: CHAT_APPEARANCE.command, args: wordsOf(input), actor: s.owner, origin: "agent", in_chat_turn: true, chat_tool: CHAT_APPEARANCE.tool, key: `ap_${turn_id}_${calls}`,
      });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", held_write: gate.id, mode: gate.mode, message: gate.reply, summary: Object.entries(input).map(([k, v]) => `${k.replace("_", " ")} ${String(v)}`).join(", ") } };
      const r = await s.set(input);
      if (r.status !== 200) {
        const error = isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `appearance.write answered ${r.status}`;
        return { ok: false, error_code: "refused", message: error };
      }
      return { ok: true, content: { outcome: "set", appearance: r.value } };
    },
  };
}
