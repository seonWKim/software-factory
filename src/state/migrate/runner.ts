// Applies timestamped migrations after the frozen baseline (RFC 0015 §6.3, §12). Each applied migration is a
// row in runtime_schema_migrations (D10). A breaking or contract migration first backs up the tables it names
// (D1, D4) when the caller gives a backup folder, and a breaking one is verified right after it runs (D2).

import { sha256Hex } from "../../shared/hash.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findDescriptorFiles, forgetOnFailure } from "../discovery.js";
import { backupTables } from "./backup.js";
import { tableExists } from "./copy-tables.js";
import { CONTRACT_WINDOW_DAYS, MIGRATION_FILE, type Migration, type MigrationDb, type MigrationDescriptor } from "./migration.js";

/** The code root: src/ (tests) or dist/ (built); this file is src/state/migrate/runner.ts. */
export const CODE_ROOT = join(import.meta.dirname, "..", "..");

export const MIGRATIONS_TABLE = "runtime_schema_migrations";

const CREATE = `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    id            TEXT PRIMARY KEY,
    component     TEXT NOT NULL,
    change_kind   TEXT NOT NULL,
    checksum      TEXT NOT NULL,
    backup_dir    TEXT,
    started_at    TEXT NOT NULL,
    finished_at   TEXT NOT NULL
  )`;

let cached: Promise<Migration[]> | null = null;

/** Every `*.migration.ts` (`.js` once built) under the code root, in timestamp order. */
export function discoverMigrations(root: string = CODE_ROOT): Promise<Migration[]> {
  if (root === CODE_ROOT && cached) return cached;
  const load = (async () => {
    const out: Migration[] = [];
    for (const file of findDescriptorFiles(root, MIGRATION_FILE)) {
      const name = file.split(/[\\/]/).pop()!;
      const m = MIGRATION_FILE.exec(name)!;
      const mod = (await import(pathToFileURL(file).href)) as { default?: MigrationDescriptor };
      if (mod.default?.kind !== "migration") throw new Error(`${file}: default export must be defineMigration(...)`);
      out.push({ ...mod.default, id: name.replace(/\.migration\.(?:ts|js)$/, ""), component: m[2]! });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  })();
  return root === CODE_ROOT ? (cached = forgetOnFailure(load, () => (cached = null))) : load;
}

async function applied(db: MigrationDb): Promise<Set<string>> {
  if (!(await tableExists(db, MIGRATIONS_TABLE))) return new Set();
  return new Set((await db.all(`SELECT id FROM ${MIGRATIONS_TABLE}`)).map((r) => String(r.id)));
}

/**
 * The migrations not yet applied. Read-only. Contract migrations are left out unless `contract` is set: they run
 * only when the owner asks (`npm run migrate -- --contract`), so they never hold up a start or an update.
 */
export async function pendingMigrations(db: MigrationDb, migrations?: readonly Migration[], contract = false): Promise<Migration[]> {
  const all = migrations ?? (await discoverMigrations());
  const done = await applied(db);
  return all.filter((m) => !done.has(m.id) && (m.change === "contract") === contract);
}

/**
 * Why a contract migration may not run yet: a migration it follows is not applied. Null when it may run, at any age:
 * the owner's approval, not a wait, decides when (design 10-event-driven).
 */
async function contractNotReady(db: MigrationDb, m: Migration): Promise<string | null> {
  for (const id of m.after ?? []) if ((await appliedAt(db, id)) === null) return `${id} is not applied`;
  return null;
}

/** When a migration was applied (its finished_at), or null when it is not. */
async function appliedAt(db: MigrationDb, id: string): Promise<string | null> {
  if (!(await tableExists(db, MIGRATIONS_TABLE))) return null;
  const [row] = await db.all(`SELECT finished_at FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [id]);
  return row ? String(row.finished_at) : null;
}

/** A pending contract migration the owner may approve: what it drops, and when the down path's window ends. */
export interface ContractCheckpoint {
  readonly id: string;
  /** Each table it drops that exists, with its row count (a table with rows is archived to db/backups first). */
  readonly tables: readonly { readonly table: string; readonly rows: number }[];
  /** The newest `after` migration's applied day plus CONTRACT_WINDOW_DAYS (YYYY-MM-DD). */
  readonly window_end: string;
}

/**
 * The contract migrations waiting for the owner: not applied, every `after` migration applied. Read-only, derived from
 * the migrations table and the tables themselves; nothing is stored for it.
 */
export async function pendingContracts(db: MigrationDb, migrations?: readonly Migration[]): Promise<ContractCheckpoint[]> {
  const out: ContractCheckpoint[] = [];
  const rejected = await rejectedContracts(db);
  for (const m of await pendingMigrations(db, migrations, true)) {
    if (rejected.has(m.id)) continue;
    const days = await Promise.all((m.after ?? []).map((id) => appliedAt(db, id)));
    if (days.includes(null)) continue;
    const newest = Math.max(...days.map((d) => Date.parse(d!)));
    const tables = [];
    for (const table of await existingTables(db, m.tables)) {
      tables.push({ table, rows: Number((await db.all(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n ?? 0) });
    }
    out.push({ id: m.id, tables, window_end: new Date(newest + CONTRACT_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10) });
  }
  return out;
}

const REJECTIONS_TABLE = "runtime_contract_rejections";

/** The contract migration ids the owner rejected; empty while the table does not exist yet. */
async function rejectedContracts(db: MigrationDb): Promise<Set<string>> {
  if (!(await tableExists(db, REJECTIONS_TABLE))) return new Set();
  return new Set((await db.all(`SELECT contract_id FROM ${REJECTIONS_TABLE}`)).map((r) => String(r.contract_id)));
}

/** Stores each pending contract id as rejected (the tables stay) and returns the ids it stored. Safe to run twice. */
export async function rejectPendingContracts(db: MigrationDb, now: string): Promise<string[]> {
  if (!(await tableExists(db, REJECTIONS_TABLE))) return [];
  const ids = (await pendingContracts(db)).map((c) => c.id);
  for (const id of ids) await db.run(`INSERT OR IGNORE INTO ${REJECTIONS_TABLE} (contract_id, rejected_at) VALUES (?, ?)`, [id, now]);
  return ids;
}

interface ApplyOptions {
  /** Where breaking migrations back up their tables; null skips the backup (an in-memory or empty database). */
  readonly backupDir: string | null;
  readonly now: () => string;
  readonly print?: (line: string) => void;
  readonly migrations?: readonly Migration[];
  /** Runs the pending contract migrations instead (and only those whose `after` migrations are all applied). */
  readonly contract?: boolean;
  /** Who approved the contract run: the archive manifest's reason reads `before migration <id>, approved by <approver>`. */
  readonly approver?: string;
  /**
   * Runs each migration that would apply inside a savepoint and rolls it back: its report lines print, nothing is
   * backed up, recorded or changed (`npm run migrate -- --contract --dry-run`).
   */
  readonly dryRun?: boolean;
}

/** The database a migration's `up` gets from the runner: `print` reports what it did, one line at a time. */
interface ReportingDb extends MigrationDb {
  readonly print: (line: string) => void;
}

/** Where a migration's `up` prints its report: the runner's print, or nowhere when the caller gave none. */
export function printerOf(db: MigrationDb): (line: string) => void {
  return (db as Partial<ReportingDb>).print ?? (() => {});
}

function reporting(db: MigrationDb, print: (line: string) => void): ReportingDb {
  return { dialect: db.dialect, all: (s, p) => db.all(s, p), run: (s, p) => db.run(s, p), print };
}

const DRY_RUN = "migrate_dry_run";

/** `up` inside a savepoint that is always rolled back: what the migration would do, printed, and nothing changed. */
async function dryRun(db: MigrationDb, m: Migration, print: (line: string) => void): Promise<void> {
  print(`dry run of ${m.id} (rolled back, nothing changes):`);
  await db.run(`SAVEPOINT ${DRY_RUN}`);
  try {
    await m.up(reporting(db, (l) => print(`  ${l}`)));
  } finally {
    await db.run(`ROLLBACK TO ${DRY_RUN}`);
    await db.run(`RELEASE ${DRY_RUN}`);
  }
}

/** Applies every pending migration in order; returns the ids applied (with `dryRun`: the ids that would apply). */
export async function applyMigrations(db: MigrationDb, opts: ApplyOptions): Promise<string[]> {
  const pending = await pendingMigrations(db, opts.migrations, opts.contract);
  if (pending.length === 0) return [];
  if (!opts.dryRun) await db.run(CREATE);
  const out: string[] = [];
  for (const m of pending) {
    const started_at = opts.now();
    const wait = m.change === "contract" ? await contractNotReady(db, m) : null;
    if (wait) {
      opts.print?.(`skipping ${m.id}: ${wait}`);
      continue;
    }
    if (opts.dryRun) {
      await dryRun(db, m, opts.print ?? (() => {}));
      out.push(m.id);
      continue;
    }
    let backup: string | null = null;
    if (m.change !== "additive" && m.tables.length > 0) {
      const present = await existingTables(db, m.tables);
      const rows = await anyRows(db, present);
      // D4: a contract never drops a row that was not archived first.
      if (rows && opts.backupDir === null && m.change === "contract") throw new Error(`${m.id} drops tables with rows but has no backup folder to archive them to`);
      if (rows && opts.backupDir !== null) {
        backup = join(opts.backupDir, `${started_at.replace(/[:.]/g, "")}-${m.id}`);
        const manifest = await backupTables(db, present, backup, { id: m.id, reason: `before migration ${m.id}${opts.approver ? `, approved by ${opts.approver}` : ""}`, created_at: started_at });
        const rows = Object.values(manifest.tables).reduce((n, t) => n + t.rows, 0);
        opts.print?.(`backed up ${present.length} tables (${rows} rows) to ${backup}`);
      }
    }
    opts.print?.(`applying ${m.id}`);
    await m.up(reporting(db, opts.print ?? (() => {})));
    const problems = m.verify ? await m.verify(db) : [];
    if (problems.length > 0) throw new Error(`${m.id} failed verification, not recorded as applied: ${problems.join("; ")}`);
    await db.run(
      `INSERT INTO ${MIGRATIONS_TABLE} (id, component, change_kind, checksum, backup_dir, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [m.id, m.component, m.change, sha256Hex(String(m.up)), backup, started_at, opts.now()],
    );
    out.push(m.id);
  }
  return out;
}

async function existingTables(db: MigrationDb, tables: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const t of tables) if (await tableExists(db, t)) out.push(t);
  return out;
}

async function anyRows(db: MigrationDb, tables: readonly string[]): Promise<boolean> {
  for (const t of tables) if ((await db.all(`SELECT 1 AS x FROM ${t} LIMIT 1`)).length > 0) return true;
  return false;
}
