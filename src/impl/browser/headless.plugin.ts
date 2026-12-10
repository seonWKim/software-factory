import { definePlugin } from "../../plugin-api.js";
import { headlessBackend } from "./headless.js";

// The headless BrowserBackend (headless.ts, design 05-browser): the installed Chrome, driven over DevTools (devtools.ts), on a fresh profile per run.
// An optional kind takes no `default`: `browser.backend` left out or `none` selects no backend and no Browser tool.
export default definePlugin({
  kind: "browser",
  name: "headless",
  create: (ctx) => headlessBackend({ clock: ctx.clock }),
});
