// Store contract types split out of src/core/schedule-cadence.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

export const CADENCE_KINDS = ["interval", "daily", "weekly", "cron"] as const;

export type CadenceKind = (typeof CADENCE_KINDS)[number];

export interface Cadence { kind: CadenceKind; spec: string }
