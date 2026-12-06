import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envExampleValueLines } from "../../src/impl/egress/pattern-egress-scanner.js";
import { PLUGIN_KINDS, REGISTRY, declaredSecretNames, selectPlugins } from "../../src/plugins.js";
import { REAL, sorted } from "../helpers/secret-names-fixture.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

describe("docs and template follow the declarations", () => {
  /** An interface name in kebab-case, the name of its topic file (KeepAwake → keep-awake; "GitHub" is one word). */
  const kebab = (name: string): string =>
    name
      .replace(/GitHub/g, "Github")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();

  /** An interface's topic file, `docs/plugins/<kebab name>.md`, without its History section. */
  const section = (name: string): string => {
    const file = join(REPO_ROOT, "docs", "plugins", `${kebab(name)}.md`);
    if (!existsSync(file)) throw new Error(`no docs/plugins/${kebab(name)}.md`);
    return readFileSync(file, "utf8").split(/^## History\b/m)[0]!;
  };

  /** A plugin's bullet: its `- \`name\`:` line and the indented lines under it. */
  const bullet = (sectionText: string, plugin: string): string => {
    const lines = sectionText.split("\n");
    const start = lines.findIndex((l) => l.startsWith(`- \`${plugin}\`:`));
    if (start < 0) throw new Error(`no bullet for ${plugin}`);
    const out = [lines[start]!];
    for (const l of lines.slice(start + 1)) {
      if (!/^\s+\S/.test(l)) break;
      out.push(l);
    }
    return out.join("\n");
  };

  /** Secret names on the `Secrets:` line: backticked upper-case names up to `Settings:` or the line's end. */
  const docSecrets = (bulletText: string): string[] | null => {
    const m = bulletText.match(/Secrets:(.*)$/m);
    if (!m) return null;
    const text = m[1]!.split("Settings:")[0]!;
    return sorted(new Set([...text.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((x) => x[1]!)));
  };

  for (const kind of PLUGIN_KINDS) {
    const entry = REGISTRY[kind];
    for (const plugin of Object.keys(entry.plugins)) {
      it(`${entry.interface} \`${plugin}\`: the Secrets line lists exactly its declared names`, () => {
        const listed = docSecrets(bullet(section(entry.interface), plugin));
        expect(listed, "a Secrets: line").not.toBeNull();
        expect(listed).toEqual(sorted(new Set(entry.secrets[plugin]!.map((d) => d.name))));
      });
    }
  }

  it("the drift check catches a missing and an undeclared name", () => {
    expect(docSecrets("- `x`: X.\n  - Secrets: `A_TOKEN`. Settings: `B_HOST`.")).toEqual(["A_TOKEN"]);
    expect(docSecrets("- `x`: X. Secrets: none.")).toEqual([]);
    expect(docSecrets("- `x`: X.")).toBeNull();
  });

  it(".env.example holds names only: the value check finds no value in it", () => {
    // Agents may edit this file (architecture §5); the push path refuses it with a value, and so does this test.
    expect(envExampleValueLines(readFileSync(join(REPO_ROOT, ".env.example"), "utf8"))).toEqual([]);
  });

  it(".env.example lists every secret the default selection declares", () => {
    const template = readFileSync(join(REPO_ROOT, ".env.example"), "utf8");
    const keys = new Set([...template.matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/gm)].map((m) => m[1]!));
    for (const platform of ["darwin", "linux"]) {
      // compose passes the auth kind's fixed, never-built name (One owner): factory.config.json has no `auth` key.
      const sel = selectPlugins(REGISTRY, REAL as { store: { type: unknown }; plugins?: unknown }, { platform });
      for (const name of declaredSecretNames(REGISTRY, sel)) expect(keys, name).toContain(name);
    }
  });
});
