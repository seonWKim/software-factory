// The system capabilities of the hand-wired paths that fit no page area (design 05-restarts, 08-schedules, 09-dashboard-system):
// Migrate now, the supervisor's offers and Start and Restart now, the pack approvals and the retired routine routes. The
// handlers stay in src/ui/migrate-api.ts and packs-api.ts; each run calls the one its hand-wired route calls
// (src/api/legacy.ts), through a dynamic import. system.choose-path opens the owner's OS chooser through the selected
// PathChooser plugin (docs/plugins/path-chooser.md).
import { isAbsolute } from "node:path";
import { PATH_KINDS, type PathChooser, chooseOne } from "../../path-chooser/path-chooser.js";
import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, answered, wiredPost } from "../legacy.js";
import { array, boolean, integer, jsonObject, number, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected PathChooser plugin (compose.ts buildUiParts); null or absent while plugins.path_chooser is left out. */
    path_chooser?: PathChooser | null;
  }
}

const OUT = jsonObject();
const migrates = (d: { pauses?: unknown; migrate?: unknown }): boolean => d.pauses !== undefined && d.migrate !== undefined;

const LOAD = object({
  says: string(), load_1m: number(), load_5m: number(), load_15m: number(), cores: integer(), top: array(object({ name: string(), kind: string(), processes: integer(), cpu_percent: number(), folders: array(string()), items: array(string()) })),
});

export const SYSTEM: readonly Declared[] = [
  declare({
    id: "system.load", area: "system", permission: "read", method: "GET", path: "/api/v1/system/load",
    description: "This computer's load: says (what the load means for its cores, and its memory, in words), the 1, 5 and 15 minute load averages, its cores and the programs that use the most CPU "
      + "(name, kind: test run, run, factory or other; how many processes, CPU percent together, where 100 is one core; the checkout folders and the items running there; never arguments or environment).",
    input: object({}), output: LOAD,
    run: async (c) => {
      const [{ MEMORY_SAMPLE_MS, itemLookup, loadWords, readHostLoad, runningItems }, { Withholder }] = await Promise.all([import("../../shared/host-load.js"), import("../../ui/withhold.js")]);
      const w = new Withholder(c.d.scanner);
      const running = await Promise.all((await runningItems(c.d.store)).map(async (it) => ({ ...it, title: it.title === null ? null : (await w.plain(it.title)).text })));
      const [load, [sample]] = await Promise.all([readHostLoad(undefined, undefined, undefined, itemLookup(running)), c.d.store.listHostSamples(MEMORY_SAMPLE_MS)]);
      return { says: loadWords(load, sample ?? null), ...load };
    },
  }),
  declare({
    id: "migrate.run", area: "migrate", permission: "owner", method: "POST", path: "/api/v1/migrate", status: 202,
    description: "Migrate now: without confirm the dry run (200 with what would change); with confirm: true the migration starts in the background (202). 403 for anyone but the owner, 409 with no live supervisor or a migration under way.",
    input: object({ confirm: optional(boolean()) }), output: OUT,
    run: wiredPost(migrates, async (d, i: Answer) => (await import("../../ui/migrate-api.js")).postMigrate(d.migrate!, d.pauses!, i)),
  }),
  declare({
    id: "migrate.contract", area: "migrate", permission: "owner", method: "POST", path: "/api/v1/migrate/contract",
    description: "Approve the pending contract migrations (the Needs-you checkpoint, `/approve`, `factory migrate --contract`): without confirm, or with dry_run: true, the checkpoint and the dry run (200, nothing changes); with confirm: true the dry run prints, then each table with rows is archived to db/backups (the manifest reason names the approver) and dropped, with no drain (200 with the ids applied). A busy database is retried, three attempts in all. 403 for anyone but the owner, 500 when a migration failed (it is not recorded).",
    input: object({ confirm: optional(boolean()), dry_run: optional(boolean()) }), output: OUT,
    run: wiredPost(migrates, async (d, i: Answer) => (await import("../../ui/migrate-api.js")).postContract(d.migrate!, d.pauses!, i)),
  }),
  declare({
    id: "migrate.contract-reject", area: "migrate", permission: "owner", method: "POST", path: "/api/v1/migrate/contract/reject",
    description: "Reject the pending contract migrations (`/reject`): every table stays, each pending contract id is stored in runtime_contract_rejections and the Needs-you checkpoint stops asking until a new contract migration lands (200 with the ids stored). `/approve` still runs a rejected contract. 403 for anyone but the owner.",
    input: object({}), output: OUT,
    run: wiredPost(migrates, async (d) => (await import("../../ui/migrate-api.js")).postContractReject(d.migrate!, d.pauses!)),
  }),
  declare({
    id: "supervisor.read", area: "supervisor", permission: "read", method: "GET", path: "/api/v1/supervisor",
    description: "What Migrate now, Start and Restart now may do, each offer with its reason when it is not offered, and the page's CSRF token; 404 on a server with no supervisor.",
    input: object({}), output: OUT,
    run: async (c) => {
      const { readSupervisor } = await import("../../ui/migrate-api.js");
      return c.d.migrate !== undefined && c.d.pauses !== undefined ? answered(readSupervisor(c.d.migrate, c.d.pauses)) : refuse(404, "Not found.");
    },
  }),
  declare({
    id: "supervisor.write", area: "supervisor", permission: "owner", method: "POST", path: "/api/v1/supervisor", status: 202,
    description: "File a request for the supervisor's next poll: action start or restart, with confirm: true. 202 with the action; 400 for another action or no confirm, 403 for anyone but the owner, 409 when it is not offered.",
    input: object({ action: string(), confirm: optional(boolean()) }), output: OUT,
    run: wiredPost(migrates, async (d, i: Answer) => (await import("../../ui/migrate-api.js")).postSupervisor(d.migrate!, d.pauses!, i)),
  }),
  declare({
    id: "packs.approvals", area: "packs", permission: "owner", method: "POST", path: "/api/v1/packs/approvals",
    description: "Approve or revoke a pack tool or MCP server (action approve or revoke, kind, name, description_hash), or add a pack from a descriptor file (action add, path). 400 for a bad body, 403 without approve_tool.",
    input: object({ action: string(), kind: optional(string()), name: optional(string()), description_hash: optional(string()), path: optional(string()) }), output: OUT,
    run: wiredPost((d) => d.pauses?.auth !== undefined, async (d, i: Answer) => (await import("../../ui/packs-api.js")).writePackApproval(d, d.pauses!, i)),
  }),
  declare({
    id: "routines.retired", area: "routines", permission: "read", method: "GET", path: "/api/v1/routines",
    description: "The retired routine routes (design 08-schedules): a read answers 404, as every path under it does; the schedules are at /api/v1/schedules.",
    input: object({}), output: OUT,
    run: () => refuse(404, "Not found."),
  }),
  declare({
    id: "system.choose-path", area: "system", permission: "owner", method: "POST", path: "/api/v1/system/choose-path",
    description: "Open the owner's OS chooser for a folder or a file (kind), starting in the absolute folder start if given, and answer { path } with the picked absolute path, { cancelled: true } when the owner cancels, or { unsupported: true } when this host has no chooser (off macOS, or plugins.path_chooser left out). 400 for another kind or a start that is not an absolute path, 403 for anyone but the owner, 409 busy while a chooser dialog is already open.",
    input: object({ kind: oneOf(PATH_KINDS), start: optional(string()) }), output: OUT,
    run: async (c, i) => {
      if (i.start !== undefined && !isAbsolute(i.start)) return refuse(400, "Give start as an absolute folder path.");
      const chooser = c.d.settings?.path_chooser ?? null;
      if (chooser === null) return { unsupported: true };
      const picked = await chooseOne(chooser, i.start === undefined ? { kind: i.kind } : { kind: i.kind, start: i.start });
      return picked === "busy" ? refuse(409, "Busy: a chooser dialog is already open.") : picked;
    },
  }),
];
