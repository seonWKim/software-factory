// A running run's last model output time (design 05-restarts, decision of 2026-11-20): the store's
// `worker_runs.last_output_at`, never in-process state. The stall rule that reads it (`stallIsGlobal`) is in policy.ts.

import type { RunId, Timestamp } from "../shared/types.js";

