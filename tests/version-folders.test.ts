import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { foldersToRemove } from "../src/impl/updater/version-folders.js";

const V = (name: string) => join("/state", "versions", name);

describe("foldersToRemove (cleanup's selection)", () => {
  it("removes every folder not kept, in the order found", () => {
    const all = [V("a"), V("b"), V("c"), V("d")];
    expect(foldersToRemove(all, new Set([V("b")]), [null])).toEqual([V("a"), V("c"), V("d")]);
  });

  it("keeps a folder a kept folder's node_modules links into", () => {
    const all = [V("a"), V("b"), V("c")];
    const links = [join(V("a"), "node_modules"), null];
    expect(foldersToRemove(all, new Set([V("c"), V("x")]), links)).toEqual([V("b")]);
  });

  it("a link into deps/ or a sibling with a longer name keeps nothing under versions/", () => {
    const all = [V("a"), V("ab")];
    const links = [join("/state", "deps", "h", "node_modules"), join(V("ab"), "node_modules")];
    expect(foldersToRemove(all, new Set(), links)).toEqual([V("a")]);
  });

  it("keeps everything when every folder is kept", () => {
    expect(foldersToRemove([V("a")], new Set([V("a")]), [null])).toEqual([]);
  });
});
