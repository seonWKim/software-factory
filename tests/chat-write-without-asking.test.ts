import { describe, expect, it } from "vitest";
import { CHAT_DENIED, CHAT_WRITE_DENIED, permissionGate } from "../src/core/authorize.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";

// call_write in `full` holds unless the capability declares `without_asking` (design 08-permissions).

const gate = (mode: (typeof PERMISSION_MODES)[number], capability: string | undefined, extra: { reversible?: boolean; without_asking?: boolean } = {}) =>
  permissionGate({
    mode, reversible: extra.reversible, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write",
    ...(capability !== undefined && { capability }), ...(extra.without_asking !== undefined && { without_asking: extra.without_asking }),
  });

describe("call_write and without_asking", () => {
  it("refuses the four chat capabilities in every mode", () => {
    for (const id of ["chat.held", "chat.command", "chat.send", "chat.continue"]) {
      expect(CHAT_DENIED).toContain(id);
      for (const mode of PERMISSION_MODES) expect(gate(mode, id, { without_asking: true })).toEqual({ outcome: "refuse", reason: CHAT_WRITE_DENIED });
    }
  });

  it("holds land.branch, standing.write and coordinator.answer in full, and in ask modes", () => {
    for (const id of ["land.branch", "standing.write", "coordinator.answer"]) {
      for (const mode of PERMISSION_MODES) expect(gate(mode, id)).toEqual({ outcome: "hold" });
    }
  });

  it("holds a capability that declares nothing in full, even a reversible one", () => {
    expect(gate("full", "notes.any")).toEqual({ outcome: "hold" });
    expect(gate("full", "contexts.set", { reversible: true })).toEqual({ outcome: "hold" });
    expect(gate("full", "tasks.build", { without_asking: false })).toEqual({ outcome: "hold" });
  });

  it("runs in full when the capability declares without_asking; the ask modes decide as before", () => {
    expect(gate("full", "notes.any", { without_asking: true })).toEqual({ outcome: "run" });
    expect(gate("ask_all", "notes.any", { without_asking: true })).toEqual({ outcome: "hold" });
    expect(gate("ask_irreversible", "notes.any", { without_asking: true })).toEqual({ outcome: "hold" });
    expect(gate("ask_irreversible", "notes.any", { without_asking: true, reversible: true })).toEqual({ outcome: "run" });
  });

  it("holds contexts.set in ask_irreversible now that it declares nothing reversible", () => {
    expect(gate("ask_irreversible", "contexts.set")).toEqual({ outcome: "hold" });
  });
});
