import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Glob, Grep, Read } from "../src/worker/tools/index.js";
import { type ToolContext } from "../src/shared/tools/types.js";
import { guardPolicy } from "../src/shared/tools/policy.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { CANARY, leaks, load, plantCanary, rewrite, root } from "./helpers/extra-deny-paths.js";

// `extra_deny_paths` (design 05-sandbox.md): the owner's extra folders, appended to the one loaded `deny_paths` list
// at load, refused when unsafe, enforced wherever the list is, and a run refused when no OS sandbox enforces it.
// Split by describe block into tests/extra-deny-paths-*.test.ts; shared setup in tests/helpers/extra-deny-paths.ts.

afterEach(() => vi.unstubAllEnvs());

describe("the canary in an extra denied folder", () => {
  it("Read, Glob, Grep and Bash (through a link and from a child process) never return it with the key set", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    rewrite(dir, { extra_deny_paths: [c.priv] });
    const { config } = await load(dir);
    expect(await leaks(config.deny_paths, c, outside)).toEqual([]);
  });

  it("the same check finds the canary on every channel when the key is removed", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    const { config } = await load(dir);
    const got = await leaks(config.deny_paths, c, outside);
    for (const channel of ["Read", "Glob", "Grep", "Bash", "native Read"]) expect(got.some((g) => g.startsWith(channel)), channel).toBe(true);
  });
});

describe("the loaded deny_paths", () => {
  it("is today's list exactly when the key is absent", async () => {
    const { dir, home } = root();
    const state = join(dir, "state");
    expect((await load(dir)).config.deny_paths).toEqual([
      join(home, ".config", "software-factory"),
      join(state, "db"), join(state, "storage"), join(state, "test-mysql.url"), join(state, "passport.key"),
      join(home, ".ssh"), join(home, ".aws"), join(home, ".config", "gh"), join(home, ".claude"), join(home, ".gitconfig"),
      join(home, ".git-credentials"), join(home, ".netrc"), join(home, ".my.cnf"), join(home, ".mylogin.cnf"), join(home, ".gnupg"),
      join(home, "Library", "Application Support", "software-factory"),
    ]);
  });

  it("keeps every built-in entry first and appends the extra entries after them (~/ is HOME)", async () => {
    const { dir, home, outside } = root();
    const builtIn = (await load(dir)).config.deny_paths;
    rewrite(dir, { extra_deny_paths: ["~/personal", join(outside, "notes")] });
    const deny = (await load(dir)).config.deny_paths;
    expect(deny.slice(0, builtIn.length)).toEqual(builtIn);
    expect(deny.slice(builtIn.length)).toEqual([join(home, "personal"), join(outside, "notes")]);
  });

  it("loads an entry naming a folder that does not exist yet, and denies it once it appears", async () => {
    const { dir, outside } = root();
    const later = join(outside, "not-yet", "private");
    rewrite(dir, { extra_deny_paths: [later] });
    const { config } = await load(dir);
    expect(config.deny_paths).toContain(later);
    mkdirSync(later, { recursive: true });
    writeFileSync(join(later, "canary.txt"), CANARY);
    const ctx: ToolContext = {
      sandbox: new NoOpSandbox(outside), handle: { id: "sbx_later", workdir: outside, base_sha: "" },
      policy: guardPolicy({ workdir: outside, deny_paths: config.deny_paths, writable_paths: [], env_allowlist: {} }),
    };
    expect(await Read.run({ file_path: join(later, "canary.txt") }, ctx)).toMatchObject({ ok: false });
  });

  it("adds an entry's symlink-resolved form too, so the OS sandbox denies the real folder", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    rewrite(dir, { extra_deny_paths: [c.dirLink] });
    const deny = (await load(dir)).config.deny_paths;
    expect(deny).toContain(c.dirLink);
    expect(deny).toContain(c.priv);
  });
});
