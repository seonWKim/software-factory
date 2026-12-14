// The chat sets the appearance (design 04-chat-agent, 08-settings; phase 2 of 3 of the Themes feature): "use Nord" in
// the chat calls appearance_set, the write `appearance set` through authorizeWrite as the owner; run in full through
// the registry's callWrite of appearance.write, held in ask_all and ask_irreversible and confirmed through
// HELD_CAPABILITIES. Driven through chat.send with a scripted model and a SQLite store in memory; no live model call.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { CHAT_APPEARANCE, CHAT_WRITES, OwnerAuth } from "../src/core/authorize.js";
import { appearanceOfWords } from "../src/core/chat-appearance.js";
import { type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import type { UserId } from "../src/shared/types.js";
import type { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import type { ServerDeps } from "../src/ui/server.js";
import { effectiveGlobal } from "../src/ui/settings-api.js";
import { Withholder } from "../src/ui/withhold.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

type Mode = (typeof PERMISSION_MODES)[number];
const OWNER = "local:owner@example.com" as UserId;

/** A model that calls appearance_set once with `args`, then replies with the tool's result as JSON. */
function setter(args: Record<string, unknown>): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const last = req.messages.at(-1)!;
      const step: Pick<LLMResponse, "text" | "tool_calls"> = last.role === "tool"
        ? { text: last.content }
        : { text: "", tool_calls: [{ id: `c_${seen.length}`, name: "appearance_set", arguments: JSON.stringify(args) }] };
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...step };
    },
  };
}

async function setup(mode: Mode | null) {
  const clock = new FakeClock("2026-12-12T10:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  if (mode) await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
  const deps = (llm: LLMProvider | null, actor: UserId | null = OWNER) =>
    ({ store, scanner: cleanScanner, clock, commands: { actor, source: "environment", token: "" }, settings: { ask: { llm, log: silent } } }) as unknown as ServerDeps;
  const send = async (llm: LLMProvider, text: string, actor: UserId | null = OWNER) =>
    (await registryWrite(REGISTRY, deps(llm, actor), "/api/v1/chat/send", { text }, new Withholder(cleanScanner))).value as { outcome: string; reply?: string; held?: { id: string; tool: string }[] };
  const appearance = async () => (await effectiveGlobal(deps(null), "appearance")).value;
  return { store, clock, send, appearance };
}

describe("appearance_set, the chat's appearance write", () => {
  it("is a chat write, offered with mode, theme and see_through when chat.send has an acting owner, and not without one", async () => {
    expect(CHAT_WRITES).toContainEqual(CHAT_APPEARANCE);
    const h = await setup("full");
    const llm = setter({ theme: "nord" });
    await h.send(llm, "use Nord");
    const offered = llm.seen[0]!.tools!.find((t) => t.name === "appearance_set");
    expect(offered?.parameters).toMatchObject({ properties: { mode: { enum: ["system", "light", "dark"] }, theme: { enum: expect.arrayContaining(["nord", "rose-pine"]) }, see_through: { type: "boolean" } } });
    const none = setter({ theme: "nord" });
    await h.send(none, "use Nord", null);
    expect(none.seen[0]!.tools!.map((t) => t.name)).not.toContain("appearance_set");
  });

  it("in full, \"use Nord\" sets the theme through appearance.write and keeps the other fields", async () => {
    const h = await setup("full");
    const r = await h.send(setter({ theme: "nord" }), "use Nord");
    expect(r.outcome).toBe("answered");
    expect(await h.appearance()).toEqual({ mode: "system", theme: "nord", see_through: false });
    expect((await h.store.listSettingOverrides()).find((o) => o.key === "appearance")?.set_by).toBe(OWNER);
  });

  it("refuses an unknown theme or no field before the gate, storing nothing", async () => {
    const h = await setup("full");
    for (const [args, error] of [[{ theme: "solarized" }, /theme must be one of/], [{}, /name at least one of/]] as const) {
      expect((await h.send(setter(args), "make it pretty")).reply).toMatch(error);
    }
    expect((await h.store.listCliCommandsAfter(0, 100)).filter((c) => c.command === "appearance set")).toEqual([]);
    expect(await h.appearance()).toEqual({ mode: "system", theme: "gongbang", see_through: false });
  });

  it.each([["ask_all"], ["ask_irreversible"], [null]] as const)("in %s, is held and changes nothing; confirm <id> sets it through appearance.write", async (mode) => {
    const h = await setup(mode);
    const r = await h.send(setter({ mode: "dark", theme: "gruvbox", see_through: true }), "dark gruvbox, see-through");
    expect(r.held).toEqual([{ id: expect.stringMatching(/^hw_/), tool: "appearance_set", summary: "mode dark, theme gruvbox, see through true" }]);
    expect(await h.appearance()).toEqual({ mode: "system", theme: "gongbang", see_through: false });
    const held = (await h.store.listHeldWrites(100)).filter((w) => w.command === "appearance set");
    expect(held.map((w) => [w.args, w.actor])).toEqual([[["--mode", "dark", "--theme", "gruvbox", "--see-through", "true"], OWNER]]);
    const controller = new ControllerRole({ store: h.store, source: new FakeSource(), auth: new OwnerAuth(h.store), clock: h.clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
    const cli: LocalCliDeps = { answers: { split: splitAnswers, detail: answersDetail }, store: h.store, identity: { user: OWNER, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "", newId: () => "k1" };
    await runLocalCli(cli, { action: "confirm_held", held: held[0]!.id });
    await controller.tickCommands();
    expect(await h.appearance()).toEqual({ mode: "dark", theme: "gruvbox", see_through: true });
    expect((await h.store.getHeldWrite(held[0]!.id))?.status).toBe("confirmed");
  });

  it("reads a held write's words back as appearance.write's input", () => {
    expect(appearanceOfWords(["--theme", "nord"])).toEqual({ theme: "nord" });
    expect(appearanceOfWords(["--mode", "light", "--see-through", "false"])).toEqual({ mode: "light", see_through: false });
  });
});
