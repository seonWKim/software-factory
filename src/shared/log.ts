/** Fields carry IDs and codes only: never names, secrets or agent output. */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

/** One JSON line per event on stderr. Here, in the kernel, so any adapter may log without importing src/impl/log/. */
export class ConsoleLogger implements Logger {
  constructor(
    /** The Clock plugin (structurally: shared/ imports only shared/). */
    private readonly clock: { now(): Date },
    private readonly component: string,
  ) {}

  info(msg: string, fields?: LogFields): void {
    this.write("info", msg, fields);
  }
  warn(msg: string, fields?: LogFields): void {
    this.write("warn", msg, fields);
  }
  error(msg: string, fields?: LogFields): void {
    this.write("error", msg, fields);
  }

  private write(level: string, msg: string, fields?: LogFields): void {
    process.stderr.write(
      `${JSON.stringify({ at: this.clock.now().toISOString(), level, component: this.component, msg, ...fields })}\n`,
    );
  }
}

/** The text to log for a caught error: an Error gives its message cut to 300 characters; any other value gives "unknown". */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 300) : "unknown";
}
