// The results folder of a golden replay (design 08-cleanup): `reviewReplay` writes `<OS temp>/software-factory-golden/
// <run id>/<n>` and nothing removed it. Each run id folder is a resource with no item; the sweep's idle rule keeps it
// for `cleanup.keep_hours` after its newest change. Reads change times only, so it needs no Clock.

import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderSize } from "../../folder-size.js";
import { type CleanupEnv, type Resource, defineCleanupHandler } from "../../handler.js";

const KIND = "golden-results";

/** The newest change time under `dir`, the folder itself included (ms). */
async function newest(dir: string): Promise<number> {
  const s = await lstat(dir);
  let at = s.mtimeMs;
  if (!s.isDirectory()) return at;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    at = Math.max(at, await newest(join(dir, name)).catch(() => 0));
  }
  return at;
}

async function list(): Promise<Resource[]> {
  const root = join(tmpdir(), "software-factory-golden");
  const out: Resource[] = [];
  for (const name of (await readdir(root).catch(() => [] as string[])).sort()) {
    const path = join(root, name);
    if (!(await lstat(path).catch(() => null))?.isDirectory()) continue;
    out.push({ kind: KIND, key: path, label: `golden replay results ${path}`, item_id: null, data: { path }, idle_since: await newest(path).catch(() => 0) });
  }
  return out;
}

export default defineCleanupHandler({
  name: KIND,
  order: 16,
  list,
  accepts: (r) => r.kind === KIND && typeof r.data.path === "string",
  keep: async () => null,
  async cleanup(r, env: CleanupEnv) {
    const path = String(r.data.path);
    const bytes = await folderSize(env, path).catch(() => 0);
    await rm(path, { recursive: true, force: true });
    return { bytes };
  },
});
