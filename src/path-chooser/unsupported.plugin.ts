import { definePlugin } from "../plugin-api.js";
import { UNSUPPORTED_CHOOSER } from "./path-chooser.js";

// No chooser on this host: every choose answers { unsupported: true } and opens nothing.
export default definePlugin({
  kind: "path_chooser",
  name: "unsupported",
  create: () => UNSUPPORTED_CHOOSER,
});
