import type { EgressChannel, EgressScanner, ScanResult } from "../../shared/egress-scanner.js";
import { type Span, without } from "../../shared/redaction.js";
import { KnownSecrets } from "./known-secrets.js";

const PATTERNS: readonly { rule: string; re: RegExp }[] = [
  { rule: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/ },
  { rule: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { rule: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { rule: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { rule: "factory_canary", re: /sf-canary-[a-z0-9]{8,}/ },
];

const ASSIGNMENT = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=(.*)$/;
/** After `NAME=`: nothing, an empty quoted string, and optionally a ` # comment` after whitespace. */
const BLANK_VALUE = /^(?:\s*(?:""|''))?(?:\s*|\s+#.*)$/;

/**
 * The value check for `.env.example` (architecture §5): the 1-based numbers of the lines that are not blank, not
 * a `#` comment and not a `NAME=` with an empty value. `export NAME=value`, `NAME="value"` and `NAME=#value` are
 * values; any line that is not an assignment is reported too, so a value cannot hide in another syntax. Returns
 * line numbers only, never the text, so a caller can report a finding without echoing a secret.
 */
export function envExampleValueLines(text: string): number[] {
  const bad: number[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "").trim();
    if (line === "" || line.startsWith("#")) return;
    const m = ASSIGNMENT.exec(line);
    if (!m || !BLANK_VALUE.test(m[1]!)) bad.push(i + 1);
  });
  return bad;
}

/**
 * G5. Known secret values (also encoded, escaped or broken over lines: known-secrets.ts) + common secret patterns.
 * Findings never include the matched text. `redact` removes them, and a piece of a
 * known value that was cut, and answers the rest.
 */
export class PatternEgressScanner implements EgressScanner {
  private known: { values: readonly string[]; secrets: KnownSecrets } | null = null;

  constructor(private readonly knownValues: () => Promise<readonly string[]>) {}

  /** The finder of the values in force, built again only when they change. */
  private async secrets(): Promise<KnownSecrets> {
    const values = await this.knownValues();
    if (this.known === null || values.length !== this.known.values.length || values.some((v, i) => v !== this.known!.values[i])) {
      this.known = { values: [...values], secrets: new KnownSecrets(values) };
    }
    return this.known.secrets;
  }

  async scan(channel: EgressChannel, content: string): Promise<ScanResult> {
    const findings: { rule: string; channel: EgressChannel }[] = [];
    if ((await this.secrets()).has(content)) findings.push({ rule: "known_secret", channel });
    for (const { rule, re } of PATTERNS) {
      if (re.test(content)) findings.push({ rule, channel });
    }
    return findings.length === 0 ? { clean: true } : { clean: false, findings };
  }

  async redact(content: string): Promise<string> {
    // A private key is left to the caller, which removes it to its end: without its first line nobody would know the rest.
    const patterns = PATTERNS.filter((p) => p.rule !== "private_key").flatMap(({ re }) => [...content.matchAll(new RegExp(re.source, "g"))].map((m): Span => [m.index, m.index + m[0].length]));
    return without(content, [...(await this.secrets()).spans(content), ...patterns]);
  }
}
