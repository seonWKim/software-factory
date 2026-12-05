// Shared fixtures of tests/capabilities.test.ts and tests/capabilities-sources.test.ts.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { SettingsBase } from "../../src/core/settings.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import type { SharedStorage } from "../../src/interfaces/shared-storage.js";
import type { SecretStore } from "../../src/shared/secret-store.js";
import { type UiCapabilitySources, readCapabilities } from "../../src/ui/capabilities-api.js";
import { HealthMonitor } from "../../src/ui/health.js";
import type { UiDeps } from "../../src/ui/server.js";
import { type UiSettings, newCsrfToken, storeProjectResolver } from "../../src/ui/settings-api.js";
import { newStore } from "./store.js";

// Built here so no secret-shaped literal sits in the repository.
export const SECRET = `sk-${"Zq7".repeat(14)}`;

const dirs: string[] = [];
/** Registers the afterEach that removes every folder `tmp` made; call it once at the top of a test file. */
export function useTmpDirs(): void {
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
}

export async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "caps-"));
  dirs.push(d);
  return d;
}

/** A folder in Claude Code's layout (`<name>/SKILL.md`) and a pack's (`<name>.md`), with entries that are no skill. */
export async function skillFolder(names: { dirs?: string[]; files?: string[] }): Promise<string> {
  const root = await tmp();
  for (const n of names.dirs ?? []) {
    await mkdir(join(root, n), { recursive: true });
    await writeFile(join(root, n, "SKILL.md"), `---\nname: ${n}\n---\n`);
  }
  for (const n of names.files ?? []) await writeFile(join(root, n), "# a skill\n");
  return root;
}

/** Memory storage holding run transcripts. */
export class MemStorage implements SharedStorage {
  data = new Map<string, Uint8Array>();
  async put(k: string, v: Uint8Array) {
    this.data.set(k, v);
  }
  async get(k: string) {
    return this.data.get(k) ?? null;
  }
  async list(prefix: string) {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async delete(k: string) {
    this.data.delete(k);
  }
}


export const BASE: SettingsBase = { file: {}, layers: { defaults: {}, projects: {} } };

export async function setup(sources: UiCapabilitySources, opts: { base?: SettingsBase; secrets?: readonly string[] } = {}) {
  const clock = new FakeClock("2026-11-13T09:00:00.000Z");
  const { store } = await newStore(clock);
  const storage = new MemStorage();
  const secretStore: SecretStore = { get: async () => null, valuesForScan: async () => opts.secrets ?? [] };
  const refuse = Object.assign(async () => ({ ok: false as const, reason: "not wired" }), { capabilities: async () => sources });
  const settings: UiSettings = {
    base: opts.base ?? BASE, repo: { owner: "o", name: "r" }, actor: "local:owner", resolveProject: storeProjectResolver(store, { owner: "o", name: "r" }), csrfToken: newCsrfToken(),
    editFile: refuse as unknown as NonNullable<UiSettings["editFile"]>,
  };
  const d: UiDeps = { store, scanner: new PatternEgressScanner(() => secretStore.valuesForScan()), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), settings, storage };
  return { clock, store, storage, settings, d };
}

export type Cap = { kind: string; id: string; name: string; detail: string | null; enabled: boolean; roles: string[]; last_used: string | null; models?: { class: string; model: string }[] };
export const caps = async (d: UiDeps, s: UiSettings) => (await readCapabilities(d, s)).capabilities as Cap[];
