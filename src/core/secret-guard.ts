// What keeps secrets from the chat's model and page (design 08-contexts): every file, log and tool result passes here
// before it is cut, searched or shown. Three rules, all in code: a file that exists to hold credentials is never
// opened, by its name; a secret's text is removed before anything else looks at the rest, so a cut cannot leave half
// of one and a search cannot confirm a guess; and what is missing, outside, refused or a credential file reads the same.

import type { EgressScanner } from "../shared/egress-scanner.js";
import { isRecord } from "../shared/is-record.js";
import { ENV_EXAMPLE } from "../shared/tools/policy.js";
import type { ContextReader } from "./contexts.js";
import { REDACTED } from "../shared/redaction.js";
import { withoutShapes } from "./secret-shapes.js";

/** Folders that hold credentials: nothing under them is read. */
const CREDENTIAL_DIRS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud", "gcloud", ".password-store", "keychains", ".secrets"]);
/** Files that hold credentials, by their whole name in small letters. */
const CREDENTIAL_FILES: readonly RegExp[] = [
  /^\.env(\..*)?$/, /\.env$/, /^\.envrc$/,
  /^[._](npmrc|netrc|pypirc|pgpass|my\.cnf|htpasswd|git-credentials|boto|s3cfg|dockercfg|vault-token|terraformrc|yarnrc\.yml)$/, /^\.?htpasswd$/,
  /^id_(rsa|dsa|ecdsa|ed25519)([._-].*)?$/, /\.(pem|key|p12|p8|pfx|pkcs12|jks|keystore|kdbx|ppk|asc|gpg|agekey|ovpn|tfstate|tfvars|keychain|keychain-db)$/,
  /^\.?(credentials?|passwords?|passwd|secrets?)\.(json|ya?ml|toml|ini|cfg|conf|txt|csv|db|properties|xml)$/,
  /(credentials?|client[-_]?secrets?|service[-_]?account|adminsdk)[^/]*\.json$/, /^(token|auth)\.json$/,
];
/** The same with no extension: a file only, since a source folder may have the name. */
const BARE_FILE = /^\.?(credentials?|passwords?|passwd)$/;
const BACKUP = /(\.(bak|old|orig|save|swp|tmp|backup|copy)|~)+$/;

/** Whether a path names a credential file or lies in a credential folder, in any case, Unicode form or backup of the name. `.env.example` alone is open. */
export function isCredentialPath(path: string): boolean {
  const parts = path.split("/");
  return parts.some((raw, i) => {
    if (raw === ENV_EXAMPLE) return false;
    const name = raw.normalize("NFKC").replace(/[\p{Cf}\p{Cc}]/gu, "").trim().toLowerCase();
    return CREDENTIAL_DIRS.has(name) || [name, name.replace(BACKUP, "")].some((n) => CREDENTIAL_FILES.some((re) => re.test(n)) || (i === parts.length - 1 && BARE_FILE.test(n)));
  });
}

type Scanner = Pick<EgressScanner, "scan" | "redact">;

/**
 * `text` without the configured secrets and without whatever looks like one: the known values first, while each is whole,
 * then the shapes. A line the scanner still flags goes whole; a finding no single line explains takes the whole text.
 */
export async function redactText(scanner: Scanner, text: string): Promise<string> {
  const clean = async (s: string) => (await scanner.scan("tool_result", s)).clean;
  let out = withoutShapes(scanner.redact ? await scanner.redact(text) : text);
  if (!(await clean(out))) {
    out = (await Promise.all(out.split("\n").map(async (l) => ((await clean(l)) ? l : REDACTED)))).join("\n");
    if (!(await clean(out))) return REDACTED;
  }
  return out;
}

/** A field whose name says its text is a secret (`csrf_token`, `clientSecret`). */
const SECRET_FIELD = /(^|_)(password|passwd|passphrase|secret|token|api_?key|private_?key|access_?key|cookie|authorization|csrf)$/;
const fieldName = (k: string): string => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();

/** A tool result with every string, at any depth, and every key through redactText, and the text of each secret field removed. */
export async function redactDeep(scanner: Scanner, value: unknown): Promise<unknown> {
  if (typeof value === "string") return redactText(scanner, value);
  if (Array.isArray(value)) return Promise.all(value.map((v) => redactDeep(scanner, v)));
  if (!isRecord(value)) return value;
  return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) =>
    [await redactText(scanner, k), typeof v === "string" && v !== "" && SECRET_FIELD.test(fieldName(k)) ? REDACTED : await redactDeep(scanner, v)] as const)));
}

/** A stored chat message as it is read again: a tool result stored before this guard loses its secrets too. */
export async function redactMessage<M extends { role: string; content: string }>(scanner: Scanner, m: M): Promise<M> {
  if (m.role !== "tool") return m;
  try {
    return { ...m, content: JSON.stringify(await redactDeep(scanner, JSON.parse(m.content))) };
  } catch {
    return { ...m, content: await redactText(scanner, m.content) };
  }
}

/** `.env.example` lists names and must hold no value: one that does loses it. */
const namesOnly = (text: string): string => text.split("\n").map((l) => (/^\s*(#|$)/.test(l) ? l : l.replace(/^([^=]*=)\s*\S.*$/, `$1${REDACTED}`))).join("\n");

const guarded = new WeakMap<ContextReader, WeakMap<Scanner, ContextReader>>();

/**
 * The reader the chat's context tools use, over `reader`: a credential path, and a name that holds a secret, is not
 * listed and does not exist; a file's text comes without its secrets, so every search, line number and cut sees only
 * that. A file that is not text reads as missing. One guard per reader and scanner, so a list kept for it is found again.
 */
export function guardedReader(reader: ContextReader, scanner: Scanner): ContextReader {
  const made = guarded.get(reader)?.get(scanner);
  if (made) return made;
  const open = async (p: string) => {
    const names = p.replaceAll("/", "\n"); // each name on its own: a long path is not one random run
    return !isCredentialPath(p) && (await redactText(scanner, names)) === names;
  };
  const guard: ContextReader = {
    async list(dir) {
      if (isCredentialPath(dir)) return [];
      const entries = await reader.list(dir);
      const keep = await Promise.all(entries.map((e) => open(e.name)));
      return entries.filter((_, i) => keep[i]);
    },
    async read(file) {
      if (!(await open(file))) throw new Error("no such file");
      const text = await reader.read(file);
      if (text.includes("\0")) throw new Error("not a text file");
      return redactText(scanner, file.endsWith(`/${ENV_EXAMPLE}`) ? namesOnly(text) : text);
    },
    async realpath(p) {
      if (!(await open(p))) return null;
      const real = await reader.realpath(p);
      return real !== null && (await open(real)) ? real : null;
    },
  };
  const of = guarded.get(reader) ?? new WeakMap<Scanner, ContextReader>();
  guarded.set(reader, of.set(scanner, guard));
  return guard;
}
