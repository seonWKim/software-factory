// Migrate now, the contract approval and the supervisor's offers (design 05-restarts, 09-dashboard-system): migrate.run,
// migrate.contract, migrate.contract-reject, supervisor.read and supervisor.write. Their handlers are still reached through a
// dynamic import of src/ui/migrate-api.ts, the one each hand-wired route calls (src/api/legacy.ts).
import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, answered, wiredPost } from "../legacy.js";
import { boolean, jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();
const migrates = (d: { pauses?: unknown; migrate?: unknown }): boolean => d.pauses !== undefined && d.migrate !== undefined;

export const MIGRATE: readonly Declared[] = [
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
];
