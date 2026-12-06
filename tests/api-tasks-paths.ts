// The tasks paths the api-tasks-* tests share: the nine owner writes, the preview read, and the comment-blanking reader.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
/** Text with its comments blanked. */
export const code = (p: string) => readFileSync(join(REPO, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/gm, "$1");

export const WRITES: ReadonlyArray<readonly [string, string]> = [
  ["tasks.edit", "/api/v1/tasks/edit"], ["tasks.done", "/api/v1/tasks/done"], ["tasks.reopen", "/api/v1/tasks/reopen"],
  ["tasks.delete", "/api/v1/tasks/delete"], ["tasks.sub", "/api/v1/tasks/sub"], ["tasks.body", "/api/v1/tasks/body"],
  ["tasks.build", "/api/v1/tasks/build"], ["tasks.create-in-project", "/api/v1/tasks/create"], ["tasks.project", "/api/v1/tasks/project"],
];
export const PREVIEW = "/api/v1/tasks/preview";
export const PATHS = [PREVIEW, ...WRITES.map(([, p]) => p)];
