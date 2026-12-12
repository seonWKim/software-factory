// Finds text that looks like a secret nobody told the factory about (design 08-contexts): known token formats, private
// keys, a password in a URL, a value beside a name such as `password` or `api_key`, and long random runs. Used where
// the text goes on without it (secret-guard.ts), never to fail a run: a wrong guess costs a word of an answer. What
// has no format, no telling name and no random look is not found (the design file says so).

/** A part of a text, by its first character and the one after its last. */
export type Span = readonly [from: number, to: number];

/** What stands in the place of removed text: always the same, whatever was removed. */
export const REDACTED = "[redacted]";

/** How often a run changes between capitals, small letters and digits, per character: random text does it all the time, words hardly ever. */
export function changes(run: string): number {
  const kind = (c: string) => (c >= "0" && c <= "9" ? 0 : c >= "a" && c <= "z" ? 1 : 2);
  let n = 0;
  for (let i = 1; i < run.length; i++) if (kind(run[i]!) !== kind(run[i - 1]!)) n++;
  return n / run.length;
}

const TOKENS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, /\b(?:sk|rk|pk|whsec)_(?:live|test)?_?[A-Za-z0-9]{16,}/g, /\bnpm_[A-Za-z0-9]{30,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\bya29\.[0-9A-Za-z_-]{20,}/g, /\bGOCSPX-[0-9A-Za-z_-]{20,}/g, /\b1\/\/0[0-9A-Za-z_-]{20,}/g,
  /\bx(?:ox[a-z]|app)-[A-Za-z0-9-]{10,}/g, /\bhooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]+/g, /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g, /sf-canary-[a-z0-9]{8,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
];
/** A private key whose start was cut off: the lines before its END. */
const KEY_TAIL = /(?:[A-Za-z0-9+/=]{4,100}(?:\s|\\n|\\r)+){1,200}-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

const NAME = String.raw`(?:password|passwd|passphrase|passcode|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|encryption[_-]?key|signing[_-]?key|credential|authorization|auth[_-]?key|csrf|session[_-]?id)[A-Za-z0-9_-]{0,30}`;
/** Each with the value as its last group. `say`: whether the value counts, when the name alone does not settle it. */
const NAMED: readonly { re: RegExp; say?: (v: string) => boolean }[] = [
  // password: "…", "api_key": "…", TOKEN='…', and the same with its quotes escaped in a JSON string.
  { re: new RegExp(String.raw`${NAME}(?:\\*["'\x60])?\s*(?:=>|[:=])\s*(\\*["'\x60])((?:(?!\1)[^\n]){4,400}?)\1`, "gi"), say: (v) => !/\s/.test(v) || mixed(v) },
  // TOKEN=…, password: …, with no quotes: a value with letters and digits, or the whole line of a settings file.
  { re: new RegExp(String.raw`${NAME}(?:\\*["'\x60])?\s*(?:=>|[:=])\s*([^\s"'\x60,;(){}<>\\]{6,})`, "gi"), say: mixed },
  { re: new RegExp(String.raw`^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|PASS|SECRET|TOKEN|KEY|CREDENTIALS?|DSN)[A-Z0-9_]*[ \t]*=[ \t]*([^\s"'].*)$`, "gm") },
  { re: new RegExp(String.raw`^[ \t-]*[A-Za-z0-9_.-]{0,60}${NAME}[ \t]*:[ \t]*([^\s"',;(){}\[\]<>|&]{6,})[ \t]*$`, "gim"), say: (v) => !TYPE_WORD.test(v) },
  // --password …, "--token","…", and `password …` of a .netrc.
  { re: new RegExp(String.raw`--[a-z-]{0,40}(?:password|passwd|secret|token|key)(?:[\s=]|\\*["'],?\s*)+\\*["']?([^\s"'\\<$\[][^\s"'\\]{3,})`, "gi"), say: (v) => !v.startsWith("--") },
  { re: /\b(?:password|passwd)[ \t]+([^\s"'`]{6,})/gi, say: mixed },
  { re: /\b(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi, say: (v) => mixed(v) || changes(v) >= 0.3 },
  { re: /\bcookie(?:\\*["'`])?\s*[:=]\s*(?:\\*["'`])?([^"'`\n]{1,60}=[^"'`\n]{4,})/gi },
  // A URL's password, its secret parameters and its private path parts.
  { re: /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s/:@"'`<>]{0,200}:([^\s"'`<>]{1,400})@/gi },
  { re: /[?&#](?:[a-z0-9_-]{0,30}(?:token|secret|password|signature|api_?key)|key|sig|code|auth|session|sid|jwt|otp)=([^&\s"'`<>#]{6,})/gi, say: (v) => v.length >= 16 || mixed(v) },
  { re: /\bhttps?:\/\/[^\s"'`<>]*?\/private-([A-Za-z0-9]{8,})/gi },
];
const URL_PATH = /\bhttps?:\/\/[^\s"'`<>?#]+/gi;
/** A random part of a URL's path, also in hex, that no version control address explains. */
const PATH_PART = /(?<!\/(?:commit|commits|tree|blob|raw|compare)\/)(?<=\/)[A-Za-z0-9_-]{20,}/g;
const TYPE_WORD = /^(?:string|number|boolean|unknown|undefined|required|optional|integer|object|true|false|none|null)\??$/i;
/** A variable's name: says where a secret is, not what it is. */
const VARIABLE = /^(?:\$\{?)?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\}?$/;

function mixed(v: string): boolean {
  return /[0-9]/.test(v) && /[A-Za-z]/.test(v);
}

/** A long run of capitals, small letters and digits with no order: not an identifier, a path, a UUID or a commit. */
const RANDOM: readonly RegExp[] = [/[A-Za-z0-9+_=-]{28,}/g, /[A-Za-z0-9+/=]{40,}/g];
const random = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && (run.match(/[0-9]/g)?.length ?? 0) >= 2 && changes(run.replace(/[+/_=-]/g, "")) >= 0.38;

/** Where the text holds something that looks like a secret. */
function shapedSpans(text: string): Span[] {
  const out: Span[] = [];
  const all = (re: RegExp) => { for (const m of text.matchAll(re)) out.push([m.index, m.index + m[0].length]); };
  for (const re of TOKENS) all(re);
  if (text.includes("PRIVATE KEY") && text.includes("-----END ")) all(KEY_TAIL);
  for (const { re, say } of NAMED) {
    for (const m of text.matchAll(re)) {
      const value = m.at(-1)!;
      if (VARIABLE.test(value) || (say !== undefined && !say(value))) continue;
      const from = m.index + m[0].lastIndexOf(value);
      out.push([from, from + value.length]);
    }
  }
  for (const m of text.matchAll(URL_PATH)) {
    for (const p of m[0].matchAll(PATH_PART)) if (mixed(p[0]) && changes(p[0]) >= 0.25) out.push([m.index + p.index, m.index + p.index + p[0].length]);
  }
  for (const re of RANDOM) for (const m of text.matchAll(re)) if (random(m[0])) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** `text` with every span replaced by REDACTED. The line breaks stay, so a line number after a removed key is still right. */
function without(text: string, found: readonly Span[]): string {
  const spans = [...found].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "", at = 0;
  for (let i = 0; i < spans.length; ) {
    const from = spans[i]![0];
    let to = spans[i]![1];
    for (i++; i < spans.length && spans[i]![0] <= to; i++) to = Math.max(to, spans[i]![1]);
    out += text.slice(at, from) + REDACTED + "\n".repeat(text.slice(from, to).split("\n").length - 1);
    at = to;
  }
  return out + text.slice(at);
}

/** `text` without whatever looks like a secret. */
export const withoutShapes = (text: string): string => without(text, shapedSpans(text));
