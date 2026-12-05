// Helpers the API registry's architecture tests share (design 09-api-registry): tests/api-architecture.test.ts,
// tests/api-declarations.test.ts and tests/api-ratchet.test.ts.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isFeatureMapPath } from "../../src/api/feature-map.js";
import type { Declared, Registry } from "../../src/api/registry.js";

export const REPO = join(import.meta.dirname, "..", "..");
export const read = (p: string) => readFileSync(join(REPO, p), "utf8");

/** The files the ratchet scans: the UI server's route files and the dashboard's route map. */
export const SCANNED = [...readdirSync(join(REPO, "src", "ui")).filter((f) => f.endsWith(".ts")).map((f) => `src/ui/${f}`), "web/src/api/routes.ts"];

/** Text with its comments blanked (a `//` after `:` is a URL's, kept). */
export const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/gm, "$1");

/** The /api/v1 route paths in a file's code: no query, no trailing `/` or `.`, `${…}` as `:param`. */
export function apiPaths(text: string): string[] {
  const found = code(text).replace(/\$\{[^}]*\}/g, ":param").matchAll(/\/api\/v1(?:\/[A-Za-z0-9_.:-]*)*/g);
  const path = (m: string) => m.replace(/([^/]):param/g, "$1").replace(/[/.:]+$/, "");
  return [...new Set([...found].map((m) => path(m[0])))].filter((p) => p !== "/api/v1");
}

/** True when a capability declares the path; a `:param` segment stands for any one segment (a page's `${verb}`). */
export function declares(r: Registry, path: string): boolean {
  const segment = (s: string) => (s === ":param" ? "[^/]+" : s.replace(/[.*+?^$()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`^${path.split("/").map(segment).join("/")}$`);
  return isFeatureMapPath(path) || r.capabilities.some((c) => pattern.test(c.path));
}

/** The scanned paths no capability of the registry declares (the feature map is the registry's own). */
export function unregistered(r: Registry, files: Iterable<string>): string[] {
  const paths = new Set<string>();
  for (const text of files) for (const p of apiPaths(text)) if (!declares(r, p)) paths.add(p);
  return [...paths].sort();
}

/** The ratchet's findings: scanned paths not on the list, and the list past its ceiling. */
export function ratchet(found: readonly string[], list: readonly string[], ceiling: number): { unlisted: string[]; over: number } {
  return { unlisted: found.filter((p) => !list.includes(p)), over: Math.max(0, list.length - ceiling) };
}

/** What a declaration lacks of its description, input and output schemas, kind (its method) and permission. */
export function lacks(c: Declared): string[] {
  const out: string[] = [];
  if (typeof c.description !== "string" || c.description.trim() === "") out.push("description");
  if (typeof c.input?.json !== "function" || typeof c.input?.fields !== "object") out.push("input");
  if (typeof c.output?.json !== "function" || typeof c.output?.render !== "function") out.push("output");
  if (c.method !== "GET" && c.method !== "POST") out.push("kind");
  if (c.permission !== "read" && c.permission !== "owner" && c.permission !== "source") out.push("permission");
  return out;
}

export const MOVED_READS = ["/api/v1/items", "/api/v1/schedules", "/api/v1/schedules/runs", "/api/v1/schedules/suggestions"];
export const MOVED_WRITES = ["add", "edit", "pause", "resume", "run", "delete", "draft", "improve"].map((v) => `/api/v1/schedules/${v}`);
