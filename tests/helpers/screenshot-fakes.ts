import type { FactoryConfig } from "../../src/shared/config-types.js";
import type { Run, RunOutcome, UserId, WorkItem, WorkItemPatch, WorkerId } from "../../src/shared/types.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { type BrowserSession, type RunExec, type ScreenshotBrowser, capturePages } from "../../src/shared/screenshots.js";
import { Worker } from "../../src/worker/index.js";
import { FakeBroker } from "./fakes/broker.js";
import { cleanScanner, config, prompts, silent } from "./fakes/config.js";
import { FakeAuth, FakeRunner, FakeSandbox, MemoryStorage } from "./fakes/runner.js";
import { FakeSource } from "./fakes/source.js";
import { requestThenTick } from "./request-then-tick.js";
import { PROJECT_KEY, newStore } from "./store.js";

// Fakes and the harness shared by the screenshot tests (design 04-screenshots): a fake browser and memory storage
// stand in, so no test starts a real Chrome.

export const UI = { command: ["npm", "run", "-s", "check:responsive"], paths: ["web/", "src/ui/"] };
export const actor = { kind: "system" as const, id: "system:test" };
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
export const PAGES_TS = `export const PAGES = [\n  { path: "", label: "Floor" },\n  { path: "items", label: "Work" },\n  { path: "settings", label: "Settings" },\n];\n`;

/** A browser on a fake fixture: records the exec it opened on and what it shot; `failAt` fails that shot (1-based), `refuse` fails the open. */
export function fakeBrowser(o: { failAt?: number; refuse?: Error } = {}) {
  const opened: RunExec[] = [];
  const shots: string[] = [];
  let closed = 0;
  const browser: ScreenshotBrowser = {
    async open(exec) {
      if (o.refuse) throw o.refuse;
      opened.push(exec);
      const session: BrowserSession = {
        pages: capturePages(PAGES_TS),
        async shoot(page, at) {
          shots.push(`${page.path}@${at.width}x${at.height}:${at.theme}`);
          if (shots.length === o.failAt) throw new Error("Page.captureScreenshot: target closed\nstack");
          return PNG;
        },
        async close() {
          closed++;
        },
      };
      return session;
    },
  };
  return { browser, opened, shots, closed: () => closed };
}

export const signal = new AbortController().signal;
/** An exec that is never called (the fake browser runs nothing). */
export const noExec: RunExec = async () => ({ exit_code: 0, stdout: "", stderr: "" });

/** A store, a controller and a worker whose screenshot runs use Chrome, the default; the fake sandbox has no capture script. */
export async function harness(o: { ui_check?: FactoryConfig["repo"]["ui_check"] | null; exits?: Record<string, number> } = {}) {
  const { store, clock } = await newStore();
  const ui = o.ui_check === null ? {} : { ui_check: o.ui_check ?? UI };
  const cfg: FactoryConfig = { ...config, repo: { ...config.repo, ...ui } };
  const controller = new ControllerRole({ store, sources: [new FakeSource()], auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner });
  const sandbox = new FakeSandbox();
  Object.assign(sandbox.exits, { "test -f scripts/responsive/capture.mjs": 1 }, o.exits ?? {});
  const runner = new FakeRunner({ review: () => ({ output: { verdict: "pass", tier: 2, findings: [{ kind: "code", text: "breaks decision rule 1 on items at 390px, dark" }], summary: "one rule" } }) });
  const storage = new MemoryStorage();
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker: new FakeBroker(), storage, clock, config: cfg, prompts, log: silent, scanner: cleanScanner,
    toolEnv: {}, awake: new NoKeepAwake(),
  });
  const inReview = async (patch: WorkItemPatch = {}): Promise<WorkItem> => {
    const { item } = await store.createWorkItem({ source: { type: "local", id: "local-1", link: "local:local-1" }, requester_id: "local:me" as UserId, project: PROJECT_KEY, problem: "p", resources: [] }, actor);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor, reason: "setup", patch: { stage: "REVIEW", tier: 2, pr_files: ["web/src/views/pages.tsx"], ...patch } });
    if (!r.ok) throw new Error("setup failed");
    return r.item;
  };
  /** Claims the queued run of `kind` and finishes it with `outcome`. */
  const finish = async (kind: Run["kind"], outcome: RunOutcome): Promise<Run> => {
    const run = await requestThenTick(store, clock, "w9", [kind]);
    if (!run) throw new Error(`no ${kind} run queued`);
    await store.completeRun(run.id, run.lease!.token, outcome);
    return run;
  };
  const review = async (it: WorkItem, verdict: "pass" | "bug", findings: unknown[] = []) => {
    await store.enqueueRun({ work_item_id: it.id, kind: "review", idempotency_key: `${it.id}:review:test` });
    const run = await finish("review", { status: "succeeded", summary: "", data: { review: { verdict, tier: 2, findings, summary: "s" }, head_sha: "h1" } });
    await controller.tickRuns();
    return run;
  };
  const runs = async (it: WorkItem, kind: Run["kind"]) => (await store.listRuns(it.id)).filter((r) => r.kind === kind);
  const comments = async (it: WorkItem) => (await store.listItemMessages(it.id)).filter((m) => m.marker.startsWith("<!-- factory:screenshot-review:")).map((m) => m.body);
  const state = async (it: WorkItem) => {
    const x = (await store.getWorkItem(it.id))!;
    return { stage: x.stage, blocked_on: x.blocked_on, blocked_reason: x.blocked_reason };
  };
  return { store, clock, cfg, controller, worker, sandbox, runner, storage, inReview, finish, review, runs, comments, state };
}
