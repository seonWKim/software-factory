// Finding the open session a command means (design 05-interactive-sessions): this machine's session files, checked
// against the store. Every `factory session` command after start (src/core/session.ts) and session.release begin here.

import type { FactoryStore } from "../interfaces/factory-store.js";
import type { Run, WorkItem, WorkItemId } from "../shared/types.js";
import type { SessionFile, SessionFiles } from "./session.js";

/** What ends a session needs: the store and this machine's session files (`session abandon`, the session.release capability). */
export interface SessionEnds { store: FactoryStore; files: SessionFiles }

/** The one session meant: `id`, else the only open one on this machine. */
export async function pickSession(d: SessionEnds, id?: WorkItemId): Promise<{ file: SessionFile } | { refuse: string }> {
  const all = id ? [await d.files.read(id)].filter((f) => f !== null) : await d.files.list();
  if (all.length === 0) return { refuse: `no open session${id ? ` on ${id}` : ""} on this machine` };
  if (all.length > 1) return { refuse: `several open sessions; name one: ${all.map((f) => f.work_item_id).join(", ")}` };
  return { file: all[0]! };
}

/** The session, still running with our token; an ended one is forgotten locally and refused. */
export async function openSession(d: SessionEnds, id?: WorkItemId): Promise<{ file: SessionFile; run: Run; item: WorkItem } | { refuse: string }> {
  const f = await pickSession(d, id);
  if ("refuse" in f) return { refuse: `refused: ${f.refuse}` };
  const [run, item] = [await d.store.getRun(f.file.run_id), await d.store.getWorkItem(f.file.work_item_id)];
  if (run && item && run.status === "running" && run.lease?.token === f.file.token) return { file: f.file, run, item };
  await d.files.remove(f.file.work_item_id);
  return { refuse: `refused: the session on ${f.file.work_item_id} has already ended${run ? ` (${run.status})` : ""}` };
}

/** openSession(), then `--tokens` stored as the run's latest total. */
export async function withTokens(d: SessionEnds, o: { id?: WorkItemId; tokens?: number }) {
  const opened = await openSession(d, o.id);
  if ("refuse" in opened || o.tokens === undefined) return opened;
  if (!isTokenCount(o.tokens)) return { refuse: "refused: --tokens takes a whole number of 0 or more" };
  const t = await d.store.updateSession(opened.file.run_id, opened.file.token, { tokens: o.tokens });
  return t.ok ? opened : { refuse: "refused: the session has ended" };
}

export function isTokenCount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
