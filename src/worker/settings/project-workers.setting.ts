// A project's cap on runs holding a worker at once (design 05-dependencies, Parallel workers). Settable at runtime
// (`factory settings set project_workers <n> --project <owner/name>`). Unset by default: no per-project cap, only
// `workers` limits. A value above `workers` counts as `workers`. Unset the key to switch the cap off.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting<number>({
  key: "project_workers",
  owner: "worker",
  type: "integer",
  default: null,
  description: "Most runs of one project that hold a worker at once. None: only `workers` limits.",
  applies: "the next claim or run scheduler tick",
  direction: "free",
  changed_by: "runtime",
  scope: "project",
});
