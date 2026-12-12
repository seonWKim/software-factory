import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { answersDetail, splitAnswers } from "../../../shared/command-notes.js";
import type { CliIdentity, CliWiring, FactoryStore, Loaded } from "../../command.js";
import { cliWriteOrigin } from "../../support.js";

/** The two legacy lookups (src/core's storedProjectCaps, src/ui's storeProjectResolver), passed in and typed by shape so this file imports neither (dependency-direction ratchet). */
interface LocalCliLookups {
  /** The plugin registry (ctx.wiring.Plugins). */
  Plugins: CliWiring["Plugins"];
  storedProjectCaps: (store: FactoryStore, config: { file: object; layers: Loaded["config"]["settings"] }, repo: string, key: string | null, project: string) => Promise<{ max_diff_lines: number; max_diff_files: number }>;
  storeProjectResolver: (store: FactoryStore, repo: { owner: string; name: string }) => () => Promise<{ key: string } | null>;
}

/** What `runLocalCli` is called with: the store, the CLI identity, the project resolver, file reader, id generator, clock, UI settings, answer helpers and caps lookup. */
export async function buildLocalCliDeps(
  store: FactoryStore,
  loaded: Loaded,
  identity: CliIdentity,
  cli: string,
  drafts: boolean, // `schedule draft` and `improve`: the model, scanner and terminal ask are built
  { Plugins, storedProjectCaps, storeProjectResolver }: LocalCliLookups,
) {
  const { owner, name } = loaded.config.repo;
  // `schedule draft` and `improve` only: the configured model (null when it cannot be built: the feature is off), the
  // scanner, and a y/N ask while stdin is a terminal.
  const drafting = drafts ? await draftParts(Plugins, loaded) : {};
  const resolveProject = storeProjectResolver(store, { owner, name });
  return {
    store,
    identity,
    write_origin: cliWriteOrigin(process.env), // `agent` when an agent session runs the CLI (design 10-event-outbound, Rule of Two)
    project: async () => (await resolveProject())?.key ?? null,
    read: (path: string) => readFile(path, "utf8"),
    newId: () => randomUUID(),
    clock: () => new Plugins(loaded).clock(), // built on a bare approve or reject only: today's UTC day, for the coordinator limit question (design 06-spend)
    cli,
    ui: loaded.file.ui ?? {},
    answers: { split: splitAnswers, detail: answersDetail },
    ...drafting,
    makeNotesFolder: async (folder: string) => void (await mkdir(resolve(loaded.config.repo.path, folder), { recursive: true })), // a notes grant's folder, made by `schedule add`/`edit`
    waiting: waitingWords(store, loaded, Plugins),
    caps: async (project: string) => storedProjectCaps(store, { file: {}, layers: loaded.config.settings }, `${owner}/${name}`, (await resolveProject())?.key ?? null, project),
  };
}

/** The model, the egress scanner and the terminal ask `schedule draft` and `improve` take (src/core/schedule-draft.ts). */
async function draftParts(Plugins: CliWiring["Plugins"], loaded: Loaded) {
  const p = new Plugins(loaded), secrets = await p.secrets();
  const llm = await p.llm(secrets).catch(() => null);
  return { llm, scanner: await p.scanner(secrets), ...(process.stdin.isTTY ? { ask: terminalAsk } : {}) };
}

/** A y/N question read from the terminal, after the lines it is about: only y or yes is a yes. */
async function terminalAsk(shown: readonly string[], question: string): Promise<boolean> {
  for (const line of shown) console.log(line);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/**
 * An item's state and what it waits on, in the dashboard's words (`LocalCliDeps.waiting`): its list label, then the reason
 * sentence of ui/why.ts through the status command's table (reasonWords). The dashboard's list is read once, on the first ask,
 * through dynamic imports as `factory status` does; null for an item the list leaves out (a closed one).
 */
function waitingWords(store: FactoryStore, loaded: Loaded, Plugins: CliWiring["Plugins"]): (item: { id: string }) => Promise<string | null> {
  let rows: Promise<Map<string, string>> | null = null;
  const read = async (): Promise<Map<string, string>> => {
    const [{ NO_FILTERS }, { listRows }, { Withholder }, { reasonWords }] = await Promise.all([
      import("../../../ui/filters.js"), import("../../../ui/list.js"), import("../../../ui/withhold.js"), import("../../../shared/reason-words.js"),
    ]);
    const p = new Plugins(loaded);
    const ctx = { store, w: new Withholder(await p.scanner(await p.secrets())), now: (await p.clock()).now(), lease_ms: loaded.config.lease_ms };
    return new Map((await listRows(ctx, NO_FILTERS)).map((r) => {
      const reason = reasonWords(r.why.reason_code, r.why.params);
      // A reason that only repeats the label ("Queued triage" under "Queued") is left out.
      return [r.item.id, !reason || reason.toLowerCase().startsWith(r.label.toLowerCase()) ? r.label : `${r.label}, ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`];
    }));
  };
  // The dashboard's list failing (no store of secrets, an unreadable plugin) leaves `task show` with its stage words.
  return async (item) => (await (rows ??= read().catch(() => new Map<string, string>()))).get(item.id) ?? null;
}
