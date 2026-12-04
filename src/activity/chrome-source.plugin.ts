import { definePlugin } from "../plugin-api.js";
import { ChromeActivitySource } from "./chrome-source.js";

// An optional kind takes no `default`: leaving `plugins.activity_source` out selects no source.
export default definePlugin({
  kind: "activity_source",
  name: "chrome",
  create: () => new ChromeActivitySource(),
});
