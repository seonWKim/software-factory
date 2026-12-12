// Taking parts out of a text: what the egress scanner's redact (src/impl/egress) and the chat's secret shapes
// (src/core/secret-shapes.ts) share. Pure code; it knows no secret.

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

/** `text` with every span replaced by REDACTED. The line breaks stay, so a line number after a removed key is still right. */
export function without(text: string, found: readonly Span[]): string {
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
