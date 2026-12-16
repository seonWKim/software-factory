// The `regen-api` git merge driver (design 05-dependencies): .gitattributes names it, but the repository's git config,
// which is not versioned, holds the command. Setup writes it; a second run finds it in place and changes nothing.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SetupStep } from "../../../setup.js";
import type { GuidedState } from "./guided.js";

export const MERGE_DRIVER = {
  name: "regen-api",
  title: "Regenerate the generated API files when their sources merge cleanly",
  command: "sh scripts/regen-generated.sh %O %A %B %P",
} as const;

const git = (root: string, args: string[]) => promisify(execFile)("git", args, { cwd: root, timeout: 10_000 });

async function read(root: string, key: string): Promise<string | null> {
  try {
    return (await git(root, ["config", "--local", "--get", key])).stdout.trim();
  } catch {
    return null;
  }
}

/** Writes the driver's two keys into the repository's git config; returns whether anything changed. */
export async function ensureMergeDriver(root: string): Promise<boolean> {
  let changed = false;
  for (const [key, value] of [
    [`merge.${MERGE_DRIVER.name}.name`, MERGE_DRIVER.title],
    [`merge.${MERGE_DRIVER.name}.driver`, MERGE_DRIVER.command],
  ] as const) {
    if ((await read(root, key)) === value) continue;
    await git(root, ["config", "--local", key, value]);
    changed = true;
  }
  return changed;
}

/** The setup step that writes the driver (design 05-dependencies). */
export const mergeDriverStep: SetupStep<GuidedState> = {
  name: "merge-driver", title: "Merge driver", why: "Two items that both change the generated API files stop conflicting when their sources merge cleanly.",
  async run({ loaded }, io) {
    if (!(await io.ask.yesNo(`   Write the ${MERGE_DRIVER.name} merge driver into this repository's git config?`, true))) return { ok: true, line: "not written" };
    try {
      return { ok: true, line: (await ensureMergeDriver(loaded.root)) ? `${MERGE_DRIVER.name} written` : `${MERGE_DRIVER.name} already set` };
    } catch (err) {
      return { ok: false, line: `not written: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` };
    }
  },
};
