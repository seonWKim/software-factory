// The project's Node and JDK versions in a merge-check run (fake sandbox, fake runtime).

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { NODE_PROBE, offNode, onNode } from "../src/worker/runs/merge-check/node-version.js";
import { JDK_PROBE } from "../src/worker/runs/merge-check/jdk-version.js";
import { config } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { issue, system } from "./helpers/store.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// Install and checks run on the project's Node major (.nvmrc, else package.json engines), as CI does, not on the
// worker's own Node. The runtime lookup is the fake sandbox's reply to the probe command: no Node is installed and no
// network is used. A Node that is not there fails the run with checks_env naming it; it never passes on another one.
describe("merge check run: the project's Node version (fake sandbox, fake runtime)", () => {
  type Files = Record<string, string>;

  /**
   * `files`: the merged commit's files; `probe`: what the runtime lookup prints; `exits`: replies by command;
   * `jdk`: what the JDK probe prints on stderr (java writes its version there).
   */
  async function nodeRun(files: Files, probe: string, exits: Record<string, { exit: number; out?: string }[]> = {}, jdk = "") {
    const repo = { ...config.repo, check_commands: [["npm", "run", "typecheck"], ["npm", "test"]] };
    const f = await pipeline({ config: { repo } });
    const exec = f.sandbox.exec.bind(f.sandbox);
    const argvs: string[][] = [];
    const probes: string[][] = [];
    const jdkProbes: string[][] = [];
    f.sandbox.exec = async (h, cmd, eo) => {
      const r = await exec(h, cmd, eo);
      if (cmd[0] === "git" && cmd[1] === "ls-tree") return { ...r, stdout: Object.keys(files).map((p) => `${p}\0`).join("") };
      const read = cmd[0] === "git" && cmd[1] === "cat-file" ? /:(.+)$/.exec(cmd.at(-1)!)?.[1] : undefined;
      if (read !== undefined) {
        const text = files[read];
        return text === undefined ? { ...r, exit_code: 128, stderr: `fatal: path '${read}' does not exist` } : { ...r, stdout: text };
      }
      if (cmd[0] === "sh" && cmd[2] === NODE_PROBE) {
        probes.push([...cmd]);
        return { ...r, stdout: probe };
      }
      if (cmd[0] === "sh" && cmd[2] === JDK_PROBE) {
        jdkProbes.push([...cmd]);
        return { ...r, stderr: jdk };
      }
      if (cmd[0] === "git") return r;
      argvs.push([...cmd]);
      const reply = exits[offNode(cmd).join(" ")]?.shift();
      return reply ? { ...r, exit_code: reply.exit, stdout: reply.out ?? "" } : r;
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
    return { argvs, probes, jdkProbes, outcome };
  }

  const project = ["npm ci", "npm run typecheck", "npm test"];
  const NODE22 = "/fake/nvm/versions/node/v22.13.0/bin";

  it("with .nvmrc 22 and a Node 25 worker, install and every check run on the Node 22 install the lookup found", async () => {
    const r = await nodeRun({ ".nvmrc": "22\n" }, `current=v25.3.0\nfound=/fake/nvm/versions/node/v22.1.0/bin\nfound=${NODE22}\n`);
    expect(r.probes.map((p) => p.at(-1))).toEqual(["22"]);
    expect(r.argvs.map((c) => offNode(c).join(" "))).toEqual(project);
    for (const c of r.argvs) expect(onNode({ bin: NODE22, version: "v22" }, offNode(c))).toEqual(c);
    expect(r.argvs.every((c) => c.includes(NODE22))).toBe(true);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green", node: "Node v22 (.nvmrc)" } });
  });

  it("the wrapper puts the chosen Node's folder first on PATH and runs the project's command as it is", () => {
    const cmd = onNode({ bin: NODE22, version: "v22" }, ["npm", "test"]);
    const out = execFileSync(cmd[0]!, [...cmd.slice(1, 4), "sh", "-c", 'printf "%s|%s" "${PATH%%:*}" "$1"', "x", "arg"], { encoding: "utf8" });
    expect(out).toBe(`${NODE22}|arg`);
    expect(offNode(cmd)).toEqual(["npm", "test"]);
    expect(onNode({ bin: null, version: "v22.13.0" }, ["npm", "test"])).toEqual(["npm", "test"]);
  });

  it("with .nvmrc 22 and a worker already on Node 22, the commands run as they are", async () => {
    const r = await nodeRun({ ".nvmrc": "v22.13.0\n" }, "current=v22.13.0\n");
    expect(r.argvs.map((c) => c.join(" "))).toEqual(project);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green", node: "Node v22.13.0 (.nvmrc)" } });
  });

  it("with .nvmrc 22 and no Node 22 installed, the run fails with checks_env naming the version needed and the one found", async () => {
    const r = await nodeRun({ ".nvmrc": "22\n" }, "current=v25.3.0\n");
    expect(r.argvs).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const detail = r.outcome?.status === "failed" ? r.outcome.detail : "";
    expect(detail).toContain("Node 22 (from .nvmrc)");
    expect(detail).toContain("found Node v25.3.0");
  });

  it("a missing Node with no node on the worker at all says so", async () => {
    const r = await nodeRun({ ".nvmrc": "22" }, "current=\n");
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    expect(r.outcome?.status === "failed" ? r.outcome.detail : "").toContain("found no Node");
  });

  it("with no .nvmrc, the major comes from package.json engines", async () => {
    const r = await nodeRun({ "package.json": JSON.stringify({ engines: { node: ">=22.13" } }) }, "current=v25.3.0\n");
    expect(r.probes.map((p) => p.at(-1))).toEqual(["22"]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    expect(r.outcome?.status === "failed" ? r.outcome.detail : "").toContain("Node 22 (from package.json engines)");
  });

  it("an .nvmrc naming no major (lts/*) falls back to package.json engines", async () => {
    const r = await nodeRun({ ".nvmrc": "lts/*\n", "package.json": JSON.stringify({ engines: { node: "^22" } }) }, "current=v22.2.0\n");
    expect(r.probes.map((p) => p.at(-1))).toEqual(["22"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { node: "Node v22.2.0 (package.json engines)" } });
  });

  it("with neither file naming a version, the checks run on the worker's Node and the result says so", async () => {
    const r = await nodeRun({ "package.json": JSON.stringify({ name: "x" }) }, "current=v25.3.0\n");
    expect(r.probes).toEqual([]);
    expect(r.argvs.map((c) => c.join(" "))).toEqual(project);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green", node: expect.stringContaining("the worker's Node") } });
  });

  it("a failing check on the chosen Node is named by the project's command, and its rerun runs on that Node too", async () => {
    const FAIL = " FAIL  tests/a.test.ts > suite > case\n";
    const r = await nodeRun({ ".nvmrc": "22" }, `current=v25.3.0\nfound=${NODE22}\n`, {
      "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts": [{ exit: 1, out: FAIL }],
    });
    expect(r.argvs.map((c) => offNode(c).join(" "))).toEqual([...project, "npm test -- tests/a.test.ts"]);
    expect(r.argvs.every((c) => c.includes(NODE22))).toBe(true);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm test", node: "Node v22 (.nvmrc)" } });
  });

  // The JDK pin: the wanted major from .java-version, else the shallowest Gradle toolchain; the found one from the worker's
  // java. Another major, or none, is checks_env naming both, before install runs; a project naming no JDK reads none.
  const JDK17 = 'current=openjdk version "17.0.2" 2022-01-18';
  const JDK21 = 'current=openjdk version "21.0.1" 2023-10-17';

  it("with .java-version 17 and a JDK 21 worker, the run fails with checks_env naming both majors", async () => {
    const r = await nodeRun({ ".java-version": "17\n" }, "", {}, `${JDK21}\n`);
    expect(r.argvs).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const detail = r.outcome?.status === "failed" ? r.outcome.detail : "";
    expect(detail).toContain("JDK 17 (from .java-version)");
    expect(detail).toContain("found JDK 21");
  });

  it("with the worker's JDK on the wanted major, install and checks run as before", async () => {
    const r = await nodeRun({ ".java-version": "temurin-17.0.2\n" }, "", {}, `${JDK17}\n`);
    expect(r.jdkProbes.length).toBeGreaterThan(0);
    expect(r.argvs.map((c) => c.join(" "))).toEqual(project);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green", jdk: "JDK 17 (.java-version)" } });
  });

  it("a project with no .java-version and no Gradle toolchain reads no JDK", async () => {
    const r = await nodeRun({ "build.gradle": "plugins { id 'java' }\n" }, "", {}, "current=\n");
    expect(r.jdkProbes).toEqual([]);
    expect(r.argvs.map((c) => c.join(" "))).toEqual(project);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green", jdk: expect.stringContaining("no JDK was named in .java-version or the root Gradle toolchain") } });
  });

  it("a failing test on the right JDK is still a red check, not checks_env", async () => {
    const r = await nodeRun({ ".java-version": "17" }, "", { "npm test": [{ exit: 1, out: "BUILD FAILED\n" }] }, `${JDK17}\n`);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm test", jdk: "JDK 17 (.java-version)" } });
  });

  it("with no .java-version, the major comes from the root Gradle toolchain (build.gradle, then build.gradle.kts)", async () => {
    const groovy = await nodeRun({ "build.gradle": "java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }" }, "", {}, `${JDK21}\n`);
    expect(groovy.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    expect(groovy.outcome?.status === "failed" ? groovy.outcome.detail : "").toContain("JDK 17 (from build.gradle)");
    const kts = await nodeRun({ "build.gradle.kts": "java { toolchain { languageVersion.set(JavaLanguageVersion.of(21)) } }" }, "", {}, `${JDK17}\n`);
    expect(kts.outcome?.status === "failed" ? kts.outcome.detail : "").toContain("JDK 21 (from build.gradle.kts)");
    const first = await nodeRun({ ".java-version": "21", "build.gradle": "JavaLanguageVersion.of(17)" }, "", {}, `${JDK21}\n`);
    expect(first.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("a Gradle build only in a subfolder is read: backend/build.gradle.kts naming JDK 21 on a JDK 17 worker is checks_env", async () => {
    const r = await nodeRun({ "package.json": "{}", "backend/build.gradle.kts": "kotlin { jvmToolchain(21) }" }, "", {}, `${JDK17}\n`);
    expect(r.argvs).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const detail = r.outcome?.status === "failed" ? r.outcome.detail : "";
    expect(detail).toContain("JDK 21 (from backend/build.gradle.kts)");
    expect(detail).toContain("found JDK 17");
  });

  it("a root build file is read before a subfolder's, and .java-version before both", async () => {
    const root = await nodeRun({ "backend/build.gradle": "plugins { id 'java' }", "build.gradle": "JavaLanguageVersion.of(17)" }, "", {}, `${JDK21}\n`);
    expect(root.outcome?.status === "failed" ? root.outcome.detail : "").toContain("JDK 17 (from build.gradle)");
    const pinned = await nodeRun({ ".java-version": "21", "backend/build.gradle.kts": "jvmToolchain(17)" }, "", {}, `${JDK21}\n`);
    expect(pinned.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("two build files naming different JDKs fail with checks_env naming both files and both majors", async () => {
    const r = await nodeRun({ "backend/build.gradle.kts": "jvmToolchain(21)", "tools/build.gradle": "JavaLanguageVersion.of(17)" }, "", {}, `${JDK21}\n`);
    expect(r.argvs).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const detail = r.outcome?.status === "failed" ? r.outcome.detail : "";
    expect(detail).toContain("JDK 21 (from backend/build.gradle.kts)");
    expect(detail).toContain("JDK 17 (from tools/build.gradle)");
  });

  it("a project with no build file and no .java-version reads no JDK and runs its checks", async () => {
    const r = await nodeRun({ "package.json": "{}" }, "", {}, "current=\n");
    expect(r.jdkProbes).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("a wanted JDK on a worker with no JDK fails with checks_env saying no JDK was found", async () => {
    const r = await nodeRun({ ".java-version": "17" }, "", {}, "current=sh: java: not found\n");
    expect(r.argvs).toEqual([]);
    expect(r.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const detail = r.outcome?.status === "failed" ? r.outcome.detail : "";
    expect(detail).toContain("JDK 17 (from .java-version)");
    expect(detail).toContain("found no JDK");
  });
});
