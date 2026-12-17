// A schedule as one flat YAML block (design 08-schedules-manage): one `key: value` line per stored field, scalars only
// (strings, numbers, true, false, null), no nested values or lists. The reader is hand-written and only parses: whether
// the fields make a valid schedule is what createSchedule (schedule.ts) checks, so no check is copied here.
// `skip_when_busy` is ScheduleFields.missed: true is skip, false is catch_up.

import type { ScheduleFields } from "./schedule.js";

const TEXT_KEYS = ["title", "cadence", "spec", "zone", "action", "body", "instruction", "url"] as const;
const CAP_KEYS = ["run_cap_usd", "daily_cap_usd"] as const;
/** The block's keys, in the order it is written. */
export const SCHEDULE_YAML_KEYS: readonly string[] = [...TEXT_KEYS, "skip_when_busy", "token_cap", ...CAP_KEYS];

/** A string written bare only when the reader reads it back as the same string. */
const PLAIN = /^[A-Za-z0-9_./@][^:#"'\n\\]*$/;
const SCALAR_WORD = /^(true|false|null|-?\d+(\.\d+)?)$/;
const quote = (s: string): string => (PLAIN.test(s) && !SCALAR_WORD.test(s) && s === s.trim() && !s.includes(" #") ? s : JSON.stringify(s));

/** The block for `f`: the stored fields it holds, one `key: value` line each. */
export function scheduleYaml(f: ScheduleFields): string {
  const lines: string[] = [];
  const put = (key: string, v: string | number | boolean | null | undefined): void => {
    if (v !== undefined) lines.push(`${key}: ${typeof v === "string" ? quote(v) : String(v)}`);
  };
  for (const k of TEXT_KEYS) put(k, f[k]);
  put("skip_when_busy", f.missed === undefined ? undefined : f.missed === "skip");
  put("token_cap", f.token_cap);
  for (const k of CAP_KEYS) put(k, f[k]);
  return lines.join("\n");
}

type Scalar = string | number | boolean | null;

function scalar(raw: string): Scalar | { problem: string } {
  const v = raw.trim();
  if (v === "") return null;
  if (v.startsWith('"')) {
    try {
      const s: unknown = JSON.parse(v);
      if (typeof s === "string") return s;
    } catch { /* a bad quote is refused below */ }
    return { problem: `the text ${v} is not a closed double-quoted string` };
  }
  if (v.startsWith("'")) return v.length >= 2 && v.endsWith("'") ? v.slice(1, -1).replaceAll("''", "'") : { problem: `the text ${v} is not a closed quoted string` };
  if (/^[[{|>&*!-]\s|^[[{|>&*!]/.test(v)) return { problem: "only plain values are read: no lists or nested values" };
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

export type ScheduleYamlRead = { ok: true; fields: ScheduleFields; /** The keys as the schedules.add input takes them. */ input: Record<string, Scalar> } | { ok: false; reason: string };

/** Reads one block into the fields `schedule add` takes. Refuses a nested value, a list, a duplicate or unknown key, and a value of the wrong kind; it does not judge the schedule. */
export function readScheduleYaml(text: string): ScheduleYamlRead {
  const input: Record<string, Scalar> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const m = /^([A-Za-z_]+):(?:\s+(.*))?$/.exec(line);
    if (!m) return { ok: false, reason: /^\s/.test(line) || line.trimStart().startsWith("-") ? "only flat `key: value` lines are read: no nested values or lists" : `"${line.trim().slice(0, 40)}" is not a \`key: value\` line` };
    const key = m[1]!;
    if (!SCHEDULE_YAML_KEYS.includes(key)) return { ok: false, reason: `unknown key ${key}: one of ${SCHEDULE_YAML_KEYS.join(", ")}` };
    if (Object.hasOwn(input, key)) return { ok: false, reason: `the key ${key} is given twice` };
    const v = scalar(m[2] ?? "");
    if (typeof v === "object" && v !== null) return { ok: false, reason: `${key}: ${v.problem}` };
    input[key] = v;
  }
  const fields: ScheduleFields = {};
  for (const [key, v] of Object.entries(input)) {
    if ((TEXT_KEYS as readonly string[]).includes(key)) {
      if (v === null) { delete input[key]; continue; }
      if (typeof v !== "string") return { ok: false, reason: `${key} is text: put it in double quotes` };
      fields[key as (typeof TEXT_KEYS)[number]] = v;
    } else if (key === "skip_when_busy") {
      if (typeof v !== "boolean") return { ok: false, reason: "skip_when_busy is true or false" };
      fields.missed = v ? "skip" : "catch_up";
    } else if (key === "token_cap") {
      if (typeof v !== "number") return { ok: false, reason: "token_cap is a number" };
      fields.token_cap = v;
    } else {
      if (v !== null && typeof v !== "number") return { ok: false, reason: `${key} is a number, or null for none` };
      fields[key as (typeof CAP_KEYS)[number]] = v;
    }
  }
  return Object.keys(input).length === 0 ? { ok: false, reason: "the block holds no schedule field" } : { ok: true, fields, input };
}

/** The YAML blocks in a message: its fenced code blocks that start with a schedule key, else the whole text when it starts with one. */
export function scheduleBlocks(text: string): string[] {
  const starts = (s: string): boolean => new RegExp(`^\\s*(${SCHEDULE_YAML_KEYS.join("|")}):`).test(s);
  const fenced = [...text.matchAll(/```[A-Za-z]*\n([\s\S]*?)```/g)].map((m) => m[1]!).filter(starts);
  return fenced.length > 0 ? fenced : starts(text) ? [text] : [];
}
