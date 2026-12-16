// packs.approvals: approve or revoke a pack tool or MCP server, or add a pack. Its handler is still reached through a
// dynamic import of src/ui/packs-api.ts, the one the hand-wired route calls (src/api/legacy.ts).
import { type Declared, declare } from "../registry.js";
import { type Answer, wiredPost } from "../legacy.js";
import { jsonObject, object, optional, string } from "../schema.js";

export const PACKS: readonly Declared[] = [
  declare({
    id: "packs.approvals", area: "packs", permission: "owner", method: "POST", path: "/api/v1/packs/approvals",
    description: "Approve or revoke a pack tool or MCP server (action approve or revoke, kind, name, description_hash), or add a pack from a descriptor file (action add, path). 400 for a bad body, 403 without approve_tool.",
    input: object({ action: string(), kind: optional(string()), name: optional(string()), description_hash: optional(string()), path: optional(string()) }), output: jsonObject(),
    run: wiredPost((d) => d.pauses?.auth !== undefined, async (d, i: Answer) => (await import("../../ui/packs-api.js")).writePackApproval(d, d.pauses!, i)),
  }),
];
