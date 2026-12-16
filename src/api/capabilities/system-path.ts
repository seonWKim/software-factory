// system.choose-path: opens the owner's OS chooser through the selected PathChooser plugin (docs/plugins/path-chooser.md).
// The handler runs here, with no src/ui/ module behind it.
import { isAbsolute } from "node:path";
import { PATH_KINDS, type PathChooser, chooseOne } from "../../path-chooser/path-chooser.js";
import { type Declared, declare, refuse } from "../registry.js";
import { jsonObject, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected PathChooser plugin (compose.ts buildUiParts); null or absent while plugins.path_chooser is left out. */
    path_chooser?: PathChooser | null;
  }
}

export const SYSTEM_PATH: readonly Declared[] = [
  declare({
    id: "system.choose-path", area: "system", permission: "owner", method: "POST", path: "/api/v1/system/choose-path",
    description: "Open the owner's OS chooser for a folder or a file (kind), starting in the absolute folder start if given, and answer { path } with the picked absolute path, { cancelled: true } when the owner cancels, or { unsupported: true } when this host has no chooser (off macOS, or plugins.path_chooser left out). 400 for another kind or a start that is not an absolute path, 403 for anyone but the owner, 409 busy while a chooser dialog is already open.",
    input: object({ kind: oneOf(PATH_KINDS), start: optional(string()) }), output: jsonObject(),
    run: async (c, i) => {
      if (i.start !== undefined && !isAbsolute(i.start)) return refuse(400, "Give start as an absolute folder path.");
      const chooser = c.d.settings?.path_chooser ?? null;
      if (chooser === null) return { unsupported: true };
      const picked = await chooseOne(chooser, i.start === undefined ? { kind: i.kind } : { kind: i.kind, start: i.start });
      return picked === "busy" ? refuse(409, "Busy: a chooser dialog is already open.") : picked;
    },
  }),
];
