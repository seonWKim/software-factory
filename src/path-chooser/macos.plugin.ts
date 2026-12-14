import { definePlugin } from "../plugin-api.js";
import { MacosPathChooser } from "./macos-chooser.js";

// The macOS chooser (macos-chooser.ts): osascript's choose folder / choose file. Off macOS it builds and answers
// unsupported. An optional kind takes no `default`: leaving `plugins.path_chooser` out selects none.
export default definePlugin({
  kind: "path_chooser",
  name: "macos",
  create: () => new MacosPathChooser(),
});
