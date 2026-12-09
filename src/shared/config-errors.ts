// A config key's error and the lines `factory doctor` and startup print for failed keys.

/** Every unknown config key, one message per key. `message` is the messages joined by newlines. */
export class ConfigKeyError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "ConfigKeyError";
  }
}

/** What `factory doctor` prints when the config does not load: one FAIL line per problem, no stack. */
export function configFailLines(err: unknown): string[] {
  const problems =
    err instanceof ConfigKeyError ? err.problems : [err instanceof Error ? err.message : String(err)];
  return problems.map((p) => `FAIL  ${p}`);
}
