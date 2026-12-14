// Finds the configured secrets' exact values in text, also when the text holds them encoded (base64, URL, hex, JSON or
// HTML escapes, reversed), in another case, or broken over lines or quotes. It runs behind the SecretStore boundary
// (G1, G5): the scanner gives it the values, and it answers positions only, never a value. `spans` also finds a piece
// of a value that some other code cut (a log message cut at 300 characters), which `has` leaves out.

import { type Span, changes } from "../../shared/redaction.js";

/** A shorter value is not looked for: it would match ordinary text. */
const MIN_KNOWN_LENGTH = 8;
/** What may sit inside a value that was quoted, escaped, concatenated or wrapped: removed from the text and the value alike. */
const JOINTS = String.raw`(?:\\[nrt]|[\s"'\x60\\+,])+`;
const JOINTS_ALL = new RegExp(JOINTS, "g");
/** A run of a value long enough to be looked for in part. */
const RUN = /[A-Za-z0-9]{12,}/g;
/** The characters a token is made of: a cut piece is removed with the whole token around it. */
const TOKEN_CHAR = /[A-Za-z0-9_\-+/=.%~]/;

/** Lower case, keeping every position (toLowerCase makes some letters longer). */
function lower(s: string): string {
  const l = s.toLowerCase();
  return l.length === s.length ? l : s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
}
const plain = (s: string): string => lower(s.replace(JOINTS_ALL, ""));

/** The position in `text` of each character of plain(text). */
function positions(text: string): number[] {
  const at: number[] = [];
  let from = 0;
  for (const m of text.matchAll(JOINTS_ALL)) {
    for (let i = from; i < m.index; i++) at.push(i);
    from = m.index + m[0].length;
  }
  for (let i = from; i < text.length; i++) at.push(i);
  return at;
}

/** `bytes` as base64 at each of the three alignments it can have inside a longer encoded text, without the characters its neighbours change. */
function base64Forms(bytes: Buffer): string[] {
  return [0, 1, 2].map((pad) => {
    const b64 = Buffer.concat([Buffer.alloc(pad), bytes]).toString("base64").replace(/=+$/, "");
    return b64.slice(pad === 0 ? 0 : pad + 1, (pad + bytes.length) % 3 === 0 ? undefined : -1);
  });
}

/** The ways a value is commonly written. */
function formsOf(value: string): string[] {
  const bytes = Buffer.from(value, "utf8"), wellFormed = bytes.toString("utf8");
  const b64 = base64Forms(bytes);
  const unicode = value.replace(/[&<>'"]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
  const html = value.replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[c]!);
  return [
    value, JSON.stringify(value).slice(1, -1), unicode, html, encodeURI(wellFormed), encodeURIComponent(wellFormed), bytes.toString("hex"), [...value].reverse().join(""),
    ...b64, ...b64.map((s) => s.replaceAll("+", "-").replaceAll("/", "_")),
  ];
}

/** The values to look for: each secret, and the password of one that is a URL. */
function withParts(values: readonly string[]): string[] {
  const out = new Set(values);
  for (const v of values) {
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/:@]*:(.+)@/i.exec(v)?.[1];
    if (password === undefined) continue;
    out.add(password);
    try {
      out.add(decodeURIComponent(password));
    } catch { /* not URL-encoded: the password as written is looked for */ }
  }
  return [...out].filter((v) => v.length >= MIN_KNOWN_LENGTH);
}

/**
 * A random run of a value, found when at least half of it is there. Half, so that nobody can learn a value one letter
 * at a time by seeing which guess is removed: the first answer needs half of it right. Only runs of letters and digits
 * count: a vendor's public prefix (`sk-ant-api03-`) and a URL's host are not in one.
 */
interface Run { text: string; least: number; chunk: number; random: boolean }

export class KnownSecrets {
  /** Looked for in the text as it is. */
  private readonly exact: readonly string[];
  /** Looked for in plain(text): each value as written, then its other forms. */
  private readonly forms: readonly string[];
  private readonly written: ReadonlySet<string>;
  private readonly runs: readonly Run[];

  constructor(secrets: readonly string[]) {
    const values = withParts(secrets);
    this.exact = values;
    // A value with no letter (an app ID) is looked for as written only: its other forms would match ordinary numbers.
    const lettered = values.filter((v) => /\p{L}/u.test(v));
    this.forms = [...new Set(lettered.flatMap(formsOf).map(plain))].filter((f) => f.length >= MIN_KNOWN_LENGTH);
    this.written = new Set(lettered.map(plain));
    this.runs = lettered.flatMap((v) => v.match(RUN) ?? []).filter((r) => /[0-9]/.test(r) && /[A-Za-z]/.test(r)).map((r) => {
      const least = Math.max(MIN_KNOWN_LENGTH, Math.ceil(r.length / 2));
      return { text: lower(r), least, chunk: Math.floor((least + 1) / 2), random: r.length >= 20 && changes(r) >= 0.3 };
    });
  }

  /** Whether the text holds a whole value, in any of its forms. */
  has(text: string): boolean {
    if (this.exact.some((v) => text.includes(v))) return true;
    if (this.forms.length === 0) return false;
    const p = plain(text);
    return this.forms.some((f) => p.includes(f));
  }

  /** Where the text holds a value, in any of its forms, or half or more of a random run of one. */
  spans(text: string): Span[] {
    const out: Span[] = [];
    for (const v of this.exact) for (let i = text.indexOf(v); i >= 0; i = text.indexOf(v, i + v.length)) out.push([i, i + v.length]);
    if (this.forms.length === 0) return out;
    const p = plain(text);
    let at: number[] | null = null;
    const add = (from: number, to: number, whole: boolean) => {
      at ??= positions(text);
      let a = at[from]!, b = at[to - 1]! + 1;
      if (!whole) {
        while (a > 0 && TOKEN_CHAR.test(text[a - 1]!)) a--;
        while (b < text.length && TOKEN_CHAR.test(text[b]!)) b++;
      }
      out.push([a, b]);
    };
    for (const f of this.forms) for (let i = p.indexOf(f); i >= 0; i = p.indexOf(f, i + f.length)) add(i, i + f.length, this.written.has(f)); // an encoded one goes with the characters its neighbours share with it
    for (const r of this.runs) {
      // Any piece of `least` characters holds one whole chunk that starts at a multiple of the chunk's length.
      for (let c = 0; c + r.chunk <= r.text.length; c += r.chunk) {
        const chunk = r.text.slice(c, c + r.chunk);
        for (let i = p.indexOf(chunk); i >= 0; i = p.indexOf(chunk, i + 1)) {
          let a = 0, b = r.chunk;
          while (c - a > 0 && i - a > 0 && p[i - a - 1] === r.text[c - a - 1]) a++;
          while (c + b < r.text.length && p[i + b] === r.text[c + b]) b++;
          const piece = p.slice(i - a, i + b);
          if (piece.length >= r.least && (r.random || (/[0-9]/.test(piece) && /[a-z]/.test(piece)))) add(i - a, i + b, false);
        }
      }
    }
    return out;
  }
}
