import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTRA_DENY_PATHS_KEY } from "../src/core/extra-deny-paths.js";
import { load, rewrite, root } from "./helpers/extra-deny-paths.js";

afterEach(() => vi.unstubAllEnvs());

describe("refused entries", () => {
  const refused = async (entries: unknown, at: (r: ReturnType<typeof root>) => unknown = () => entries) => {
    const r = root();
    rewrite(r.dir, { extra_deny_paths: at(r) });
    return { r, err: load(r.dir) };
  };

  it("a relative entry fails loading, naming the key and the entry", async () => {
    const { err } = await refused(["private/notes"]);
    await expect(err).rejects.toThrow(/extra_deny_paths\[0\] "private\/notes" is relative/);
  });

  it("an entry with a glob fails loading", async () => {
    for (const g of ["/srv/*", "/srv/a?", "/srv/[ab]", "/srv/{a,b}"]) {
      const { err } = await refused([g]);
      await expect(err, g).rejects.toThrow(/extra_deny_paths\[0\] .* has a glob/);
    }
  });

  it("/ and the home folder fail loading", async () => {
    await expect((await refused(["/"])).err).rejects.toThrow(/extra_deny_paths\[0\] "\/" is \//);
    await expect((await refused(["~"])).err).rejects.toThrow(/is the home folder/);
    await expect((await refused(["~/"])).err).rejects.toThrow(/is the home folder/);
    await expect((await refused(null, (r) => [r.home])).err).rejects.toThrow(/is the home folder/);
  });

  it("an entry overlapping the repo, the run folders, the state folder or a toolchain cache fails, naming both paths", async () => {
    const cases: [string, (r: ReturnType<typeof root>) => { entry: string; kept: string }][] = [
      ["repo inside the entry", (r) => ({ entry: join(r.dir, ".."), kept: r.dir })],
      ["entry inside the repo", (r) => ({ entry: join(r.dir, "src"), kept: r.dir })],
      ["run folders", (r) => ({ entry: join(r.dir, "runs", "x"), kept: join(r.dir, "runs") })],
      ["state folder", (r) => ({ entry: join(r.dir, "state"), kept: join(r.dir, "state") })],
    ];
    for (const [name, make] of cases) {
      const r = root();
      const { entry, kept } = make(r);
      rewrite(r.dir, { extra_deny_paths: [entry] });
      await expect(load(r.dir), name).rejects.toThrow(new RegExp(`extra_deny_paths\\[0\\].*overlaps the .*${kept.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
    }
    const r = root();
    const cache = join(r.outside, "gradle", "caches");
    rewrite(r.dir, { toolchain: { caches: [cache] }, extra_deny_paths: [join(r.outside, "gradle")] });
    await expect(load(r.dir)).rejects.toThrow(`overlaps the toolchain cache ${cache}`);
  });

  it("resolves symlinks before the overlap check, in either direction", async () => {
    const r = root();
    // The entry is a link into the repo.
    symlinkSync(r.dir, join(r.outside, "repo-link"));
    rewrite(r.dir, { extra_deny_paths: [join(r.outside, "repo-link", "src")] });
    await expect(load(r.dir)).rejects.toThrow(`overlaps the repo path ${r.dir}`);
    // A toolchain cache is a link into the entry.
    const priv = join(r.outside, "private");
    mkdirSync(join(priv, "cache"), { recursive: true });
    symlinkSync(join(priv, "cache"), join(r.outside, "cache-link"));
    rewrite(r.dir, { toolchain: { caches: [join(r.outside, "cache-link")] }, extra_deny_paths: [priv] });
    await expect(load(r.dir)).rejects.toThrow(new RegExp(`${EXTRA_DENY_PATHS_KEY}\\[0\\].*${priv}.*overlaps the toolchain cache`));
  });
});
