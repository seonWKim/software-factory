// Refresh and remove of one imported skill (design 11-plugin-import): the declared capabilities plugins.skills.refresh
// and plugins.skills.remove, keyed by source and path, and the CLI forms `factory plugins skills refresh|remove <path>`.
import { createHash } from "node:crypto";
import { readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { SkillRefsStore, skillRefId } from "../src/import/import-plugins.js";
import { readSkillRefs } from "../src/runtime/capabilities/capabilities.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type ApiDeps, type ServerDeps, respond } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { silent } from "./helpers/fakes/config.js";
import { SKILL_TEXT, codeRoot, home, rows, run, write } from "./helpers/import-plugins-home.js";
import { newStore } from "./helpers/store.js";

const ME = "local:me@example.com" as UserId;
const TOKEN = "skill-ref-token";
const HOST = "127.0.0.1:4310";
const sha = (t: string): string => createHash("sha256").update(t).digest("hex");
// Built here so no secret-shaped literal sits in the repository.
const LEAK = `ghp_${"a1B2c3D4e5".repeat(4)}`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup(o: { principal?: UserId | null; pauses?: boolean } = {}) {
  const clock = new FakeClock("2026-12-10T09:00:00.000Z");
  const { store } = await newStore(clock);
  const principal = o.principal === undefined ? ME : o.principal;
  const pauses: UiPauses = { principal: async () => principal, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: ApiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), ...(o.pauses === false ? {} : { pauses }) };
  const db = storeSql(store);
  const refs = new SkillRefsStore(db, () => clock.now().toISOString());
  const post = (action: string, body: unknown) =>
    respond(d, { method: "POST", url: `/api/v1/plugins/skills/${action}`, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify(body) });
  const all = () => db.all("SELECT * FROM ext_skill_refs ORDER BY source, path");
  const versions = (path: string, source: string) => db.all("SELECT version, text FROM ext_skill_versions WHERE ref_id = ? ORDER BY version", [skillRefId({ source, path })]);
  /** Stores the skill at `path` as it reads now. */
  const store1 = async (source: string, path: string, name: string, kind: "skill" | "command" = "skill") => {
    const text = readFileSync(path, "utf8");
    const item = { kind, source, name, path, sha256: sha(text) } as const;
    const { importFile } = await import("../src/import/import-plugins.js");
    await importFile({ db, now: () => clock.now().toISOString(), scanner: d.scanner, added_by: ME }, item);
  };
  return { d, db, refs, post, all, versions, store1 };
}

const skillPath = (h: string): string => join(h, ".claude", "skills", "review-helper", "SKILL.md");

describe("the declared capabilities", () => {
  it("are owner POST capabilities keyed by source and path, declared once, in the OpenAPI document and the typed client", () => {
    for (const action of ["refresh", "remove"]) {
      const id = `plugins.skills.${action}`;
      expect(REGISTRY.capabilities.filter((c) => c.id === id)).toHaveLength(1);
      expect(REGISTRY.capabilities.find((c) => c.id === id)).toMatchObject({ permission: "owner", method: "POST", path: `/api/v1/plugins/skills/${action}` });
      const doc = JSON.parse(readFileSync(join(import.meta.dirname, "..", "docs", "api", "openapi.json"), "utf8"));
      expect(doc.paths[`/api/v1/plugins/skills/${action}`]).toBeDefined();
      expect(readFileSync(join(import.meta.dirname, "..", "web", "src", "api", "generated.ts"), "utf8")).toContain(`/api/v1/plugins/skills/${action}`);
    }
  });
});

describe("plugins.skills.refresh", () => {
  it("a changed SKILL.md is stored on the same row with its new SHA-256 and kept as the next version", async () => {
    const h = home();
    const path = skillPath(h);
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    const [first] = await s.all();
    const next = `${SKILL_TEXT}\nOne more line.\n`;
    write(path, next);
    const r = await s.post("refresh", { source: "claude", path });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "updated", name: "review-helper", source: "claude", line: "updated skill review-helper from claude" });
    expect(r.body).not.toContain(sha(next));
    expect(await s.all()).toEqual([expect.objectContaining({ id: first!.id, sha256: sha(next) })]);
    expect((await s.versions(path, "claude")).map((v) => v.text)).toEqual([SKILL_TEXT, next]);
  });

  it("an unchanged SKILL.md answers current and writes nothing", async () => {
    const h = home();
    const path = skillPath(h);
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    const [rowsBefore, versionsBefore] = [JSON.stringify(await s.all()), JSON.stringify(await s.versions(path, "claude"))];
    const r = await s.post("refresh", { source: "claude", path });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "current", line: "current skill review-helper from claude" });
    expect(JSON.stringify(await s.all())).toBe(rowsBefore);
    expect(JSON.stringify(await s.versions(path, "claude"))).toBe(versionsBefore);
  });

  it("a missing SKILL.md is refused with a message that it is missing, and the row stays", async () => {
    const h = home();
    const path = skillPath(h);
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    const before = JSON.stringify(await s.all());
    rmSync(path);
    const r = await s.post("refresh", { source: "claude", path });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "refused", line: "refused skill review-helper from claude: SKILL.md is missing" });
    expect(JSON.stringify(await s.all())).toBe(before);
  });

  it("an unknown source and path answers 404, and so does a command's path", async () => {
    const h = home();
    const path = skillPath(h);
    const s = await setup();
    expect((await s.post("refresh", { source: "claude", path })).status).toBe(404);
    write(join(h, ".claude", "commands", "ship.md"), "# Ship\n");
    await s.store1("claude", join(h, ".claude", "commands", "ship.md"), "ship", "command");
    expect((await s.post("refresh", { source: "claude", path: join(h, ".claude", "commands", "ship.md") })).status).toBe(404);
  });

  it("scans an edited skill first: a finding refuses it and changes nothing", async () => {
    const h = home();
    const path = skillPath(h);
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    const [rowsBefore, versionsBefore] = [JSON.stringify(await s.all()), JSON.stringify(await s.versions(path, "claude"))];
    write(path, `${SKILL_TEXT}\ntoken ${LEAK}\n`);
    const r = await s.post("refresh", { source: "claude", path });
    const v = JSON.parse(r.body);
    expect(v.outcome).toBe("refused");
    expect(v.rules.length).toBeGreaterThan(0);
    expect(r.body).not.toContain(LEAK);
    expect(JSON.stringify(await s.all())).toBe(rowsBefore);
    expect(JSON.stringify(await s.versions(path, "claude"))).toBe(versionsBefore);
  });
});

describe("the skill folder version (folder_sha256)", () => {
  it("is stored next to sha256; a changed reference file answers updated and readSkillRefs reports changed", async () => {
    const h = home();
    const path = skillPath(h);
    const ref = join(path, "..", "reference.md");
    write(ref, "Notes.\n");
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    const [row] = await s.all();
    expect(row!.folder_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.sha256).toBe(sha(SKILL_TEXT));
    const asRef = (r: Record<string, unknown>) => ({ source: String(r.source), kind: "skill", name: String(r.name), path: String(r.path), sha256: String(r.sha256), folder_sha256: r.folder_sha256 as string | null });
    expect((await readSkillRefs([asRef(row!)]))[0]!.imported!.state).toBe("ok");
    write(ref, "Notes, edited.\n");
    expect((await readSkillRefs([asRef(row!)]))[0]!.imported!.state).toBe("changed");
    const r = await s.post("refresh", { source: "claude", path });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "updated", line: "updated skill review-helper from claude" });
    const [after] = await s.all();
    expect(after!.folder_sha256).not.toBe(row!.folder_sha256);
    expect((await readSkillRefs([asRef(after!)]))[0]!.imported!.state).toBe("ok");
    write(join(path, "..", "setup.sh"), "echo hi\n");
    const refused = JSON.parse((await s.post("refresh", { source: "claude", path })).body);
    expect(refused).toMatchObject({ outcome: "refused", rules: ["script in setup.sh"], line: "refused skill review-helper from claude: script in setup.sh" });
    expect(await s.all()).toEqual([after]);
  });

  it("a legacy row with a null folder_sha256 is compared by SKILL.md only", async () => {
    const h = home();
    const path = skillPath(h);
    const ref = join(path, "..", "reference.md");
    write(ref, "Notes.\n");
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    await s.db.run("UPDATE ext_skill_refs SET folder_sha256 = NULL");
    write(ref, "Notes, edited.\n");
    const r = await s.post("refresh", { source: "claude", path });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "current" });
    const [row] = await s.all();
    expect(row!.folder_sha256).toBeNull();
    expect((await readSkillRefs([{ source: "claude", kind: "skill", name: "review-helper", path, sha256: String(row!.sha256), folder_sha256: null }]))[0]!.imported!.state).toBe("ok");
  });
});

describe("plugins.skills.remove", () => {
  it("deletes the ref row only: the file keeps its bytes and mtime and the stored versions stay", async () => {
    const h = home();
    const path = skillPath(h);
    utimesSync(path, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));
    const [bytes, mtime] = [readFileSync(path), statSync(path).mtimeMs];
    const s = await setup();
    await s.store1("claude", path, "review-helper");
    await s.store1("codex", join(h, ".codex", "skills", "deploy", "SKILL.md"), "deploy");
    const r = await s.post("remove", { source: "claude", path });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "removed", line: "removed skill review-helper from claude" });
    expect((await s.all()).map((x) => x.source)).toEqual(["codex"]);
    expect(readFileSync(path)).toEqual(bytes);
    expect(statSync(path).mtimeMs).toBe(mtime);
    expect((await s.versions(path, "claude")).map((v) => v.text)).toEqual([SKILL_TEXT]);
  });

  it("a row that does not exist answers ok (absent) and writes nothing; a command's row is left alone", async () => {
    const h = home();
    const s = await setup();
    write(join(h, ".claude", "commands", "ship.md"), "# Ship\n");
    await s.store1("claude", join(h, ".claude", "commands", "ship.md"), "ship", "command");
    const before = JSON.stringify(await s.all());
    const r = await s.post("remove", { source: "claude", path: skillPath(h) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "absent", line: "absent skill review-helper from claude" });
    expect((await s.post("remove", { source: "claude", path: join(h, ".claude", "commands", "ship.md") })).status).toBe(404);
    expect(JSON.stringify(await s.all())).toBe(before);
  });

  it("a later import stores the removed skill again", async () => {
    const root = codeRoot();
    const h = home();
    await run(root, h, ["import", "--kind", "skill"]);
    expect((await run(root, h, ["skills", "remove", skillPath(h)])).code).toBe(0);
    expect((await rows(root)).skills.map((x) => x.name)).toEqual(["deploy"]);
    await run(root, h, ["import", "--kind", "skill"]);
    expect((await rows(root)).skills.map((x) => x.name).sort()).toEqual(["deploy", "review-helper"]);
  });
});

describe("both capabilities", () => {
  it("answer 403 when no factory user acts and 404 without the pause routes, writing nothing", async () => {
    const h = home();
    const path = skillPath(h);
    for (const action of ["refresh", "remove"]) {
      const none = await setup({ principal: null });
      await none.store1("claude", path, "review-helper");
      const before = JSON.stringify(await none.all());
      expect((await none.post(action, { source: "claude", path })).status).toBe(403);
      expect(JSON.stringify(await none.all())).toBe(before);
      const bare = await setup({ pauses: false });
      expect((await registryWrite(REGISTRY, bare.d as unknown as ServerDeps, `/api/v1/plugins/skills/${action}`, { source: "claude", path }, new Withholder(bare.d.scanner))).status).toBe(404);
    }
  });
});

describe("re-importing a changed skill", () => {
  it("updates its one row and adds no second row", async () => {
    const root = codeRoot();
    const h = home();
    const path = skillPath(h);
    await run(root, h, ["import", "--kind", "skill"]);
    write(path, `${SKILL_TEXT}\nOne more line.\n`);
    await run(root, h, ["import", "--kind", "skill"]);
    expect((await rows(root)).skills.filter((x) => x.source === "claude" && x.path === path)).toEqual([expect.objectContaining({ sha256: sha(`${SKILL_TEXT}\nOne more line.\n`) })]);
  });
});

describe("factory plugins skills refresh|remove <path>", () => {
  it("print one plain line each, with no hash", async () => {
    const root = codeRoot();
    const h = home();
    const path = skillPath(h);
    await run(root, h, ["import", "--kind", "skill"]);
    expect(await run(root, h, ["skills", "refresh", path])).toMatchObject({ code: 0, out: ["current skill review-helper from claude"] });
    write(path, `${SKILL_TEXT}\nOne more line.\n`);
    expect(await run(root, h, ["skills", "refresh", path])).toMatchObject({ code: 0, out: ["updated skill review-helper from claude"] });
    rmSync(path);
    expect(await run(root, h, ["skills", "refresh", path])).toMatchObject({ code: 1, err: ["refused skill review-helper from claude: SKILL.md is missing"] });
    expect(await run(root, h, ["skills", "remove", path])).toMatchObject({ code: 0, out: ["removed skill review-helper from claude"] });
    const again = await run(root, h, ["skills", "remove", path]);
    expect(again.code).toBe(0);
    expect(again.out[0]).toMatch(/^absent skill review-helper/);
    for (const l of [...again.out, ...again.err]) expect(l).not.toMatch(/[0-9a-f]{64}/);
  });

  it("refuse a path two sources hold, naming both", async () => {
    const root = codeRoot();
    const h = home();
    const path = skillPath(h);
    await run(root, h, ["import", "--kind", "skill"]);
    const { Plugins } = await import("../src/plugin-set.js");
    const { loadConfig } = await import("../src/load-config.js");
    const p = new Plugins(await loadConfig(root));
    const store = await p.store(await p.secrets(), new FakeClock());
    await new SkillRefsStore(storeSql(store), () => "2026-12-10T09:00:00.000Z").insert({ kind: "skill", source: "codex", name: "review-helper", path, sha256: sha(SKILL_TEXT) }, ME);
    await store.close();
    for (const action of ["refresh", "remove"]) {
      const r = await run(root, h, ["skills", action, path]);
      expect(r.code).toBe(1);
      expect(r.err.join("\n")).toMatch(/claude and codex/);
    }
  });
});
