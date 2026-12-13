// The Data page's capabilities (design 09-dashboard-spend-data): the tables, one table's rows, the autonomy numbers and Ask.
// api.ts answers the three reads (src/api/legacy.ts viaApi); Ask calls src/ui/data-ask.ts, as its hand-wired route does,
// through a dynamic import. Hidden columns read as [hidden] and every string leaves through the Withholder.
import { type Declared, declare } from "../registry.js";
import { viaApi, wiredPost } from "../legacy.js";
import { jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();

export const DATA: readonly Declared[] = [
  declare({
    id: "data.tables", area: "data", permission: "read", method: "GET", path: "/api/v1/data/tables",
    description: "The store's tables with their columns and row counts, hidden columns marked.",
    input: object({}), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/data/tables", i),
  }),
  declare({
    id: "data.table", area: "data", permission: "read", method: "GET", path: "/api/v1/data/tables/:name",
    description: "One page of a table's rows, newest first (page from 1, limit, and col with val to filter); 400 for a bad page, limit or a col without val, 404 for a table or column the schema lacks or a hidden one.",
    input: object({ name: string(), page: optional(string()), limit: optional(string()), col: optional(string()), val: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/data/tables/:name", i),
  }),
  declare({
    id: "data.autonomy", area: "data", permission: "read", method: "GET", path: "/api/v1/data/autonomy",
    description: "The autonomy numbers `factory stats` prints: how much of the work the factory did without the owner.",
    input: object({}), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/data/autonomy", i),
  }),
  declare({
    id: "data.ask", area: "data", permission: "owner", method: "POST", path: "/api/v1/data/ask",
    description: "Ask the data a question in words (1 to 1000 characters): a model writes one read-only query, the checks run it, and the answer holds the query and its rows. 400 for a bad question, 403 for anyone but the owner, 409 on a store with no read-only query.",
    input: object({ question: string() }), output: OUT,
    run: wiredPost((d) => d.settings?.ask !== undefined, async (d, i) => (await import("../../ui/data-ask.js")).askData(d, d.settings!.ask!, i)),
  }),
];
