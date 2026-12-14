// The PathChooser interface (docs/plugins/path-chooser.md): opens the owner's OS chooser for a folder or a file and
// answers the picked path, a cancel, or that this host has no chooser. system.choose_path (src/api/capabilities/
// system.ts) is its one caller. This file holds types and one in-process guard only, so scripts/gen-api.mjs loads it
// with Node's type stripping.

export const PATH_KINDS = ["folder", "file"] as const;
export type PathKind = (typeof PATH_KINDS)[number];

/** What to choose, and where the dialog starts (an absolute folder). */
export interface PathRequest {
  kind: PathKind;
  start?: string;
}

/** The picked absolute path, the owner's cancel, or that this host opens no chooser. */
export type PathAnswer = { path: string } | { cancelled: true } | { unsupported: true };

export interface PathChooser {
  choose(req: PathRequest): Promise<PathAnswer>;
}

/** The chooser for every host that has none: it opens nothing. */
export const UNSUPPORTED_CHOOSER: PathChooser = { choose: async () => ({ unsupported: true }) };

/**
 * The choosers with a dialog open. In-process on purpose: one dialog belongs to one desktop, and the process that
 * answers system.choose_path is the one that opens it.
 */
const open = new WeakSet<PathChooser>();

/** `chooser`'s answer, or "busy" while it already has a dialog open (then it is not called). */
export async function chooseOne(chooser: PathChooser, req: PathRequest): Promise<PathAnswer | "busy"> {
  if (open.has(chooser)) return "busy";
  open.add(chooser);
  try {
    return await chooser.choose(req);
  } finally {
    open.delete(chooser);
  }
}
