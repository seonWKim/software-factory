import type { WorkItem } from "../shared/types.js";
import { shortItemId } from "./local-cli-refs.js";
import type { LocalCliDeps } from "./local-cli-run.js";

/** A run line's note while its run waits for a host test slot (design 09-dashboard-item-runs). */
const TEST_SLOT_WAIT = "waiting for a test slot";

const SHOW_TIME = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); // local, no seconds, no zone
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** `task show`: the item in plain words, or with `--json` its raw rows as one object (the CLI's `--json` forms print the stored fields). */
export async function show(d: LocalCliDeps, item: WorkItem, json: true | undefined): Promise<string[]> {
  if (!json) return showLines(d, item);
  const [phases, runs, messages] = await Promise.all([d.store.listPhases(item.id), d.store.listRuns(item.id), d.store.listItemMessages(item.id)]);
  return [JSON.stringify({ item, runs, phases, messages }, null, 2)];
}

/** An item's state in the dashboard's words (`LocalCliDeps.waiting`); with no such function, its stage and blocked reason without the code's underscores. */
async function stateWords(d: LocalCliDeps, item: WorkItem): Promise<string> {
  return (await d.waiting?.(item)) ?? [cap(item.stage.toLowerCase()), item.blocked_reason?.replace(/_/g, " ")].filter(Boolean).join(", ");
}

async function showLines(d: LocalCliDeps, item: WorkItem): Promise<string[]> {
  const out: string[] = [`${item.title ?? ""}  (${shortItemId(item.id)})`, await stateWords(d, item), ""];
  if (item.change_ref !== null) out.push(`Change ${item.change_ref}`, "");
  out.push("Plan");
  if (item.done_criteria === null) out.push("  (no plan yet)", `  Problem: ${item.problem}`);
  else {
    out.push(`  Problem: ${item.problem}`, "  Done criteria:", ...item.done_criteria.map((c) => `    - ${c}`));
    out.push(`  Desired output: ${item.desired_output ?? "-"}`, `  Scope: ${item.scope ?? "-"}`, `  Allowed paths: ${item.allowed_paths.join(", ")}`);
  }
  out.push("", "Sub-tasks");
  const subs = await d.store.listPhases(item.id);
  if (subs.length === 0) out.push("  (none)");
  for (const p of subs) out.push(`  ${p.phase ?? "-"}. ${shortItemId(p.id)}\t${p.title ?? ""}\t${await stateWords(d, p)}`);
  out.push("", "Runs");
  const runs = await d.store.listRuns(item.id);
  if (runs.length === 0) out.push("  (none)");
  const waits = new Set(runs.length > 0 ? await d.store.listTestSlotWaits() : []); // the store's waiting rows (worker_test_slots), so every worker shows the same wait
  for (const r of runs) out.push(`  ${cap(r.kind)}, ${r.status}, try ${r.attempt + 1}${waits.has(r.id) ? `, ${TEST_SLOT_WAIT}` : ""}`);
  out.push("", "Messages");
  const messages = await d.store.listItemMessages(item.id);
  if (messages.length === 0) out.push("  (none)");
  for (const m of messages) out.push(`  [${m.seq}] ${SHOW_TIME.format(new Date(m.created_at))}`, ...m.body.split("\n").map((l) => `    ${l}`));
  return out;
}
