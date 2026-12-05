// RFC 0015 M3 leftover: the worker's outbox and inbox (§5.2). The inbox dedupes what the worker consumed; the outbox
// carries what it emits. Additive: no code reads or writes them yet.

import { ensureComponentTables } from "../../bus/index.js";
import { defineMigration } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  up: (db) => ensureComponentTables(db, "worker"),
});
