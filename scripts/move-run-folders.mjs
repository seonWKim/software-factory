// Moves existing run folders to the current worktrees_dir (design 05-sandbox.md, "Run folders sit outside the
// checkout"). This repo's run folders used to sit under `.worktrees/` in the checkout; they now sit under
// `~/.worktrees/software-factory/runs`. A run folder is a self-contained clone (its own `.git`, objects through an
// absolute alternates path), so moving its folder moves the run; its core.hooksPath, which names the empty hooks
// folder beside it, is pointed at the new folder's. Only `sbx_<8 hex>` folders move; one whose name is already taken
// at the target stays and is reported. Stop the factory first, so no run is writing to a folder while it moves.
//
//   node scripts/move-run-folders.mjs [from] [to] [--dry-run]
//
// from: defaults to `.worktrees` in the current folder. to: defaults to factory.config.json's worktrees_dir there,
// a leading `~` being HOME, a relative path resolving from that folder.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const SANDBOX_ID = /^sbx_[0-9a-f]{8}$/;
const EMPTY_HOOKS_DIR = ".empty-hooks";

const real = (p) => (existsSync(p) ? realpathSync(p) : p);
const expandHome = (p) => (p === "~" || p.startsWith("~/") ? join(process.env.HOME || homedir(), p.slice(1)) : p);

function defaultTarget(cwd) {
  const file = JSON.parse(readFileSync(join(cwd, "factory.config.json"), "utf8"));
  return resolve(cwd, expandHome(file.worktrees_dir));
}

/** A folder renamed, or copied then removed when the target is on another volume. */
function moveFolder(from, to) {
  try {
    renameSync(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function main(argv) {
  const dry = argv.includes("--dry-run");
  const [fromArg, toArg] = argv.filter((a) => a !== "--dry-run");
  const cwd = process.cwd();
  const from = resolve(cwd, fromArg ?? ".worktrees");
  const to = resolve(cwd, toArg ? expandHome(toArg) : defaultTarget(cwd));
  if (from === to) return console.log(`run folders already sit in ${to}`);
  if (!existsSync(from)) return console.log(`no run folders: ${from} does not exist`);
  const ids = readdirSync(from, { withFileTypes: true }).filter((e) => e.isDirectory() && SANDBOX_ID.test(e.name)).map((e) => e.name);
  let moved = 0;
  let failed = false;
  if (!dry) mkdirSync(to, { recursive: true });
  for (const id of ids) {
    const target = join(to, id);
    if (existsSync(target)) {
      console.log(`skip ${id}: ${target} already exists`);
      failed = true;
      continue;
    }
    if (dry) {
      console.log(`would move ${id} to ${target}`);
      moved += 1;
      continue;
    }
    moveFolder(join(from, id), target);
    const hooks = spawnSync("git", ["-C", target, "config", "core.hooksPath"], { encoding: "utf8" });
    if (hooks.status === 0 && real(hooks.stdout.trim()) === real(join(from, EMPTY_HOOKS_DIR))) {
      spawnSync("git", ["-C", target, "config", "core.hooksPath", join(to, EMPTY_HOOKS_DIR)]);
    }
    console.log(`moved ${id} to ${target}`);
    moved += 1;
  }
  console.log(`${dry ? "would move" : "moved"} ${moved} run folder(s) from ${from} to ${to}`);
  if (failed) process.exitCode = 1;
}

main(process.argv.slice(2));
