// Value types of settings that a component declares and src/core/settings.ts resolves (design 06-settings). Pure.

/** One stored context: its name, its checked real path and whether it is on (contexts_enabled may still switch it). */
export interface ContextSetting { name: string; path: string; enabled: boolean }

/** The scopes: every host the host lists let through, or only the opted-in hosts. */
export const STEPS_SCOPES = ["all", "listed"] as const;

export type StepsScope = (typeof STEPS_SCOPES)[number];
