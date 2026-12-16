// routines.retired: the retired routine routes, which answer 404 (design 08-schedules). It has no handler in src/ui/.
import { type Declared, declare, refuse } from "../registry.js";
import { jsonObject, object } from "../schema.js";

export const ROUTINES: readonly Declared[] = [
  declare({
    id: "routines.retired", area: "routines", permission: "read", method: "GET", path: "/api/v1/routines",
    description: "The retired routine routes (design 08-schedules): a read answers 404, as every path under it does; the schedules are at /api/v1/schedules.",
    input: object({}), output: jsonObject(),
    run: () => refuse(404, "Not found."),
  }),
];
