// Fields a structured answer swallowed into the string before them (design 04-triage, 2026-12-05). The model closes
// one field as markup and opens the next as a parameter tag, so the runner hands back `problem` ending
// `…</problem>\n<parameter name="decisions">[…]` and no `decisions` key. All three triage runs refused for markup
// after 2026-12-05 05:45Z had exactly this shape, and each leaked value was valid JSON.

import { isRecord } from "./is-record.js";

/** The field's closing tag, then the first leaked parameter's opening tag. */
const LEAK_START = /<\/([a-z_]+)>\s*<parameter name="([a-z_]+)">/;
/** The boundary between two leaked parameters: an optional closing tag, then the next opening tag. */
const NEXT_PARAMETER = /\s*(?:<\/parameter>\s*)?<parameter name="([a-z_]+)">/;

/** A leaked value as the model wrote it: JSON when it parses (a list, a number), else the text. */
function valueOf(raw: string): unknown {
  const text = raw.replace(/\s*<\/parameter>\s*$/, "").trim();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The answer with each leaked field moved back to its own key. A string field `f` is cut at `</f>` only when the
 * parameter tags after it name `keys` (the schema's fields) that the answer lacks, each once; the field keeps the text
 * before the cut. Anything else is left as it is, for the markup check to refuse. Never mutates `answer`.
 */
export function recoverLeakedFields(answer: unknown, keys: readonly string[]): unknown {
  if (!isRecord(answer)) return answer;
  let out: Record<string, unknown> = answer;
  for (const [field, value] of Object.entries(answer)) {
    if (typeof value !== "string") continue;
    const start = LEAK_START.exec(value);
    if (!start || start[1] !== field) continue;
    const parts = value.slice(start.index + start[0].length).split(NEXT_PARAMETER);
    const leaked: [string, string][] = [[start[2]!, parts[0]!]];
    for (let i = 1; i + 1 < parts.length; i += 2) leaked.push([parts[i]!, parts[i + 1]!]);
    const names = leaked.map(([name]) => name);
    const fits = names.every((n) => keys.includes(n) && !(n in out)) && new Set(names).size === names.length;
    if (!fits) continue;
    out = { ...out, [field]: value.slice(0, start.index).trimEnd(), ...Object.fromEntries(leaked.map(([n, raw]) => [n, valueOf(raw)])) };
  }
  return out;
}
