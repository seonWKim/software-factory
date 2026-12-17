# 04-companions: history

## History

- **The checked-in `path_companions` held the file-level pairs** (decision changed 2026-12-17, wi_9ba6a445, "The file-level pairs of `factory.config.json` are annotations"). Before, `factory.config.json` declared `src/config-keys.ts` to `tests/config-keys.test.ts`, `docs/design/` to `docs/design.md`, `src/controller/migrations/` and `src/impl/store/sqlite/schema.ts` to `src/controller/table-docs.ts`, and `src/interfaces/factory-store.ts` to `src/impl/store/sql/`, `src/impl/store/sqlite/schema.ts` and `tests/store-contract.test.ts`. A parent folder such as `src/controller/` in a triage answer added the table-docs file; now only a path under `src/controller/migrations/` does. Removal plan before: a follow-up moves the file-level and folder-level entries, then the loader warns on an entry without `with`, then refuses one; the folder-level and generated-file entries and the warning are still to do.
