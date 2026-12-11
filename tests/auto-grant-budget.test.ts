import { describe, expect, it } from "vitest";
import { triageSpec } from "./helpers/fakes/config.js";
import { RATCHET, TESTS, askFor, done, factory } from "./helpers/auto-grant-fixture.js";

// The automatic grant budget (design 05-restart-asks, 2026-12-11): up to 3 automatic grants per item, of any kind,
// with at most 6 ordinary files across them; test files and a covered-path requeue add nothing to the total. Gate
// files are never granted by it, whatever the count.

const waits = { blocked_on: "human", blocked_reason: "agent_needs_human" };
const three = (n: number) => [1, 2, 3].map((i) => `src/ui/ask-${n}-${i}.ts`);
const one = (n: number) => [`src/ui/one-${n}.ts`];
const GATE = "tests/architecture/settings-monotonic.test.ts";

describe("the automatic grant budget", () => {
  it("grants a third qualifying ask without the owner; a fourth waits for the owner", async () => {
    const f = await factory((n) => askFor(one(n)));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants.map((g) => JSON.parse(String(g.detail!.added_paths)))).toEqual([one(1), one(2), one(3)]);
    expect(await f.item()).toMatchObject({ ...waits, allowed_paths: [...triageSpec.allowed_paths, ...one(1), ...one(2), ...one(3)] });
    expect(f.comments("auto-grant")).toHaveLength(3);
    for (const c of f.comments("auto-grant")) expect(c.body).toContain("Up to 3 automatic grants happen per item, at most 6 of their files ordinary (test files do not count)");
    expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${one(4)[0]}`);
  });

  it("an ask that would take the item past 6 ordinary files waits for the owner, though grants are left", async () => {
    const f = await factory((n) => askFor(n === 3 ? one(3) : three(n)));
    await f.approve();
    await f.step();
    expect(await f.grants()).toHaveLength(2);
    expect(await f.item()).toMatchObject({ ...waits, allowed_paths: [...triageSpec.allowed_paths, ...three(1), ...three(2)] });
    expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${one(3)[0]}`);
  });

  it("test files do not count toward the 6 ordinary files", async () => {
    const f = await factory((n) => askFor(n === 1 ? TESTS : n === 4 ? one(4) : three(n)));
    await f.approve();
    await f.step();
    expect(await f.grants()).toHaveLength(3);
    expect(await f.item()).toMatchObject({ ...waits, allowed_paths: [...triageSpec.allowed_paths, ...TESTS, ...three(2), ...three(3)] });
  });

  it("never grants a gate file, with no grant before it or with grants left", async () => {
    for (const before of [0, 2]) {
      const f = await factory((n) => askFor(n > before ? [GATE] : one(n)));
      await f.approve();
      await f.step();
      expect(await f.grants()).toHaveLength(before);
      expect((await f.item()).allowed_paths).not.toContain(GATE);
      expect(await f.item()).toMatchObject(waits);
      expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${GATE}`);
    }
  });

  it("counts a covered-path requeue as one of the 3 grants, adding no file to the 6", async () => {
    const f = await factory((n) => (n === 1 ? askFor([RATCHET]) : n <= 3 ? askFor(three(n)) : n === 4 ? askFor(one(4)) : done));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants).toHaveLength(3);
    expect(grants[0]!.detail?.added_paths ?? "[]").toBe("[]");
    expect(await f.item()).toMatchObject({ ...waits, allowed_paths: [...triageSpec.allowed_paths, ...three(2), ...three(3)] });
    expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${one(4)[0]}`);
  });
});
