import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCommands } from "../src/cli/index.js";
import type { Loaded } from "../src/load-config.js";
import { saveProjectLabel } from "../src/core/project-labels.js";
import type { WorkItemId, WorkItemPatch } from "../src/shared/types.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { REGISTRY } from "../src/plugins.js";
import { PROJECT_KEY, issue, newStore, system } from "./helpers/store.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { tempDir } from "./helpers/temp-dir.js";

// The local handler (`factory task …`, `factory approve …`): its hints name the wrapper's command (FACTORY_CLI_NAME,
// else `factory`), and `task create` prints the item's link on the configured ui.port (design 05-sources, CLI intake).

const SPEC_PENDING: WorkItemPatch = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Runs the real command `word` over `store` (kept open after it), with `ui` as the config's ui section. */
async function command(store: FactoryStore, word: string, args: string[], ui: Record<string, unknown> = {}) {
  const dir = tempDir("sf-local-");
  const loaded = {
    root: dir, stateDir: dir, file: { ui }, config: { repo: { owner: "o", name: "r" }, local_only: true, settings: { defaults: {}, projects: {} } }, registry: REGISTRY, plugins: { clock: "system" },
  } as unknown as Loaded;
  const kept = new Proxy(store, { get: (t, k) => (k === "close" ? async () => {} : Reflect.get(t, k, t)) });
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((l: string) => void out.push(l));
  vi.spyOn(console, "error").mockImplementation((l: string) => void out.push(l));
  const cmd = (await loadCommands()).get(word)!;
  const env = async () => ({ gitEmail: "me@example.com", osUser: null });
  const code = await cmd.run(args, { name: word, usage: "", wiring: buildCliWiring(), load: async () => loaded, environment: env, openStore: async () => kept });
  vi.restoreAllMocks();
  return { code, out, dir };
}

async function itemAtSpec(store: FactoryStore) {
  const { item } = await store.createWorkItem(issue(7), system);
  const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: SPEC_PENDING });
  if (!r.ok) throw new Error("setup");
  return r.item;
}

describe("the local handler's hints", () => {
  it("with FACTORY_CLI_NAME=gb, the stored-command line and the refusal hint both say gb", async () => {
    vi.stubEnv("FACTORY_CLI_NAME", "gb");
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    const r = await command(store, "approve", [item.id]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([expect.stringContaining(`for ${item.id.slice(3, 11)} as `), `If the factory refuses it, \`gb task show ${item.id.slice(3, 11)}\` says why.`]);
    expect(r.out.join("\n")).not.toContain("factory task show");
  });

  it("with no FACTORY_CLI_NAME, both say factory as before", async () => {
    vi.stubEnv("FACTORY_CLI_NAME", undefined);
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    const r = await command(store, "approve", [item.id]);
    expect(r.out).toEqual([expect.stringContaining(`for ${item.id.slice(3, 11)} as `), `If the factory refuses it, \`factory task show ${item.id.slice(3, 11)}\` says why.`]);
  });

  it("a short ID names the item: show ends with its refusal section, approve's hint names the short ID", async () => {
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    const short = item.id.slice(3, 11);
    const shown = await command(store, "task", ["show", short]);
    expect(shown.code).toBe(0);
    expect(shown.out[0]).toContain(short);
    expect(shown.out.slice(-2)).toEqual(["Last refused command", "  (none)"]);
    const r = await command(store, "approve", [`wi_${short}`]);
    expect(r.out).toEqual([expect.stringContaining(`for ${item.id.slice(3, 11)} as `), `If the factory refuses it, \`factory task show ${item.id.slice(3, 11)}\` says why.`]);
    expect((await store.listCliCommandsAfter(0, 10)).map((c) => c.args.item)).toEqual([item.id]);
  });

  it("retry <short id>, as the handler prints it, has no controller, poll or full ID", async () => {
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    const r = await command(store, "retry", [item.id.slice(3, 11)]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).not.toMatch(/controller|poll|wi_[0-9a-f]{8}/i);
    expect(r.out.at(-1)).toBe(`If the factory refuses it, \`factory task show ${item.id.slice(3, 11)}\` says why.`);
  });

  it.each(["approve", "revise", "reject", "resolve", "merge"])("%s <short id>, as the handler prints it, has no controller, poll or full ID and names task show once", async (word) => {
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    const short = item.id.slice(3, 11);
    const r = await command(store, word, [short]);
    const text = r.out.join("\n");
    expect(text).not.toMatch(/controller|poll|wi_[0-9a-f]{8}/i);
    expect(text.match(/task show/g)?.length ?? 0).toBeLessThanOrEqual(1);
    if (word !== "merge") expect(r.out[0]).toMatch(new RegExp(`^stored \`/${word}\` for ${short} as .* \\(command \\d+\\); the factory applies it shortly\\.$`));
  });

  it("task show prints a stored refusal's time as a short local time, not an ISO timestamp", async () => {
    const { store } = await newStore();
    const item = await itemAtSpec(store);
    await store.recordItemMessage({ work_item_id: item.id, marker: "<!-- factory:refused:r1 -->", body: "not now" });
    const r = await command(store, "task", ["show", item.id]);
    const text = r.out.join("\n");
    expect(text).toContain("not now");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("task create prints the ID, the short ID, the link on ui.port, then the next step", async () => {
    const { store } = await newStore();
    await itemAtSpec(store);
    await saveProjectLabel(store, { key: PROJECT_KEY, label: "github.com/o/r" }); // the configured repo's project
    const body = join(tempDir("sf-body-"), "body.md");
    writeFileSync(body, "the body\n");
    const r = await command(store, "task", ["create", "--title", "t", "--body-file", body], { port: 5123 });
    expect(r.code).toBe(0);
    expect(r.out).toEqual([r.out[0], r.out[0]!.slice(3, 11), `http://127.0.0.1:5123/app/items/${r.out[0]}`, "triage queued; you'll be asked to approve the plan"]);
    expect(await store.getWorkItem(r.out[0] as WorkItemId)).not.toBeNull();
  });
});
