import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorAgent } from "../src/coordinator/agent.js";
import type { WorkItem } from "../src/shared/types.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { RoutedScheduleAction } from "../src/impl/schedule-action/routed-action.js";
import { READ_TOOLS } from "../src/worker/index.js";
import { agentAction } from "../src/controller/units/schedule/plugins/agent/agent-action.js";
import { FakeRunner, FakeSandbox } from "./helpers/fakes/runner.js";
import { pipeline } from "./helpers/harness.js";
import { load, rewrite, root } from "./helpers/extra-deny-paths.js";

afterEach(() => vi.unstubAllEnvs());

describe("every consumer of deny_paths", () => {
  it("the triage, implement and review runs get the extra entries from the loaded list", async () => {
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    const { config } = await load(dir);
    const f = await pipeline({ config: { deny_paths: config.deny_paths } });
    await f.submit();
    await f.step();
    for (const role of ["triage", "implement", "review"] as const) {
      const spec = f.runner.specs.find((s) => s.role === role);
      expect(spec?.deny_paths, role).toEqual(config.deny_paths);
      expect(spec?.deny_paths, role).toContain(join(outside, "private"));
    }
  });

  it("a schedule's agent and the coordinator agent get the extra entries from the loaded list", async () => {
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    const loaded = await load(dir);
    const runner = new FakeRunner({ triage: () => ({ output: { actions: [] } }) });
    const scanner = new PatternEgressScanner(async () => []);
    const routed = new RoutedScheduleAction({ loaded, store: {} as never, runner, sandbox: new FakeSandbox(), tools: READ_TOOLS, scanner, project: "p", routes: { agent: agentAction } } as never);
    await (routed as unknown as { ask: (s: unknown, at: string, i: { prompt: string }) => Promise<unknown> }).ask({ id: "sch_a" }, "2026-12-01T00:00:00.000Z", { prompt: "look" });
    const agent = coordinatorAgent({ runner, sandbox: new FakeSandbox(), scanner, storage: null, tools: READ_TOOLS, config: loaded.config, prompt: async () => "decide" });
    await agent({ cycle_id: "cy_1", items: [] as WorkItem[] } as never);
    expect(runner.specs.map((s) => s.work_item_id)).toEqual(["schedule:sch_a", "coordinator:cy_1"]);
    for (const spec of runner.specs) expect(spec.deny_paths).toEqual(loaded.config.deny_paths);
    expect(runner.specs.every((s) => s.deny_paths.includes(join(outside, "private")))).toBe(true);
  });
});
