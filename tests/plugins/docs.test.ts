// Plugin registry: docs/plugins/<interface>.md topic files.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import { PLUGIN_KINDS, REGISTRY } from "../../src/plugins.js";
import { REPO_ROOT } from "./support.js";

/** An interface name in kebab-case, the name of its topic file: KeepAwake → keep-awake, GitHubCredentials → github-credentials. */
const kebab = (name: string): string =>
  name
    .replace(/GitHub/g, "Github")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();

describe("docs/plugins/<interface>.md", () => {
  /** An interface's topic file, `docs/plugins/<kebab name>.md`, without its History section; null when the file is missing. */
  const section = (name: string): string | null => {
    const file = join(REPO_ROOT, "docs", "plugins", `${kebab(name)}.md`);
    if (!existsSync(file)) return null;
    return readFileSync(file, "utf8").split(/^## History\b/m)[0]!;
  };

  it("names topic files in kebab-case", () => {
    expect(kebab("KeepAwake")).toBe("keep-awake");
    expect(kebab("LLMProvider")).toBe("llm-provider");
    expect(kebab("GitHubCredentials")).toBe("github-credentials");
    expect(kebab("Clock")).toBe("clock");
    expect(kebab("FactoryStore")).toBe("factory-store");
  });

  it("reads no section for an interface without a topic file", () => {
    expect(section("NoSuchInterface")).toBeNull();
  });

  for (const kind of PLUGIN_KINDS) {
    const entry = REGISTRY[kind];
    it(`has docs/plugins/${kebab(entry.interface)}.md naming every ${kind} plugin`, () => {
      const s = section(entry.interface);
      expect(s, `docs/plugins/${kebab(entry.interface)}.md`).not.toBeNull();
      for (const name of Object.keys(entry.plugins)) expect(s).toContain(`\`${name}\``);
      if (entry.guard) expect(s).toMatch(/cannot be disabled/);
    });
  }

  it("docs/plugins.md lists every registered plugin in its interface's row", () => {
    const rows = new Map<string, string>();
    for (const line of readFileSync(join(REPO_ROOT, "docs", "plugins.md"), "utf8").split("\n")) {
      const cells = line.split("|").map((c) => c.trim());
      if (cells.length < 4 || !cells[1]) continue;
      rows.set(cells[1].replace(/\s*\(.*$/, ""), cells[2]!);
    }
    for (const kind of PLUGIN_KINDS) {
      const entry = REGISTRY[kind];
      const cell = rows.get(entry.interface);
      expect(cell, `docs/plugins.md row for ${entry.interface}`).toBeDefined();
      for (const name of Object.keys(entry.plugins)) expect(cell, `${entry.interface} row names \`${name}\``).toContain(`\`${name}\``);
    }
  });

  it("KeepAwake says how to switch it, the platform default, the startup failure and the lid", () => {
    const s = section("KeepAwake")!;
    expect(s).toContain("plugins.awake");
    expect(s).toMatch(/macOS/);
    expect(s).toMatch(/PATH/);
    expect(s).toMatch(/lid/);
  });

  it("CapabilitySearch says what bm25 indexes, the snippet cap, the index size, rebuilds, switching, Read and permission", () => {
    const s = section("CapabilitySearch")!;
    for (const text of ["`docs/`", "`skills/`", "200", "8", "mtime", "plugins.capability", '"capability": "bm25"', '"capability": "list-all"', "Read"]) {
      expect(s, text).toContain(text);
    }
    expect(s).toMatch(/not permission/);
    expect(s).toMatch(/Not wired in yet/);
  });

  it("covers every interface in the registry, the tacit ledger among them", () => {
    expect(PLUGIN_KINDS).toEqual(Object.keys(REGISTRY));
    expect(PLUGIN_KINDS).toContain("tacit");
  });
});
