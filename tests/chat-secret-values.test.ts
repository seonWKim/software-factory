// A configured secret is removed from what the chat reads by its value (design 08-contexts, src/impl/egress/known-secrets.ts):
// encoded, escaped, split or cut, and nothing in an answer confirms a guess of it. Planted values only, built from
// parts, given to the scanner as a SecretStore would give them.

import { describe, expect, it } from "vitest";
import { type ContextReader, contextTools } from "../src/core/contexts.js";
import { redactText } from "../src/core/secret-guard.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";

const GITHUB = `ghp_${"aB3dE5fG7h".repeat(4)}`;
/** The factory's own configured secrets, as a SecretStore would give them to the scanner: no pattern knows the first three. */
const OWN = { token: ["Qz8", "wEr5TyU", "2iOp9AsD", "4fGh7JkL", "1zXc"].join(""), odd: 'p&ss "w0rd"/\\x<9>', url: `mysql://app:${["Kd7", "#s9/Lq2"].join("")}@db/x`, short: "abc" };
const KNOWN = new PatternEgressScanner(async () => Object.values(OWN));
const b64 = (s: string) => Buffer.from(s).toString("base64");

/** The chat's read and search over one folder of these files. */
function folder(files: Record<string, string>) {
  const reader: ContextReader = {
    list: async () => Object.keys(files).map((name) => ({ name, type: "file" as const })), read: async (f) => files[f.slice("/n/".length)]!,
    realpath: async (p) => (files[p.slice("/n/".length)] === undefined ? null : p),
  };
  const tools = contextTools([{ name: "notes", path: "/n", enabled: true }], reader, KNOWN);
  const run = async (name: string, args: object) => JSON.stringify(await tools.find((t) => t.name === name)!.call(args));
  return { read: (path: string) => run("context_read", { context: "notes", path }), search: (query: string) => run("context_search", { query }) };
}

describe("a configured secret is removed by its value, however it is written", () => {
  const T = OWN.token, O = OWN.odd;
  const FORMS: Record<string, string> = {
    plain: T, "in base64": b64(T), "in base64 inside a longer text, 1 off": b64(`x${T}yy`), "2 off": b64(`xx${T}y`), "in base64url": Buffer.from(`??>${O}`).toString("base64url"),
    "in hex": Buffer.from(T).toString("hex"), "in capital hex": Buffer.from(T).toString("hex").toUpperCase(), reversed: [...T].reverse().join(""), "in capitals": T.toUpperCase(),
    "URL-encoded": encodeURIComponent(O), "JSON-escaped": JSON.stringify(O), "JSON-escaped twice": JSON.stringify(JSON.stringify(O)), "HTML-escaped": "p&amp;ss &quot;w0rd&quot;/\\x&lt;9&gt;",
    "over two lines": `${T.slice(0, 11)}\n   ${T.slice(11)}`, "over three quoted parts": `"${T.slice(0, 9)}" +\n "${T.slice(9, 18)}" + "${T.slice(18)}"`, "a URL's password alone": OWN.url.slice(12, 22),
  };
  for (const [name, text] of Object.entries(FORMS)) {
    it(name, async () => {
      expect((await KNOWN.scan("tool_result", `see ${text} end`)).clean).toBe(false);
      expect(await KNOWN.redact(`see ${text} end`)).toMatch(/^see [\\"]*(\[redacted\]\n*)[\\"]* end$/);
    });
  }

  it("half of it that other code cut off, at the end of one text and the start of the next", async () => {
    for (const piece of [T.slice(0, 16), T.slice(-16), T.slice(6, 22)]) expect(await KNOWN.redact(`message: ${piece}`)).toBe("message: [redacted]");
  });

  it("ordinary text and other numbers stay", async () => {
    const text = "mysql on db, a pass word, abc, 1234567890";
    expect(await KNOWN.redact(text)).toBe(text);
    expect((await KNOWN.scan("commit", text)).clean).toBe(true);
    const id = new PatternEgressScanner(async () => ["12345678"]);
    expect((await id.scan("commit", "at 1234\n5678 and 87654321")).clean).toBe(true);
    expect((await id.scan("commit", "id 12345678")).clean).toBe(false);
  });

  it("in a file the model reads", async () => {
    const { read } = folder({ "a.md": `x ${b64(T)} and ${T.slice(0, 11)}\n${T.slice(11)} end` });
    const r = await read("a.md");
    expect(r).toContain("end");
    expect(r).not.toContain(b64(T).slice(0, 12));
    expect(r).not.toContain(T.slice(0, 11));
  });
});

describe("nothing confirms a guess", () => {
  it("a search answers a right and a wrong first letter the same, and counts the same hits", async () => {
    for (const secret of [OWN.token, GITHUB]) {
      const { search } = folder({ "a.md": `value ${secret} x`, "b.md": "nothing" });
      for (let n = 3; n <= secret.length; n++) {
        const right = secret.slice(0, n), wrong = `${secret.slice(0, n - 1)}${secret[n - 1] === "Z" ? "Y" : "Z"}`;
        expect(JSON.parse(await search(right)).content.hits).toEqual([]);
        expect(JSON.parse(await search(wrong)).content.hits).toEqual([]);
      }
    }
  });

  it("the removal itself does not: a text that starts right and goes on wrong reads as one that goes on right", async () => {
    const T = OWN.token, half = Math.ceil(T.length / 2);
    for (let n = 1; n < half; n++) expect(await KNOWN.redact(`say ${T.slice(0, n)}`)).toBe(`say ${T.slice(0, n)}`);
    expect(await KNOWN.redact(`say ${T.slice(0, half)}${T[half]}`)).toBe(await KNOWN.redact(`say ${T.slice(0, half)}!`.replace("!", "q")));
    // A vendor's public prefix is no part of it: knowing it gives no start for a guess.
    const vendor = new PatternEgressScanner(async () => [`sk-ant-api03-${T}`]);
    expect(await vendor.redact(`say sk-ant-api03-${T.slice(0, 3)}`)).toContain(T.slice(0, 3));
  });

  it("what was removed is not told: a short and a long secret leave the same mark", async () => {
    expect(await redactText(KNOWN, `a ${OWN.token} b`)).toBe(await redactText(KNOWN, `a ${OWN.url} b`));
  });
});
