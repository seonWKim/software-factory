// A golden replay of a review, triage or resolve case that has a `base_sha` runs on that commit (design 06-measurement).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { goldenCasesByRole } from "../../runtime/index.js";

const BASE_CHECKOUT_ROLES = ["review", "triage", "resolve"]; // implement checks out its own base_sha (implementReplayRunner)

/** `runner`, with a review, triage or resolve replay of a case that has a `base_sha` run on that commit: it is checked out in the replay sandbox before the agent starts. A failed checkout throws, so the replay is errored. */
export function baseCheckoutRunner<H, S extends { role: string; work_item_id: string; sandbox: H; env_allowlist: Readonly<Record<string, string>> }, R>(
  runner: { run(spec: S): Promise<R> },
  sandbox: { exec(h: H, cmd: readonly string[], opts: { env: Readonly<Record<string, string>> }): Promise<{ exit_code: number | null }> },
  rolesDir: string,
): { run(spec: S): Promise<R> } {
  return {
    run: async (spec) => {
      const dir = BASE_CHECKOUT_ROLES.includes(spec.role) ? goldenCasesByRole(rolesDir).get(spec.role) : undefined;
      for (const id of dir ?? []) {
        const meta = JSON.parse(readFileSync(join(rolesDir, spec.role, "golden", id, "case.json"), "utf8")) as { work_item_id?: unknown; base_sha?: unknown };
        if ((typeof meta.work_item_id === "string" ? meta.work_item_id : `golden_${id}`) !== spec.work_item_id || typeof meta.base_sha !== "string") continue;
        const r = await sandbox.exec(spec.sandbox, ["git", "checkout", "--detach", meta.base_sha], { env: spec.env_allowlist });
        if (r.exit_code !== 0) throw new Error(`git checkout failed in the replay sandbox (case ${id})`);
        break;
      }
      return runner.run(spec);
    },
  };
}
