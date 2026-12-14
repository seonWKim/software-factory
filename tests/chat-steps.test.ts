// The labels of a chat turn's steps (design 04-chat-agent): plain words written on the server, never a tool or field name.

import { describe, expect, it } from "vitest";
import { errorOf, failedLabel, stepLabel } from "../src/core/chat-steps.js";

const call = (name: string, args: object = {}) => ({ name, arguments: JSON.stringify(args) });
const TOOLS = ["list_areas", "list_features", "get_feature", "get_feature_schema", "call_feature", "context_search", "context_read", "add_task", "build_change", "revise_build", "plugins_import", "suggestion_answer", "computer_goal", "appearance_set", "remember_rule", "call_write", "made_up_tool"];

describe("stepLabel", () => {
  it("counts the rows a read of work items returned", () => {
    expect(stepLabel(call("call_feature", { id: "items.list" }), { items: [1, 2, 3] })).toBe("Read 3 work items");
    expect(stepLabel(call("call_feature", { id: "items.list" }), { items: [1] })).toBe("Read 1 work item");
    expect(stepLabel(call("call_feature", { id: "items.list" }))).toBe("Reading work items");
  });

  it("names Settings and a task by what the owner calls them", () => {
    expect(stepLabel(call("call_feature", { id: "settings.list" }), { settings: [] })).toBe("Read Settings");
    expect(stepLabel(call("add_task"), { outcome: "added" })).toBe("Added a task");
  });

  it("calls a tool it does not know a tool, and a feature it does not know data", () => {
    expect(stepLabel(call("made_up_tool"), {})).toBe("Used a tool");
    expect(stepLabel(call("call_feature", { id: "zzz.thing" }), {})).toBe("Read your data");
  });

  it("never carries a tool, feature or field name, running, done or failed", () => {
    for (const name of TOOLS) {
      for (const label of [stepLabel(call(name, { id: "items.list" })), stepLabel(call(name, { id: "items.list" }), { items: [] }), failedLabel(call(name, { id: "items.list" }))]) {
        expect(label, `${name}: ${label}`).not.toMatch(/[a-z]+_[a-z_]+|\w+\.\w+/);
        expect(label.toLowerCase()).not.toContain(name.replace(/_/g, " "));
      }
    }
  });

  it("a failed step reads in words, and its error is read from the tool's result", () => {
    expect(failedLabel(call("call_feature", { id: "settings.list" }))).toBe("Reading Settings failed");
    expect(errorOf(JSON.stringify({ error: "403 forbidden" }))).toBe("403 forbidden");
    expect(errorOf(JSON.stringify({ items: [] }))).toBeUndefined();
  });
});
