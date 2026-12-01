// The one "is this a plain object" check: an object that is not null and not an array.

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
