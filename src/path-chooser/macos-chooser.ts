// The macOS PathChooser (docs/plugins/path-chooser.md): AppleScript's choose folder / choose file through osascript.
// The script is one constant; the kind and the start folder go in its argv, never in its text, so no input can change
// what runs. Off macOS it answers unsupported and runs nothing.
import { execFile } from "node:child_process";
import type { PathAnswer, PathChooser, PathRequest } from "./path-chooser.js";

/** argv: the kind ("folder" or "file"), then the start folder, if any. A start that is not a folder is ignored. */
export const CHOOSE_SCRIPT = `on run argv
  activate
  set hasStart to false
  if (count of argv) > 1 then
    try
      set startAt to (POSIX file (item 2 of argv)) as alias
      set hasStart to true
    end try
  end if
  if item 1 of argv is "file" then
    if hasStart then
      set picked to choose file default location startAt
    else
      set picked to choose file
    end if
  else
    if hasStart then
      set picked to choose folder default location startAt
    else
      set picked to choose folder
    end if
  end if
  return POSIX path of picked
end run`;

/** AppleScript's "User canceled." error number. */
const USER_CANCELED = "(-128)";
/** A dialog nobody answers is closed after this long, so the one-dialog guard never stays held. */
const DIALOG_TIMEOUT_MS = 10 * 60_000;

export class MacosPathChooser implements PathChooser {
  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  choose(req: PathRequest): Promise<PathAnswer> {
    if (this.platform !== "darwin") return Promise.resolve({ unsupported: true });
    const args = ["-e", CHOOSE_SCRIPT, req.kind, ...(req.start === undefined ? [] : [req.start])];
    return new Promise((resolve, reject) => {
      execFile("osascript", args, { timeout: DIALOG_TIMEOUT_MS }, (err, stdout, stderr) => {
        if (err === null) return resolve({ path: String(stdout).replace(/\n$/, "") });
        if (String(stderr).includes(USER_CANCELED)) return resolve({ cancelled: true });
        reject(new Error(`osascript failed: ${String(stderr).trim() || err.message}`));
      });
    });
  }
}
