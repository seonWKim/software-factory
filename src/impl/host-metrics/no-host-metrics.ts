import type { HostMetrics, HostSample } from "../../interfaces/host-metrics.js";

/** Reads nothing: for Linux, Windows, servers and tests. */
export class NoHostMetrics implements HostMetrics {
  async sample(): Promise<HostSample | null> {
    return null;
  }
}
