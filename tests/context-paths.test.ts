import { describe, expect, it } from "vitest";
import { brainFolderOnly } from "../src/shared/context-paths.js";

const contexts = [{ name: "brain" }, { name: "notes" }];

describe("brainFolderOnly", () => {
  it("is true when every path starts in a context folder", () => {
    expect(brainFolderOnly(["brain/a.md", "./notes/b/c.md"], contexts)).toBe(true);
  });
  it("is false when one path is outside every context", () => {
    expect(brainFolderOnly(["brain/a.md", "src/x.ts"], contexts)).toBe(false);
  });
  it("is false for no paths and for no contexts", () => {
    expect(brainFolderOnly([], contexts)).toBe(false);
    expect(brainFolderOnly(["brain/a.md"], [])).toBe(false);
    expect(brainFolderOnly(["brain/a.md"], undefined)).toBe(false);
  });
});
