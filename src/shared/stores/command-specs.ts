// Store contract types split out of src/core/command-specs.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

export type CommandName = "approve" | "reject" | "revise" | "retry" | "resolve" | "paths" | "hold" | "note" | "budget" | "verdict" | "standing" | "link" | "help";
