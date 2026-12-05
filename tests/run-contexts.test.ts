// Triage and implement runs read the owner's enabled contexts (design 05-sandbox.md): each one joins the run's
// read-only folders (`readable_paths`), its system prompt names it with the cite rule, a disabled one is in no run,
// one that overlaps a denied path is skipped and logged, and nothing can write into one. Fakes only, no live model.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContexts } from "../src/core/config.js";
import type { ContextEntry } from "../src/shared/config-types.js";
import { Edit, Read, Write } from "../src/worker/tools/index.js";
import { type ToolContext } from "../src/shared/tools/types.js";
import { guardPolicy } from "../src/shared/tools/policy.js";
import { buildHarnessSettings } from "../src/impl/runner/claude-code-runner.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { contextsSentence } from "../src/worker/runs/run-contexts.js";
import { config, prompts } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";

const brain: ContextEntry = { name: "brain", path: "/home/u/Desktop/brain", enabled: true };
const old: ContextEntry = { name: "old-notes", path: "/home/u/old-notes", enabled: false };

async function ran(contexts: readonly ContextEntry[], deny_paths: readonly string[] = config.deny_paths) {
  const f = await pipeline({ config: { contexts, deny_paths: [...deny_paths] } });
  await f.submit();
  await f.step();
  const spec = (role: string) => f.runner.specs.find((s) => s.role === role)!;
  return { f, triage: spec("triage"), implement: spec("implement"), review: spec("review") };
}

describe("a run sees the enabled contexts read-only", () => {
  it("a triage and an implement run list each enabled context in readable_paths; a disabled one is in no run", async () => {
    const other: ContextEntry = { name: "work", path: "/home/u/work-notes", enabled: true };
    const { f, triage, implement } = await ran([brain, old, other]);
    for (const spec of [triage, implement]) {
      expect(spec.readable_paths).toEqual([brain.path, other.path]);
      expect(spec.writable_paths).toEqual([]);
    }
    for (const spec of f.runner.specs) expect(spec.readable_paths ?? []).not.toContain(old.path);
  });

  it("review and other run kinds mount no context", async () => {
    const { review } = await ran([brain]);
    expect(review).not.toHaveProperty("readable_paths");
    expect(review.system_prompt).not.toContain(brain.path);
  });

  it("the triage and implement prompts name each enabled context and the cite rule", async () => {
    const { triage, implement } = await ran([brain, old]);
    for (const spec of [triage, implement]) {
      expect(spec.system_prompt).toContain(`brain (\`${brain.path}\`)`);
      expect(spec.system_prompt).toMatch(/read-only/);
      expect(spec.system_prompt).toMatch(/cite each file you used/);
      expect(spec.system_prompt).not.toContain(old.path);
    }
    expect(triage.system_prompt.startsWith(prompts.triage)).toBe(true);
    expect(implement.system_prompt.startsWith(prompts.implement)).toBe(true);
  });

  it("with no enabled context the prompts and read-only folders are unchanged", async () => {
    const none = await ran([old]);
    const absent = await ran([]);
    expect(none.triage.system_prompt).toBe(prompts.triage);
    expect(none.implement.system_prompt).toBe(prompts.implement);
    expect(absent.triage.system_prompt).toBe(prompts.triage);
    for (const spec of [...none.f.runner.specs, ...absent.f.runner.specs]) expect(spec).not.toHaveProperty("readable_paths");
    expect(contextsSentence([])).toBe("");
  });

  it("a context that overlaps a denied path is not mounted, and the run log names it", async () => {
    const inside: ContextEntry = { name: "secret-notes", path: "/home/u/.config/software-factory/notes", enabled: true };
    const { f, triage, implement } = await ran([inside, brain]);
    for (const spec of [triage, implement]) {
      expect(spec.readable_paths).toEqual([brain.path]);
      expect(spec.system_prompt).not.toContain(inside.path);
    }
    const skipped = f.log.lines.filter((l) => l.msg.startsWith("context not mounted"));
    expect(skipped.length).toBeGreaterThan(0);
    for (const l of skipped) expect(l.fields).toMatchObject({ context: "secret-notes", denied: "/home/u/.config/software-factory" });
  });

  it("the runtime list and contexts_enabled decide, as for chat; another role mounts none", () => {
    const cfg = { contexts: [brain], deny_paths: [] };
    const skipped: string[] = [];
    const skip = (c: ContextEntry) => void skipped.push(c.name);
    expect(runContexts("triage", cfg, null, {}, skip)).toEqual([brain]);
    expect(runContexts("implement", cfg, null, { brain: false }, skip)).toEqual([]);
    expect(runContexts("triage", cfg, [old], { "old-notes": true }, skip)).toEqual([old]);
    expect(runContexts("review", cfg, null, {}, skip)).toEqual([]);
    expect(runContexts("resolve", cfg, null, {}, skip)).toEqual([]);
    expect(runContexts("triage", { deny_paths: [] }, null, {}, skip)).toEqual([]);
    expect(runContexts("triage", { contexts: [brain], deny_paths: ["/home/u/Desktop"] }, null, {}, skip)).toEqual([]);
    expect(skipped).toEqual(["brain"]);
  });
});

describe("a run cannot write into an enabled context", () => {
  it("the harness read-allows and write-denies it, and the shared Write and Edit tools refuse it", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "sf-run-contexts-")));
    const workdir = join(base, "wt");
    const folder = join(base, "brain");
    mkdirSync(workdir);
    mkdirSync(folder);
    writeFileSync(join(folder, "note.md"), "what I wrote down\n");
    const deny_paths = [join(base, "secrets")];
    const { implement } = await ran([{ name: "brain", path: folder, enabled: true }], deny_paths);
    expect(implement.readable_paths).toEqual([folder]);

    const s = buildHarnessSettings(implement, workdir) as {
      permissions: { allow: string[]; deny: string[] };
      sandbox: { filesystem: { allowWrite: string[]; allowRead?: string[]; denyWrite?: string[] } };
    };
    expect(s.sandbox.filesystem.allowRead).toContain(folder);
    expect(s.sandbox.filesystem.denyWrite).toContain(folder);
    expect(s.sandbox.filesystem.allowWrite).not.toContain(folder);
    expect(s.permissions.allow.some((r) => r.includes(folder))).toBe(false);
    expect(s.permissions.deny).toContain(`Edit(/${folder}/**)`);

    const ctx: ToolContext = {
      sandbox: new NoOpSandbox(base),
      handle: { id: "sbx_contexts", workdir, base_sha: "" },
      policy: guardPolicy({ workdir, deny_paths, writable_paths: implement.writable_paths, readable_paths: implement.readable_paths ?? [], env_allowlist: {} }),
    };
    expect(await Read.run({ file_path: join(folder, "note.md") }, ctx)).toMatchObject({ ok: true, content: expect.stringContaining("what I wrote down") });
    expect(await Write.run({ file_path: join(folder, "new.md"), content: "x" }, ctx)).toMatchObject({ ok: false });
    expect(await Edit.run({ file_path: join(folder, "note.md"), old_string: "wrote", new_string: "changed" }, ctx)).toMatchObject({ ok: false });
    expect(readFileSync(join(folder, "note.md"), "utf8")).toBe("what I wrote down\n");
    expect(existsSync(join(folder, "new.md"))).toBe(false);
  });
});
