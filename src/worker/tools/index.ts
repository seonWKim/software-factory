// The agent's file and shell tools, defined once, with their guards enforced here rather than by a harness's
// settings (design §5, Sandbox). Any AgentRunner can expose them. Tools reach the run folder only through
// `Sandbox.exec`, with paths as argv entries. Egress scanning of their output stays with the caller (G5).
//
// Guarantees: Read, Glob, Grep, Write and Edit never touch a path under deny_paths (or a `.env` file), in its
// written or its symlink-resolved form, and never a path outside the workdir and writable_paths. Bash gets
// only `policy.env` and refuses a secret-looking env_allowlist key; it is not path-checked. Browse GETs only
// `policy.browse_url` and never reaches the sandbox. Browser is not in TOOLS: it is built per run from the selected
// backend (browserTool, through toolsNamed in src/worker/support.ts), and only while browser.backend selects one.

import { Bash } from "./bash.js";
import { Browse, fetchOwnerUrl } from "./browse.js";
import { Edit, Read, Write } from "./file-tools.js";
import { Glob, Grep } from "./search-tools.js";
import type { GrantTools, ToolSpec } from "../../shared/tools/types.js";

export { Bash } from "./bash.js";
export { Browse } from "./browse.js";
export { BROWSER_TOOL, type ReadPage, browserTool } from "./browser.js";
export { Edit, Read, Write } from "./file-tools.js";
export { Glob, Grep } from "./search-tools.js";

/** The shared tools, in a fixed order. */
export const TOOLS: readonly ToolSpec[] = [Read, Glob, Grep, Write, Edit, Bash, Browse];
/** What a schedule's grants hand out (src/core/schedule-grants.ts `GrantBrokerDeps.tools`). */
export const GRANT_TOOLS: GrantTools = { Write, Edit, fetchOwnerUrl };
