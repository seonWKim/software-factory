// The agent's file and shell tools, defined once, with their guards enforced here rather than by a harness's
// settings (design §5, Sandbox). Any AgentRunner can expose them. Tools reach the run folder only through
// `Sandbox.exec`, with paths as argv entries. Egress scanning of their output stays with the caller (G5).
//
// Guarantees: Read, Glob, Grep, Write and Edit never touch a path under deny_paths (or a `.env` file), in its
// written or its symlink-resolved form, and never a path outside the workdir and writable_paths. Bash gets
// only `policy.env` and refuses a secret-looking env_allowlist key; it is not path-checked. Browse GETs only
// `policy.browse_url` and never reaches the sandbox. Browser (toolsFor, only while browser.backend selects a backend)
// opens pages in that backend under the site policy of src/browser/routing.ts (design 05-browser).

import { Bash } from "./bash.js";
import { Browse, fetchOwnerUrl } from "./browse.js";
import { type ReadPage, browserTool } from "./browser.js";
import { Edit, Read, Write } from "./file-tools.js";
import { Glob, Grep } from "./search-tools.js";
import type { GrantTools, ToolSpec } from "../../shared/tools/types.js";

export { Bash } from "./bash.js";
export { Browse } from "./browse.js";
export { Edit, Read, Write } from "./file-tools.js";
export { Glob, Grep } from "./search-tools.js";

/** The shared tools, in a fixed order. */
export const TOOLS: readonly ToolSpec[] = [Read, Glob, Grep, Write, Edit, Bash, Browse];

/** The shared tools, and the Browser tool last when `browser.backend` selects a backend (its page read); null (`none`): TOOLS alone. */
export function toolsFor(readPage: ReadPage | null): readonly ToolSpec[] {
  return readPage === null ? TOOLS : [...TOOLS, browserTool(readPage)];
}
/** What a schedule's grants hand out (src/core/schedule-grants.ts `GrantBrokerDeps.tools`). */
export const GRANT_TOOLS: GrantTools = { Write, Edit, fetchOwnerUrl };
