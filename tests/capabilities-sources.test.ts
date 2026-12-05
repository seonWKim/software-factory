// The Capabilities section's registry and read API (design 08-settings, 2026-11-13): the skills of the configured skill
// folders, the broker's tools and the provider entries, each with enabled, roles and last used (from stored runs), and
// no secret value in the response. Reading the list writes nothing.

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { SkillRefsStore } from "../src/import/import-plugins.js";
import { REGISTRY } from "../src/plugins.js";
import { readSkills, skillFolderPath, skillVersion } from "../src/runtime/capabilities/capabilities.js";
import { respond } from "../src/ui/server.js";
import { capabilitiesConfig } from "../src/core/config.js";
import { checkConfigKeys } from "../src/config-keys.js";
import { capabilitySources, readCapabilities } from "../src/ui/capabilities-api.js";
import { SECRET, caps, setup, skillFolder, tmp, useTmpDirs } from "./helpers/capabilities.js";
import { newStore } from "./helpers/store.js";

useTmpDirs();

describe("imported skills (ext_skill_refs pointers)", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  type Row = { name: string; source?: string; path?: string; state?: string; description: string | null };

  /** Three imported skills, each pointing at a SKILL.md: one unchanged, one deleted, one edited since import. */
  async function imported() {
    const root = await tmp();
    const t = await setup({ skill_folders: [], tools: [], providers: [] });
    const refs = new SkillRefsStore(storeSql(t.store), () => "2026-11-16T09:00:00.000Z");
    const files: Record<string, string> = {};
    for (const name of ["kept", "gone", "edited"]) {
      const text = `---\nname: ${name}\ndescription: The ${name} skill.\n---\nbody\n`;
      const path = join(root, name, "SKILL.md");
      await mkdir(join(root, name), { recursive: true });
      await writeFile(path, text);
      files[name] = path;
      await refs.insert({ kind: "skill", source: "claude", name, path, sha256: sha(text) }, "local:me");
    }
    await rm(files.gone!);
    await writeFile(files.edited!, "---\ndescription: Edited after import.\n---\n");
    return { ...t, root, files };
  }

  it("each pointer is read from its file now: ok is enabled with its description; missing and changed are listed but not enabled", async () => {
    const t = await imported();
    const skills = (await readCapabilities(t.d, t.settings)).capabilities.filter((c) => c.kind === "skill");
    expect(skills.map((c) => [c.name, c.enabled, c.description, c.imported?.state])).toEqual([
      ["edited", false, null, "changed"],
      ["gone", false, null, "missing"],
      ["kept", true, "The kept skill.", "ok"],
    ]);
    expect(skills.find((c) => c.name === "kept")?.imported).toEqual({ source: "claude", path: t.files.kept, state: "ok" });
  });

  it("GET /api/v1/plugins still answers 200 and shows the missing and changed states on the Skills tab", async () => {
    const t = await imported();
    const r = await respond(t.d, { method: "GET", url: "/api/v1/plugins", host: "127.0.0.1:4310" });
    expect(r.status).toBe(200);
    const skills = JSON.parse(r.body).skills as Row[];
    expect(skills.map((s) => [s.name, s.source, s.path, s.state])).toEqual([
      ["edited", "claude", t.files.edited, "changed"],
      ["gone", "claude", t.files.gone, "missing"],
      ["kept", "claude", t.files.kept, "ok"],
    ]);
    expect(r.body).not.toContain("Edited after import.");
  });

  it("a re-import after a change is the newest pointer for that path, so the skill is ok again", async () => {
    const t = await imported();
    const text = "---\ndescription: Edited after import.\n---\n";
    await new SkillRefsStore(storeSql(t.store), () => "2026-11-16T10:00:00.000Z").insert({ kind: "skill", source: "claude", name: "edited", path: t.files.edited!, sha256: sha(text) }, "local:me");
    const edited = (await readCapabilities(t.d, t.settings)).capabilities.filter((c) => c.name === "edited");
    expect(edited.map((c) => [c.enabled, c.description, c.imported?.state])).toEqual([[true, "Edited after import.", "ok"]]);
  });
});

describe("skill folders", () => {
  it("lists each skill of a configured folder: a subfolder with SKILL.md, or a top-level <name>.md", async () => {
    const a = await skillFolder({ dirs: ["review-checklist", "empty-dir-no-skill"], files: ["release-notes.md", "README.md", "notes.txt"] });
    await rm(join(a, "empty-dir-no-skill", "SKILL.md"));
    const b = await skillFolder({ dirs: ["deploy"] });
    const { d, settings } = await setup({ skill_folders: [a, b], tools: [], providers: [] });
    const skills = (await caps(d, settings)).filter((c) => c.kind === "skill");
    expect(skills.map((s) => [s.name, s.detail, s.enabled])).toEqual([
      ["deploy", b, true],
      ["release-notes", a, true],
      ["review-checklist", a, true],
    ]);
  });

  it("with no folder configured the skill list is empty, and the config loads", async () => {
    expect(capabilitiesConfig({})).toEqual({ skill_folders: [] });
    expect(() => checkConfigKeys({})).not.toThrow();
    const { d, settings } = await setup({ skill_folders: [], tools: [], providers: [] });
    expect((await caps(d, settings)).filter((c) => c.kind === "skill")).toEqual([]);
  });

  it("a configured folder that is missing lists no skill and fails nothing", async () => {
    expect(await readSkills([join(await tmp(), "gone")])).toEqual([]);
  });

  it("checks the block at load: a list of paths, and no other key", () => {
    expect(capabilitiesConfig({ capabilities: { skill_folders: ["~/.claude/skills"] } })).toEqual({ skill_folders: ["~/.claude/skills"] });
    expect(() => checkConfigKeys({ capabilities: { skill_folders: "skills" } })).toThrow(/capabilities.skill_folders must be a list/);
    expect(() => checkConfigKeys({ capabilities: { skill_folder: [] } })).toThrow(/unknown config key "skill_folder" at capabilities.skill_folder/);
    expect(skillFolderPath("~/.claude/skills", "/repo", "/home/me")).toBe("/home/me/.claude/skills");
    expect(skillFolderPath("agent-skills", "/repo", "/home/me")).toBe("/repo/agent-skills");
  });
});

describe("the loaded config's sources", () => {
  const loaded = (root: string, file: Record<string, unknown>, plugins: Record<string, unknown>) =>
    ({
      root, file, registry: REGISTRY, pack_tools: [],
      plugins: { broker: "local", runner: "claude-code", llm: "claude-cli", ...plugins },
      config: { repo: { owner: "o", name: "r", path: "." }, branch_prefix: "factory/" },
    }) as unknown as Parameters<typeof capabilitySources>[0];

  it("reads the broker's tools, each registered runner and LLM plugin, and the skill folders from the root", async () => {
    const root = await tmp();
    const { store } = await newStore(new FakeClock());
    const s = await capabilitySources(loaded(root, { capabilities: { skill_folders: ["skills"] } }, { runners: ["claude-code", "openai-compatible"] }), store);
    expect(s.skill_folders).toEqual([join(root, "skills")]);
    expect(s.tools).toEqual([expect.objectContaining({ name: "git.store_branch", read_only: false, origin: "broker" })]);
    const entry = (i: string, p: string) => s.providers.find((x) => x.interface === i && x.plugin === p);
    expect(entry("runner", "claude-code")).toMatchObject({ selected: true, endpoint: null, models: null });
    expect(entry("runner", "openai-compatible")).toMatchObject({ selected: true });
    expect(entry("llm", "claude-cli")).toMatchObject({ selected: true });
    expect(entry("llm", "openai-compatible")).toMatchObject({ selected: false });
  });

  it("one entry per configured endpoint: its host and its own models, never the URL's user info or path", async () => {
    const root = await tmp();
    const { store } = await newStore(new FakeClock());
    const file = { openai_compatible: { base_url: `https://me:${SECRET}@api.example.com/v1?key=${SECRET}`, models: { cheap: "m-small", standard: "m-mid", strong: "m-big" } } };
    const s = await capabilitySources(loaded(root, file, { runner: "openai-compatible" }), store);
    const p = s.providers.find((x) => x.interface === "runner" && x.plugin === "openai-compatible")!;
    expect(p).toMatchObject({ selected: true, endpoint: "api.example.com", models: { cheap: "m-small", standard: "m-mid", strong: "m-big" } });
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });
});


describe("skillVersion", () => {
  /** A skill folder with `files` (relative path → text). */
  async function folderWith(files: Record<string, string>): Promise<string> {
    const root = await tmp();
    for (const [name, text] of Object.entries(files)) {
      await mkdir(join(root, name, ".."), { recursive: true });
      await writeFile(join(root, name), text);
    }
    return root;
  }

  it("is a SHA-256 over the folder's file names and bytes, the same for the same contents", async () => {
    const files = { "SKILL.md": "---\nname: s\n---\nbody\n", "refs/a.md": "a" };
    const v = await skillVersion(await folderWith(files));
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(await skillVersion(await folderWith(files))).toBe(v);
  });

  it("changes when a file's bytes change, a file is renamed, added or removed", async () => {
    const base = await skillVersion(await folderWith({ "SKILL.md": "one", "refs/a.md": "a" }));
    const others = [
      await skillVersion(await folderWith({ "SKILL.md": "two", "refs/a.md": "a" })),
      await skillVersion(await folderWith({ "SKILL.md": "one", "refs/b.md": "a" })),
      await skillVersion(await folderWith({ "SKILL.md": "one", "refs/a.md": "a", "c.md": "" })),
      await skillVersion(await folderWith({ "SKILL.md": "one" })),
      // A name's bytes moved into the body is another version too.
      await skillVersion(await folderWith({ "SKILL.md": "one", "refs/a.m": "da" })),
    ];
    for (const o of others) expect(o).not.toBe(base);
    expect(new Set(others).size).toBe(others.length);
  });

  it("throws for a folder that cannot be read", async () => {
    await expect(skillVersion(join(await tmp(), "missing"))).rejects.toThrow();
  });
});
