// The interactive session capabilities (design 05-interactive-sessions): session.release, Release, ends an open
// session as `factory session abandon` does (abandonSession in src/core/session.ts, the one place that ends one), so
// the queued runs it holds are claimed again. `factory session release` calls only this capability. The open sessions
// are this machine's files under <state_dir>/sessions/, the state folder the UI process was built with (Migrate's).
// Code outside src/api/ is imported inside the run, so scripts/gen-api.mjs never loads it.

import { join } from "node:path";
import { type Declared, declare, refuse } from "../registry.js";
import { array, object, optional, string } from "../schema.js";

export const SESSIONS: readonly Declared[] = [
  declare({
    id: "session.release", area: "session", permission: "owner", method: "POST", path: "/api/v1/sessions/release",
    description: "Release: end the open interactive session on work_item_id (or the only open one on this machine) as `factory session abandon` does, "
      + "so the queued runs it holds can start. The session's branch and run folder are kept. 409 when no such session is open, 403 for anyone but the owner.",
    input: object({ work_item_id: optional(string()) }),
    output: object({ lines: array(string()) }),
    run: async (c, i) => {
      const pauses = c.d.pauses, m = c.d.migrate; // write-routes.ts serves the registry's writes only with pauses wired
      if (pauses === undefined || m === undefined) return refuse(404, "Not found.");
      const [{ ownerOf }, { abandonSession }, { FileSessionFiles }] = await Promise.all([
        import("../../ui/rules-api.js"), import("../../core/session.js"), import("../../session-cmd.js"),
      ]);
      const who = await ownerOf(c.d, pauses, "releases an interactive session");
      if ("error" in who) return refuse(403, who.error);
      const id = i.work_item_id as import("../../shared/types.js").WorkItemId | undefined;
      const r = await abandonSession({ store: c.d.store, files: new FileSessionFiles(join(m.stateDir, "sessions")) }, id === undefined ? {} : { id });
      return r.ok ? { lines: r.lines } : refuse(409, r.lines.join(" "));
    },
  }),
];
