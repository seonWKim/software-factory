import { describe, expect, it } from "vitest";
import { APPROVE_MERGE_KEYS, OWNER_KEYS, PR_ONLY_KEYS, SETTABLE_DEFAULTS, WORKER_KINDS, keyRefusal } from "../src/core/settings.js"; import { GATE_SETTABLE_KEYS, PROJECT_SETTABLE_KEYS, SETTABLE_KEYS } from "../src/shared/settings-keys.js"; import { loosening } from "../src/shared/project-settings.js";
import { loadSettingCatalog } from "../src/runtime/index.js";
import { TASKS_ADD_KEYS } from "../src/runtime/settings/tasks-add-key.setting.js";
import { loosens } from "../src/shared/setting.js";

// RFC 0015 M10: the settings catalog (one `*.setting.ts` per key) and the legacy key lists in src/core/settings.ts,
// which the running resolver still types its values by, say the same thing until that file moves into the runtime.

const catalog = await loadSettingCatalog();
const keys = (pred: (s: ReturnType<typeof catalog.all>[number]) => boolean) => catalog.all().filter(pred).map((s) => s.key).sort();

/** Runtime keys only the dashboard reads, through its own read route, never the resolver (design 02-tasks). */
const DASHBOARD_KEYS: readonly string[] = ["tasks_add_key"];

describe("settings catalog", () => {
  it("holds every settable key (runtime) and every PR-only key (review), and nothing else", () => {
    expect(keys((s) => s.changed_by === "runtime" && !DASHBOARD_KEYS.includes(s.key))).toEqual([...SETTABLE_KEYS].sort());
    expect(keys((s) => s.changed_by === "review")).toEqual([...PR_ONLY_KEYS].sort());
    for (const k of SETTABLE_KEYS) expect(keyRefusal(k), k).toBeNull();
  });

  it("says what the resolver does: defaults, per-project keys, keys that need approve_merge", () => {
    for (const k of SETTABLE_KEYS) expect(catalog.get(k)!.default, k).toEqual(SETTABLE_DEFAULTS[k]);
    expect(keys((s) => s.changed_by === "runtime" && s.scope === "project")).toEqual([...PROJECT_SETTABLE_KEYS].sort());
    expect(keys((s) => s.change_needs === "approve_merge")).toEqual([...APPROVE_MERGE_KEYS].sort());
  });

  it("keeps each owner-only key runtime and global with no grant beyond the owner; only permission_mode is tighten-only", () => {
    for (const k of OWNER_KEYS) {
      const s = catalog.get(k)!;
      // permission_mode is the one owner key checked as tighten-only: a set toward full needs approve_merge.
      expect(s, k).toMatchObject({ changed_by: "runtime", scope: "global", direction: k === "permission_mode" ? "tighten-only" : "free" });
      expect(s.change_needs, k).toBeUndefined();
    }
    expect(OWNER_KEYS).toContain("integrations");
    expect(OWNER_KEYS).toContain("permission_mode");
    expect(catalog.get("plugins")!.changed_by).toBe("review");
  });

  it("holds tasks_add_key, a global dashboard setting with the choices enter (default) and cmd-enter", () => {
    expect(catalog.get("tasks_add_key")).toMatchObject({ type: "enum", default: "enter", changed_by: "runtime", scope: "global", direction: "free" });
    expect(TASKS_ADD_KEYS).toEqual(["enter", "cmd-enter"]);
    for (const k of DASHBOARD_KEYS) expect(SETTABLE_KEYS as readonly string[], k).not.toContain(k);
  });

  it("holds worker_kinds, a global runtime list of the worker, free, defaulting to every claimable kind", () => {
    expect(catalog.get("worker_kinds")).toMatchObject({ owner: "worker", type: "list", changed_by: "runtime", scope: "global", direction: "free", default: [...WORKER_KINDS] });
    expect(WORKER_KINDS).toEqual(expect.arrayContaining(["screenshot", "judge", "routine"]));
    expect(SETTABLE_DEFAULTS.worker_kinds).toEqual([...WORKER_KINDS]);
  });

  it("orders each per-project gate as the resolver's tighten-only check does", () => {
    for (const k of GATE_SETTABLE_KEYS) {
      const s = catalog.get(k)!;
      for (const v of [2, 3, 4]) expect(loosens(s, v, 3) === null, `${k} ${v}`).toBe(loosening(k, v, 3) === null);
    }
  });

  it("describes every key in one plain sentence of at most 100 characters, apart from when it applies", () => {
    for (const s of catalog.all()) {
      expect(s.description, s.key).toMatch(/^[A-Z][^\n]*\.$/);
      expect(s.description.length, s.key).toBeLessThanOrEqual(100);
      if (s.applies !== null) expect(s.description, s.key).not.toContain(s.applies);
    }
  });
});
