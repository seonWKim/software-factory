import { describe, expect, it } from "vitest";
import { authorizeWrite, CHAT_CALL_WRITE, permissionGate } from "../src/core/authorize.js";
import type { PermissionMode } from "../src/shared/stores/permission-mode.js";

const MODES: PermissionMode[] = ["ask_all", "ask_irreversible", "full"];
const gate = (mode: PermissionMode, capability: string, reversible = true, without_asking?: boolean) =>
  permissionGate({
    mode, reversible, origin: "agent", in_chat_turn: true, command: CHAT_CALL_WRITE.command, chat_tool: CHAT_CALL_WRITE.tool, capability,
    ...(without_asking !== undefined && { without_asking }),
  }).outcome;

describe("chat call_write of schedules.*", () => {
  it.each(["add", "edit", "pause", "resume", "enable", "run", "delete"])("holds schedules.%s in every mode", (name) => {
    for (const mode of MODES) {
      expect(gate(mode, `schedules.${name}`)).toBe("hold");
      expect(gate(mode, `schedules.${name}`, true, true)).toBe("hold");
    }
  });
  it.each(["draft", "improve"])("runs schedules.%s in every mode", (name) => {
    for (const mode of MODES) expect(gate(mode, `schedules.${name}`, false)).toBe("run");
  });
  it("keeps the mode rule for another capability", () => {
    expect(gate("full", "items.list", true, true)).toBe("run");
    expect(gate("full", "items.list")).toBe("hold");
    expect(gate("ask_all", "items.list")).toBe("hold");
  });
  it("stores no row for draft and improve, and one for another run write", async () => {
    const rows: string[] = [];
    const deps = {
      store: {
        listSettingOverrides: async () => [],
        holdWrite: async () => { throw new Error("not held"); },
        recordAgentWrite: async (r: { args: readonly string[] }) => { rows.push(r.args.join(" ")); },
      },
      scanner: { scan: async () => ({ clean: true }) },
    } as unknown as Parameters<typeof authorizeWrite>[0];
    const req = (capability: string) => ({
      command: CHAT_CALL_WRITE.command, args: [capability], actor: "u" as never, origin: "agent" as const, in_chat_turn: true,
      chat_tool: CHAT_CALL_WRITE.tool, capability, reversible: true, key: `k-${capability}`,
    });
    for (const c of ["schedules.draft", "schedules.improve"]) expect((await authorizeWrite(deps, req(c))).outcome).toBe("run");
    expect(rows).toEqual([]);
    expect((await authorizeWrite(deps, req("items.list"))).outcome).toBe("run");
    expect(rows).toEqual(["items.list"]);
  });
});
