// The host memory samples' slots (docs/plugins/host-metrics.md): at most one sample is stored per 10-minute slot.

const SLOT_MS = 10 * 60_000;

/** The start of the slot `ms` falls in, ISO-8601 UTC. */
export function hostSampleSlot(ms: number): string {
  return new Date(ms - (ms % SLOT_MS)).toISOString();
}
