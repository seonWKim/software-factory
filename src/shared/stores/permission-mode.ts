// Store contract types split out of src/controller/settings/permission-mode.setting.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

/** The values, tightest first: ask before every write, before irreversible ones only, or never. */
export const PERMISSION_MODES = ["ask_all", "ask_irreversible", "full"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];
