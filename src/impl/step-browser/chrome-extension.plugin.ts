import { definePlugin } from "../../plugin-api.js";
import { ChromeExtensionStepBrowser } from "./chrome-extension.js";

// An optional kind takes no `default`: leaving `plugins.step_browser` out selects none, and Confirm stops with the reason.
export default definePlugin({
  kind: "step_browser",
  name: "chrome_extension",
  create: (ctx) => new ChromeExtensionStepBrowser({ store: ctx.store, clock: ctx.clock, chat: ctx.chat }),
});
