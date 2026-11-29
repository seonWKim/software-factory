import { useState } from "react";

// A choice the owner made on a page (a view toggle, a filter), kept in this browser only (local storage) so the page
// comes back with it after a visit elsewhere or a reload. Never sent to the server. Keys are namespaced `sf.<page>.<choice>`.

/** The stored choice under `key` when it is one of `allowed`; otherwise (missing, stale, unreadable storage) `fallback`. */
export function readStoredChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    // Storage is blocked (WebKit private mode can throw): the default choice.
    return fallback;
  }
}

/** Stores `value` under `key`; does nothing when storage is blocked. */
export function writeStoredChoice(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage is blocked: the choice lasts until reload.
  }
}

/** A choice read once from local storage (validated against `allowed`, else `fallback`) and written back on each change. */
export function useStoredChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => readStoredChoice(key, allowed, fallback));
  const choose = (next: T) => {
    setValue(next);
    writeStoredChoice(key, next);
  };
  return [value, choose];
}
