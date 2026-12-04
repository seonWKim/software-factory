import { definePlugin } from "../../../plugin-api.js";
import { buildMacosComputer } from "./macos-build.js";

// The macOS Computer (macos-driver.ts): screencapture, CGEvents from JXA, NSWorkspace; no npm dependency. An optional
// kind takes no `default`: leaving `plugins.computer` out selects none. Off macOS it refuses to build. On macOS it always
// builds, so a missing Accessibility or Screen Recording permission never stops the factory from starting: the build
// logs it, and computer.run refuses each action, naming the permission and opening its System Settings pane, until it
// is on (macos-build.ts).
export default definePlugin({
  kind: "computer",
  name: "macos",
  create: () => buildMacosComputer(),
});
