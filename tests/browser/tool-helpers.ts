// The Browser tool as an implement run gets it, for the tool tests: a tool context in a run folder and the implement
// role's tools with a backend selected (or none).
import { readPage } from "../../src/browser/read-page.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import type { BrowserBackend } from "../../src/interfaces/browser.js";
import type { SandboxHandle } from "../../src/shared/sandbox.js";
import { guardPolicy } from "../../src/shared/tools/policy.js";
import type { ToolContext, ToolSpec } from "../../src/shared/tools/types.js";
import implementRole from "../../src/worker/roles/implement.role.js";
import { toolsNamed } from "../../src/worker/support.js";
import { setupOf } from "./fake-backend.js";

/** A tool context in `workdir`; the NoOp sandbox only resolves paths (checkPath), no browser is started. */
export const ctxIn = (workdir: string, deny_paths: string[] = []): ToolContext => ({
  sandbox: new NoOpSandbox(workdir),
  handle: { workdir } as SandboxHandle,
  policy: guardPolicy({ workdir, deny_paths, writable_paths: [], env_allowlist: {} }),
});

export const browserOf = (tools: readonly ToolSpec[]) => tools.filter((t) => t.name === "Browser");

/** The implement role's tools as roleSpec builds them, with `backend` selected (or none). */
export const implementTools = (backend: BrowserBackend | null) =>
  toolsNamed(implementRole.tools ?? [], backend === null ? null : (ask) => readPage(setupOf(backend), ask));
