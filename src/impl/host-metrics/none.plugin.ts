import { definePlugin } from "../../plugin-api.js";
import { NoHostMetrics } from "./no-host-metrics.js";

export default definePlugin({
  kind: "host_metrics",
  name: "none",
  /** Every platform but darwin, where the darwin plugin claims the default. */
  default: true,
  create: () => new NoHostMetrics(),
});
