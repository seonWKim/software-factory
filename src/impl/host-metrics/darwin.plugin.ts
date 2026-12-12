import { definePlugin } from "../../plugin-api.js";
import { DarwinHostMetrics } from "./darwin-host-metrics.js";

export default definePlugin({
  kind: "host_metrics",
  name: "darwin",
  /** macOS only; `none` is the default everywhere else. */
  default: { platforms: ["darwin"] },
  create: (c) => new DarwinHostMetrics(c.run),
});
