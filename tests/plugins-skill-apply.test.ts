// Where an imported skill applies (design 11-plugin-import): the declared capability plugins.skills.apply, its
// validation, the migration's columns and the CLI form `factory plugins skills apply <path> --run <kind,...> [--files <glob,...>]`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { importFile } from "../src/import/import-plugins.js";
import { COMMAND_TABLE } from "../src/shared/command-table.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type ApiDeps, type ServerDeps, respond } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { silent } from "./helpers/fakes/config.js";
import { codeRoot, home, run, write } from "./helpers/import-plugins-home.js";
import { newStore } from "./helpers/store.js";

const ME = "local:me@example.com" as UserId;
const TOKEN = "skill-apply-token";
const HOST = "127.0.0.1:4310";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup(o: { principal?: UserId | null; pauses?: boolean } = {}) {
  const clock = new FakeClock("2026-12-14T09:00:00.000Z");
  const { store } = await newStore(clock);
  const principal = o.principal === undefined ? ME : o.principal;
  const pauses: UiPauses = { principal: async () => principal, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: ApiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), ...(o.pauses === false ? {} : { pauses }) };
  const db = storeSql(store);
  const post = (body: unknown) =>
    respond(d, { method: "POST", url: "/api/v1/plugins/skills/apply", host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify(body) });
  const all = () => db.all("SELECT * FROM ext_skill_refs ORDER BY source, path");
  const store1 = async (source: string, path: string, name: string, kind: "skill" | "command" = "skill") => {
    const sha256 = createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
    await importFile({ db, now: () => clock.now().toISOString(), scanner: d.scanner, added_by: ME }, { kind, source, name, path, sha256 });
  };
  return { d, post, all, store1 };
}

const skillPath = (h: string): string => join(h, ".claude", "skills", "review-helper", "SKILL.md");
const choice = (path: string, over: Record<string, unknown> = {}) => ({ source: "claude", path, run_kinds: ["implement", "review"], file_patterns: ["src/**"], ...over });

describe("plugins.skills.apply", () => {
  it("is a declared owner POST capability, in the OpenAPI document and the typed client", () => {
    expect(REGISTRY.capabilities.filter((c) => c.id === "plugins.skills.apply")).toHaveLength(1);
    expect(REGISTRY.capabilities.find((c) => c.id === "plugins.skills.apply")).toMatchObject({ permission: "owner", method: "POST", path: "/api/v1/plugins/skills/apply", area: "plugins" });
    const doc = JSON.parse(readFileSync(join(import.meta.dirname, "..", "docs", "api", "openapi.json"), "utf8"));
    expect(doc.paths["/api/v1/plugins/skills/apply"]).toBeDefined();
    expect(readFileSync(join(import.meta.dirname, "..", "web", "src", "api", "generated.ts"), "utf8")).toContain("/api/v1/plugins/skills/apply");
  });

  it("stores the run kinds and file patterns on the named row only and answers applied with a plain line", async () => {
    const h = home();
    const s = await setup();
    await s.store1("claude", skillPath(h), "review-helper");
    await s.store1("codex", join(h, ".codex", "skills", "deploy", "SKILL.md"), "deploy");
    const r = await s.post(choice(skillPath(h), { run_kinds: ["review", "implement", "review"] }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ outcome: "applied", name: "review-helper", source: "claude", line: "applied skill review-helper from claude: review, implement" });
    const [first, other] = await s.all();
    expect(first).toMatchObject({ source: "claude", run_kinds: JSON.stringify(["review", "implement"]), file_patterns: JSON.stringify(["src/**"]) });
    expect(other).toMatchObject({ source: "codex", run_kinds: null, file_patterns: null });
  });

  it("an empty run_kinds applies to no run and an empty file_patterns to every file", async () => {
    const h = home();
    const s = await setup();
    await s.store1("claude", skillPath(h), "review-helper");
    const r = await s.post(choice(skillPath(h), { run_kinds: [], file_patterns: [] }));
    expect(JSON.parse(r.body).line).toBe("applied skill review-helper from claude: no run");
    expect((await s.all())[0]).toMatchObject({ run_kinds: "[]", file_patterns: "[]" });
  });

  it("a missing row and a command's row answer absent (200) and write nothing", async () => {
    const h = home();
    const s = await setup();
    write(join(h, ".claude", "commands", "ship.md"), "# Ship\n");
    await s.store1("claude", join(h, ".claude", "commands", "ship.md"), "ship", "command");
    const before = JSON.stringify(await s.all());
    const none = await s.post(choice(skillPath(h)));
    expect(none.status).toBe(200);
    expect(JSON.parse(none.body)).toMatchObject({ outcome: "absent", line: "absent skill review-helper from claude" });
    const cmd = await s.post(choice(join(h, ".claude", "commands", "ship.md")));
    expect(JSON.parse(cmd.body).outcome).toBe("absent");
    expect(JSON.stringify(await s.all())).toBe(before);
  });

  it("answers 400 for an unknown run kind or a bad pattern, naming it, and writes nothing", async () => {
    const h = home();
    const s = await setup();
    await s.store1("claude", skillPath(h), "review-helper");
    const before = JSON.stringify(await s.all());
    const kind = await s.post(choice(skillPath(h), { run_kinds: ["implement", "deploy"] }));
    expect(kind.status).toBe(400);
    expect(kind.body).toContain("deploy");
    const many = await s.post(choice(skillPath(h), { file_patterns: Array.from({ length: 21 }, (_, i) => `f${i}`) }));
    expect(many.status).toBe(400);
    expect((await s.post(choice(skillPath(h), { file_patterns: Array.from({ length: 20 }, (_, i) => `f${i}`) }))).status).toBe(200);
    expect((await s.post(choice(skillPath(h), { run_kinds: "review" }))).status).toBe(400);
    expect((await s.post({ source: "claude", path: "" })).status).toBe(400);
    const bad = await s.post(choice(skillPath(h), { file_patterns: ["src/**", "[z-a]"] }));
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("[z-a]");
  });

  it("answers 403 when no factory user acts and 404 without the pause routes, writing nothing", async () => {
    const h = home();
    const none = await setup({ principal: null });
    await none.store1("claude", skillPath(h), "review-helper");
    const before = JSON.stringify(await none.all());
    expect((await none.post(choice(skillPath(h)))).status).toBe(403);
    expect(JSON.stringify(await none.all())).toBe(before);
    const bare = await setup({ pauses: false });
    expect((await registryWrite(REGISTRY, bare.d as unknown as ServerDeps, "/api/v1/plugins/skills/apply", choice(skillPath(h)), new Withholder(bare.d.scanner))).status).toBe(404);
  });
});

describe("the ext_skill_refs columns", () => {
  it("run_kinds and file_patterns are nullable and the migration adds them without a backfill", async () => {
    const h = home();
    const s = await setup();
    await s.store1("claude", skillPath(h), "review-helper");
    expect((await s.all())[0]).toMatchObject({ run_kinds: null, file_patterns: null });
    const src = readFileSync(join(import.meta.dirname, "..", "src", "state", "migrations", "20261214T1000-state-ext-skill-refs-apply.migration.ts"), "utf8");
    expect(src).toMatch(/ADD COLUMN run_kinds TEXT`/);
    expect(src).toMatch(/ADD COLUMN file_patterns TEXT`/);
    expect(src).not.toMatch(/UPDATE|NOT NULL|DEFAULT/);
  });
});

describe("factory plugins skills apply", () => {
  it("the command-table entry names the capability and the chat form, and is reversible", () => {
    expect(COMMAND_TABLE.find((c) => c.name === "plugins skills apply")).toMatchObject({ who: "owner", group: "plugins", reversible: true, capability: "plugins.skills.apply", chat: "plugins skills apply" });
    const names = COMMAND_TABLE.map((c) => c.name);
    expect(names.indexOf("plugins skills apply")).toBe(names.indexOf("plugins skills remove") + 1);
  });

  it("prints one line, stores the choice, and exits 1 for absent and for any other argument shape", async () => {
    const root = codeRoot();
    const h = home();
    await run(root, h, ["import", "--kind", "skill"]);
    const ok = await run(root, h, ["skills", "apply", skillPath(h), "--run", "implement,review,implement", "--files", "src/**,docs/*.md"]);
    expect(ok.code).toBe(0);
    expect(ok.out).toEqual(["applied skill review-helper from claude: implement, review"]);
    const none = await run(root, h, ["skills", "apply", skillPath(h), "--run", ""]);
    expect(none.out).toEqual(["applied skill review-helper from claude: no run"]);
    const gone = await run(root, h, ["skills", "apply", join(h, "nowhere", "SKILL.md"), "--run", "review"]);
    expect(gone.code).toBe(1);
    expect(gone.err).toEqual(["absent skill nowhere"]);
    for (const args of [["skills", "apply", skillPath(h)], ["skills", "apply", skillPath(h), "--files", "a"], ["skills", "apply", skillPath(h), "--run", "review", "--x"]]) {
      const r = await run(root, h, args);
      expect(r.code).toBe(1);
      expect(r.err.join("\n")).toContain("plugins skills apply <path> --run");
    }
    const bad = await run(root, h, ["skills", "apply", skillPath(h), "--run", "deploy"]);
    expect(bad.code).toBe(1);
    expect(bad.err.join("\n")).toContain("deploy");
  });
});
