// overview.brief (design 04-chat-agent): one short digest of the factory, the first read of the chat's status
// questions. It reads what the dashboard draws, the Tasks page's item rows (listItems with no filter) and the
// overview's system actions, today's merges as the merge records give them, the last full test runs on main, the
// reviews that passed (src/ui/brief-reads.ts) and this computer's load; src/core/overview-brief.ts builds the answer.
import type { BriefInput } from "../../core/overview-brief.js";
import type { WorkItemId } from "../../shared/types.js";
import { type Declared, declare } from "../registry.js";
import { array, boolean, integer, nullable, number, object, string } from "../schema.js";

const ASK = object({ id: string(), title: string(), owner_does: string(), why: string(), waiting_since: string(), can_merge: boolean() });

const OUTPUT = object({
  as_of: string(),
  needs_you: object({
    says: string(), tasks_page_count: integer(),
    now: object({ total: integer(), items: array(ASK) }),
    later: object({ from: nullable(string()), total: integer(), items: array(ASK) }),
    alarms: object({ total: integer(), items: array(object({ text: string(), do: string() })) }),
  }),
  merging: object({ says: string(), passed_review: object({ total: integer(), items: array(object({ id: string(), title: string(), state: string() })) }) }),
  main: object({ state: string(), says: string(), commit: nullable(string()), failing_tests: array(string()) }),
  load: object({ says: string(), programs: array(object({ name: string(), kind: string(), processes: integer(), cpu_percent: number(), folders: array(string()), items: array(string()) })) }),
  running: object({ total: integer(), items: array(object({ id: string(), title: string(), doing: string(), since: string() })) }),
  open: object({ total: integer(), says: string() }),
  problems: object({ total: integer(), items: array(object({ id: string(), title: string(), why: string() })) }),
  next: object({
    says: string(),
    queued: object({ total: integer(), items: array(object({ id: string(), title: string(), next_step: string() })) }),
    waiting: object({ total: integer(), items: array(object({ id: string(), title: string(), waits: string() })) }),
  }),
  merged_today: object({ total: integer(), items: array(object({ id: string(), title: string(), merged_at: string() })) }),
  trimmed: array(object({ field: string(), shown: integer(), total: integer() })),
});

export const OVERVIEW_BRIEF: readonly Declared[] = [
  declare({
    id: "overview.brief", area: "overview", permission: "read", method: "GET", path: "/api/v1/overview/brief",
    description: "A short digest for status questions, in plain words with local times; each says sentence explains its numbers. needs_you: what needs the owner now (tasks_page_count is the Tasks page's number: "
      + "the items under now plus the alarms), the asks under later that wait until review time and are not in that number, and the alarms. merging: the items that passed review, each with its state. "
      + "main: whether main passes its full test run, from which commit and when, and the failing tests. load: this computer's load, what it means for its cores, its memory and the programs that use the most CPU. "
      + "running: the runs in progress. open: the open items, each counted once. problems: the items that stopped and why. next: the queued items in order and those that wait for another, by name. merged_today: since local midnight. "
      + "Each list has its total; trimmed names a list cut to fewer rows.",
    input: object({}), output: OUTPUT,
    run: async (c) => {
      const [{ api, listItems }, { overviewBrief }, { mergesSince }, { readMainRuns, readPassedReview }, { storeSqlOrNull }, { effectiveGlobal }, { MEMORY_SAMPLE_MS, itemLookup, readHostLoad, runningItems }, { Withholder }] = await Promise.all([
        import("../../ui/api.js"), import("../../core/overview-brief.js"), import("../../core/merges-since.js"), import("../../ui/brief-reads.js"), import("../../impl/store/sql/store-sql.js"),
        import("../../ui/settings-api.js"), import("../../shared/host-load.js"), import("../../ui/withhold.js"),
      ]);
      const midnight = new Date(c.d.clock.now());
      midnight.setHours(0, 0, 0, 0);
      const store = c.d.store;
      const project = (await c.d.settings?.resolveProject())?.key ?? null;
      // The stored texts no page's answer scanned yet: scanned whole here, since the digest cuts them.
      const w = new Withholder(c.d.scanner);
      const plain = async (v: string) => (await w.plain(v)).text;
      const running = runningItems(store).then((rs) => Promise.all(rs.map(async (it) => ({ ...it, title: it.title === null ? null : await plain(it.title) }))));
      const [list, overview, merges, main, host, [memory], { value: review_time }] = await Promise.all([
        listItems(c.d, new URLSearchParams()), api(c.d, new URL("http://localhost/api/v1/overview")),
        mergesSince(store, midnight),
        readMainRuns(store, storeSqlOrNull(store), project), running.then((rs) => readHostLoad(undefined, undefined, undefined, itemLookup(rs))),
        store.listHostSamples(MEMORY_SAMPLE_MS), effectiveGlobal(c.d, "review_time"),
      ]);
      const { as_of, items } = list.value as Pick<BriefInput, "as_of" | "items">;
      const { system_actions } = overview.value as Pick<BriefInput, "system_actions">;
      // Only an item past its build can have passed a review that still holds.
      const built = items.filter((it) => it.stage === "REVIEW" || (it.run !== null && it.run.kind !== "triage" && it.run.kind !== "implement"));
      const passed_review = await readPassedReview(store, built.map((it) => it.id as WorkItemId));
      const merged = await Promise.all(merges.map(async (m) => ({ ...m, title: m.title === null ? null : await plain(m.title) })));
      if (main.red) main.red.failing_tests = await Promise.all(main.red.failing_tests.map(plain));
      return overviewBrief({ as_of, items, review_time, system_actions, merged, passed_review, main, load: { host, memory: memory ?? null } });
    },
  }),
];
