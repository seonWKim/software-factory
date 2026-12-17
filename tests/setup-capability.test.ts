// The setup capabilities (design 09-api-registry): setup.state lists the steps of `factory setup` with their declared
// questions and the done names; setup.step runs one non-secret step with its answers by question id. The CLI asks a
// non-secret step's questions in the terminal, then sends the same input the dashboard sends; the secret steps stay
// in the terminal with hidden input, and setup.step answers 400 for them.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { terminalAsk } from "../src/cli/handlers/setup/ask.js";
import { type GuidedState, SETUP_STEPS, runSetup, runSetupStep } from "../src/cli/handlers/setup/guided.js";
import { writeProgress } from "../src/cli/handlers/setup/progress.js";
import {
  type SetupAnswers, type SetupIo, type SetupStep, SetupRefusal, checkedRun, replayAsk, yesNoQuestion,
} from "../src/cli/handlers/setup/step.js";
import type { CliWiring } from "../src/cli/command.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { loadConfig } from "../src/load-config.js";
import { secretFileStep } from "../src/setup.js";
import { type SetupParts, readSetupState, runSetupStepCall } from "../src/ui/setup-api.js";
import { tempDir } from "./helpers/temp-dir.js";

// The fake setup.step: what the dashboard's call reaches. The rest of guided.ts stays real.
const fakeStep = vi.hoisted(() => ({ calls: [] as { name: string; answers: unknown }[] }));
vi.mock("../src/cli/handlers/setup/guided.js", async (real) => {
  const m = await real<typeof import("../src/cli/handlers/setup/guided.js")>();
  return {
    ...m,
    runSetupStep: async (name: string, answers: unknown) => {
      fakeStep.calls.push({ name, answers });
      return { ok: true, line: `ran ${name}` };
    },
  };
});

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
const PLANTED = "planted-secret-9c1e4b";

afterEach(() => {
  vi.unstubAllEnvs();
  fakeStep.calls.length = 0;
});

/** A throwaway local-only repo root with a state dir; the secret file sits in its own folder and holds PLANTED. */
async function state(): Promise<GuidedState> {
  const dir = tempDir("sf-setup-cap-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  copyFileSync(join(REPO_ROOT, ".env.example"), join(dir, ".env.example"));
  const config = {
    ...REAL, store: { type: "sqlite" }, auth: "local", permissions: { grants: ["static"] },
    plugins: { ...(REAL.plugins as object), source: ["local"], broker: "local", github_auth: "app" }, state_dir: "state", worktrees_dir: "wt",
  };
  writeFileSync(join(dir, "factory.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  const secretsFile = join(tempDir("sf-setup-cap-cfg-"), "software-factory", ".env");
  mkdirSync(join(secretsFile, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(secretsFile, `GITHUB_TOKEN=${PLANTED}\n`, { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", secretsFile);
  vi.stubEnv("GITHUB_TOKEN", PLANTED);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  const load = () => loadConfig(dir, { platform: "linux" });
  const loaded = await load();
  mkdirSync(loaded.stateDir, { recursive: true });
  return { loaded, github: false, rotate: [], ctx: { name: "setup", usage: "", wiring: buildCliWiring(), load } };
}

const partsOf = (s: GuidedState): SetupParts => ({
  load: async () => s.loaded,
  wiring: async () => s.ctx.wiring as CliWiring,
});

/** A non-secret step with one question of each kind; it prints what it read. */
const PICK: SetupStep<GuidedState> = {
  name: "pick", title: "Pick", why: "w",
  questions: [
    { id: "colour", kind: "choose", prompt: "Colour?", options: ["red", "blue"], default: "red" },
    yesNoQuestion("loud", "Loud?", "no"),
    { id: "label", kind: "text", prompt: "Label?", default: "plain" },
  ],
  async run(_s, io) {
    const colour = await io.ask.choose("   Colour?", ["red", "blue"] as const, "red");
    const loud = await io.ask.yesNo("   Loud?", false);
    const label = await io.ask.text("   Label?", "plain");
    return { ok: true, line: `${colour} ${loud} ${label}` };
  },
};

describe("setup.state and setup.step in the registry", () => {
  const cap = (id: string) => REGISTRY.capabilities.find((c) => c.id === id);

  it("are declared and registered: setup.state reads (permission read), setup.step writes (permission owner, as settings.write)", () => {
    expect(cap("setup.state")).toMatchObject({ area: "setup", method: "GET", path: "/api/v1/setup", permission: "read" });
    expect(cap("setup.step")).toMatchObject({ area: "setup", method: "POST", path: "/api/v1/setup/step", permission: "owner" });
    expect(cap("settings.write")?.permission).toBe("owner");
  });

  it("the OpenAPI document and the typed client hold both, as npm run gen:api writes them", () => {
    const openapi = JSON.parse(readFileSync(join(REPO_ROOT, "docs/api/openapi.json"), "utf8")) as { paths: Record<string, Record<string, { operationId?: string }>> };
    expect(openapi.paths["/api/v1/setup"]?.get?.operationId).toBe("setup.state");
    expect(openapi.paths["/api/v1/setup/step"]?.post?.operationId).toBe("setup.step");
    const client = readFileSync(join(REPO_ROOT, "web/src/api/generated.ts"), "utf8");
    expect(client).toContain(`"/api/v1/setup" + query(input)`);
    expect(client).toContain(`"/api/v1/setup/step", token, input`);
  });
});

describe("setup.state", () => {
  it("lists every step of SETUP_STEPS in order with title, why, secret flag and questions, and the done names; no secret", async () => {
    const s = await state();
    await writeProgress(s.loaded.stateDir, { done: ["plugins", "secret-file"], github: false });
    const r = await readSetupState(partsOf(s));
    expect(r.steps.map((x) => x.name)).toEqual(SETUP_STEPS.map((x) => x.name));
    for (const [i, x] of r.steps.entries()) {
      const step = SETUP_STEPS[i]!;
      expect(x).toMatchObject({ title: step.title, why: step.why, secret: step.secret === true });
      expect(x.questions.map((q) => q.id)).toEqual((step.questions ?? []).map((q) => q.id));
    }
    expect(r.steps.filter((x) => x.secret).map((x) => x.name)).toEqual(expect.arrayContaining(["secret-file", "secrets"]));
    expect(r.steps.filter((x) => !x.secret).every((x) => x.questions.length > 0)).toBe(true);
    expect(r.done).toEqual(["plugins", "secret-file"]);
    expect(JSON.stringify(r)).not.toContain(PLANTED);
  });
});

describe("setup.step", () => {
  it("answers 400 for the secrets step and the secret file step, before it loads anything", async () => {
    const parts: SetupParts = { load: () => Promise.reject(new Error("loaded")), wiring: () => Promise.reject(new Error("wired")) };
    for (const name of ["secrets", "secret-file"]) {
      expect(await runSetupStepCall({ name, answers: {} }, parts)).toMatchObject({ status: 400 });
    }
    expect(await runSetupStepCall({ name: "no-such-step" }, parts)).toMatchObject({ status: 400 });
    const run = REGISTRY.capabilities.find((c) => c.id === "setup.step")!.run;
    expect(await run({ d: {} as never, now: new Date() }, { name: "secrets" })).toMatchObject({ status: 400 });
    expect(fakeStep.calls).toEqual([]);
  });

  it("the CLI path reaches the fake setup.step with the same input the dialog sends; the secret steps stay in the terminal", async () => {
    const s = await state();
    const hidden: string[] = [];
    const print = () => undefined;
    const io: SetupIo = {
      ask: terminalAsk(async (prompt) => (prompt.includes("merge driver") ? "n" : ""), print),
      secret: async (prompt) => (hidden.push(prompt), PLANTED),
      print,
    };
    const sent: { name: string; answers: SetupAnswers }[] = [];
    const viaApi = async (name: string, answers: SetupAnswers) => {
      sent.push({ name, answers });
      const r = await runSetupStepCall({ name, answers }, partsOf(s));
      if ("error" in r) throw new Error(r.error);
      return r;
    };
    const named = (name: string) => SETUP_STEPS.find((x) => x.name === name)!;
    expect(await runSetup([secretFileStep, named("secrets"), named("merge-driver")], s, io, viaApi)).toBe(0);
    expect(hidden.length).toBeGreaterThan(0);
    expect(sent).toEqual([{ name: "merge-driver", answers: { write: "no" } }]);
    // The dialog sends { name, answers } to setup.step: the fake receives exactly what the CLI sent.
    expect(fakeStep.calls).toEqual(sent);
    expect(JSON.stringify(fakeStep.calls)).not.toContain(PLANTED);
  });
});

describe("runSetupStep and replayAsk: answers by question id", () => {
  it("each answer is read by its question id and an unanswered question takes the default", async () => {
    const s = await state();
    const lines: string[] = [];
    const real = (await vi.importActual<typeof import("../src/cli/handlers/setup/guided.js")>("../src/cli/handlers/setup/guided.js")).runSetupStep;
    expect(await real("pick", { label: "shiny", colour: "blue" }, s, (l) => lines.push(l), [PICK])).toMatchObject({ ok: true, line: "blue false shiny" });
    expect(await real("pick", {}, s, () => undefined, [PICK])).toMatchObject({ ok: true, line: "red false plain" });
    await expect(real("pick", { colour: "green" }, s, () => undefined, [PICK])).rejects.toBeInstanceOf(SetupRefusal);
    await expect(real("pick", { nope: "x" }, s, () => undefined, [PICK])).rejects.toBeInstanceOf(SetupRefusal);
    await expect(real("secrets", {}, s)).rejects.toBeInstanceOf(SetupRefusal);
    expect(runSetupStep).not.toBe(real);
  });

  it("a step that asks nothing still fails the frame's check", async () => {
    const s = await state();
    const silent: SetupStep<GuidedState> = { name: "silent", title: "Silent", why: "w", questions: [], run: async () => ({ ok: true, line: "done" }) };
    const io: SetupIo = { ask: replayAsk([], {}), secret: async () => "", print: () => undefined };
    await expect(checkedRun(silent, s, io)).rejects.toThrow(/asked no question/);
  });
});
