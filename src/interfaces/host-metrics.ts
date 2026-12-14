// How much memory and swap the host has left, and which processes hold the most (docs/plugins/host-metrics.md; the host
// memory alarms, design 05-alarms). Names only: a plugin never reads or keeps a command line, which may carry a secret.

/**
 * One process and the memory it holds, in whole megabytes. `pid` and `started` together follow it from sample to
 * sample (a pid is reused); they are stored, never shown. A sample stored before 2026-12-12 has neither, and one row
 * per name.
 */
export interface HostProcess {
  pid: number;
  /** When it started, as the host prints it: compared for equality only. */
  started: string;
  /** The last path segment of its executable. */
  name: string;
  rss_mb: number;
  compressed_mb: number;
}

/** One reading of the host, memory in whole megabytes. `processes`: at most 5, one per process, the most resident memory first. */
export interface HostSample {
  swap_used_mb: number;
  swap_total_mb: number;
  /** 0 to 100. */
  free_memory_percent: number;
  processes: HostProcess[];
}

export interface HostMetrics {
  /**
   * Reads the host now, leaving out of `processes` every process started, directly or through others, by one of
   * `exclude_pids` (the factory's workers); those processes themselves stay. null: this host cannot be read (no plugin
   * for it, or a command failed). Never throws.
   */
  sample(exclude_pids: readonly number[]): Promise<HostSample | null>;
}

/** A stored sample: the start of its 10-minute slot and when it was read. */
export interface StoredHostSample extends HostSample {
  slot_at: string;
  sampled_at: string;
}

/**
 * Where samples are kept (a part of FactoryStore): one per 10-minute slot, `controller_host_samples`. Time comes
 * from the store's Clock.
 */
export interface HostSampleStore {
  /** Writes the sample into the 10-minute slot of now unless that slot has one (insert-or-ignore). True: this call wrote it. */
  writeHostSample(s: HostSample): Promise<boolean>;
  /** Deletes the samples whose slot started more than `older_than_ms` ago; returns how many. */
  pruneHostSamples(older_than_ms: number): Promise<number>;
  /** The samples whose slot started less than `within_ms` ago, newest first. */
  listHostSamples(within_ms: number): Promise<StoredHostSample[]>;
}
