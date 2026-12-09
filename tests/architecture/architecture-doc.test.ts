import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { UnitDescriptor } from "../../src/controller/router/unit.js";
import { REGISTRY as PLUGINS } from "../../src/plugins.js";
import { type Located, type Registry, loadDescriptors, loadRegistry } from "../../src/runtime/registry/registry.js";
import { REPO, SRC } from "./lib.js";

// The unit, plugin and topic tables in ARCHITECTURE.md are generated from the discovered descriptors, so their
// counts cannot drift (design 10-event-driven). Only the text between `<!-- generated:<block> -->` and
// `<!-- /generated:<block> -->` is generated; the rest of the file is hand-written. `npm run gen:architecture`
// rewrites the blocks; this test fails while one differs from what the descriptors give.

const DOC = join(REPO, "ARCHITECTURE.md");
const REGENERATE = "run npm run gen:architecture";

interface Sources {
  units: readonly Located<UnitDescriptor>[];
  registry: Registry;
  plugins: typeof PLUGINS;
}

const code = (s: string) => `\`${s}\``;
const list = (xs: Iterable<string>) => [...xs].sort().map(code).join(", ") || "none";

function unitsBlock(units: Sources["units"]): string {
  const rows = [...units]
    .sort((a, b) => a.descriptor.name.localeCompare(b.descriptor.name))
    .map(({ descriptor: u }) => {
      const steps = (u.steps ?? []).map((s) => `${code(s.name)} (${s.every})`).sort().join(", ") || "none";
      return `| ${code(u.name)} | ${list(Object.keys(u.events ?? {}))} | ${list(Object.keys(u.messages ?? {}))} | ${steps} |`;
    });
  return [
    `${units.length} controller units, one \`src/controller/units/<unit>/<unit>.unit.ts\` each.`,
    "",
    "| Unit | Event kinds | Bus messages | Steps (tick) |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function pluginsBlock(plugins: Sources["plugins"]): string {
  const entries = Object.values(plugins).sort((a, b) => a.interface.localeCompare(b.interface));
  const total = entries.reduce((n, e) => n + Object.keys(e.plugins).length, 0);
  const rows = entries.map((e) => `| ${code(e.interface)} | ${code(e.configKey)} | ${Object.keys(e.plugins).length} | ${list(Object.keys(e.plugins))} |`);
  return [
    `${total} built-in plugins for ${entries.length} interfaces, one \`*.plugin.ts\` each (packs add more at load).`,
    "",
    "| Interface | Config key | Count | Plugins |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function topicsBlock(registry: Registry): string {
  const rows = [...registry.topics]
    .sort((a, b) => a.descriptor.name.localeCompare(b.descriptor.name))
    .map(({ descriptor: t }) => {
      const messages = Object.entries(t.messages).sort(([a], [b]) => a.localeCompare(b)).map(([type, kind]) => `${code(type)} (${kind})`);
      const handlers = new Set(Object.keys(t.messages).flatMap((type) => registry.handlersFor(type).map((h) => h.name)));
      const days = t.retentionMs / 86_400_000;
      return `| ${code(t.name)} | ${t.owner} | ${messages.join(", ")} | ${list(handlers)} | ${t.consumption}, ${t.partitions} partitions, ${days} days |`;
    });
  return [
    `${registry.topics.length} topics, one \`src/<owner>/topics/<name>.topic.ts\` each.`,
    "",
    "| Topic | Owner | Messages | Handlers | Consumption, retention |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function blocks(s: Sources): Map<string, string> {
  return new Map([
    ["units", unitsBlock(s.units)],
    ["plugins", pluginsBlock(s.plugins)],
    ["topics", topicsBlock(s.registry)],
  ]);
}

/** `doc` with each marked block's body replaced; throws on a block whose markers are missing or repeated. */
function fill(doc: string, bodies: ReadonlyMap<string, string>): string {
  let out = doc;
  for (const [name, body] of bodies) {
    const open = `<!-- generated:${name} -->`;
    const close = `<!-- /generated:${name} -->`;
    const start = out.indexOf(open);
    const end = out.indexOf(close);
    if (start < 0 || end < start || out.indexOf(open, start + 1) >= 0) throw new Error(`ARCHITECTURE.md needs exactly one ${open} … ${close}`);
    out = `${out.slice(0, start + open.length)}\n${body}\n${out.slice(end)}`;
  }
  return out;
}

let sources: Sources;
beforeAll(async () => {
  sources = { units: await loadDescriptors<UnitDescriptor>(SRC, "unit"), registry: await loadRegistry(SRC), plugins: PLUGINS };
});

describe("architecture-doc", () => {
  it("the unit, plugin and topic blocks of ARCHITECTURE.md are generated from the registry", () => {
    const doc = readFileSync(DOC, "utf8");
    const want = fill(doc, blocks(sources));
    if (process.env.SF_SNAPSHOT_UPDATE === "1" && want !== doc) writeFileSync(DOC, want);
    expect(readFileSync(DOC, "utf8"), `ARCHITECTURE.md is stale: ${REGENERATE}`).toBe(want);
  });

  it("a unit, topic or plugin added without regenerating makes the file stale, and only its block changes", () => {
    const doc = readFileSync(DOC, "utf8");
    const [unit] = sources.units;
    const added = { ...sources, units: [...sources.units, { file: "x", descriptor: { ...unit!.descriptor, name: "zz-new" } }] };
    const after = fill(doc, blocks(added));
    expect(after).not.toBe(doc);
    expect(after.replace(/<!-- generated:units -->[\s\S]*<!-- \/generated:units -->/, "")).toBe(
      doc.replace(/<!-- generated:units -->[\s\S]*<!-- \/generated:units -->/, ""),
    );
    const [topic] = sources.registry.topics;
    const more = { ...sources, registry: { topics: [...sources.registry.topics, { file: "y", descriptor: { ...topic!.descriptor, name: "zz.new" } }], handlersFor: () => [] } as unknown as Registry };
    expect(fill(doc, blocks(more))).not.toBe(doc);
    const clock = PLUGINS.clock;
    const plugin = { ...sources, plugins: { ...PLUGINS, clock: { ...clock, plugins: { ...clock.plugins, "zz-new": clock.plugins.system! } } } };
    expect(fill(doc, blocks(plugin))).not.toBe(doc);
  });
});
