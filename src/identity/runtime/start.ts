// Identity in a running process (RFC 0015 §8, M9): the passport service on the store's database, signed with the
// SecretStore's SF_PASSPORT_KEY, with its `revocations` tick running. Every factory process that mints run or
// service passports (worker, controller) or checks them (ToolBroker) starts one. A person's command carries no
// passport: the controller's owner check decides it (design 08-permissions, One owner).

import { TimeBasedTickGenerator } from "../../shared/ticks/plugins/time-based/time-based-tick-generator.js";
import type { SqlExecutor } from "../../state/index.js";
import { type SecretProvider, secretKeyring } from "../passport/keys.js";
import { PassportService } from "../passport/service.js";
import type { AuthProvider } from "../passport/types.js";
import { LocalAuthProvider } from "../plugins/local/local-identity.js";

/** The passport signing key's name in the SecretStore. */
export const PASSPORT_KEY = "SF_PASSPORT_KEY";

export interface IdentityRuntime {
  readonly passports: PassportService;
  stop(): Promise<void>;
}

/** Starts Identity; fails, with its ticks stopped, when SF_PASSPORT_KEY is missing or shorter than 32 characters. */
export async function startIdentity(o: {
  db: SqlExecutor;
  /** The SecretStore: the signing key is its PASSPORT_KEY value. */
  secrets: SecretProvider;
  /** Beside the local provider (and the built-in service one). */
  providers?: readonly AuthProvider[];
  onError?: (schedule: string, err: unknown) => void;
}): Promise<IdentityRuntime> {
  const ticks = new TimeBasedTickGenerator(o.onError);
  const keys = secretKeyring(o.secrets, { current: PASSPORT_KEY });
  const passports = new PassportService({ db: o.db, keys, providers: [new LocalAuthProvider(), ...(o.providers ?? [])], ticks });
  const stop = new AbortController();
  const running = ticks.run(stop.signal);
  const halt = async (): Promise<void> => {
    stop.abort();
    await running;
  };
  await passports.ready();
  try {
    await keys.current(); // the key is checked at startup, not at the first passport
  } catch (err) {
    await halt();
    throw err;
  }
  return { passports, stop: halt };
}
