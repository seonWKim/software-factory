// Design 08-activity (phase 1 of 3 of local-task-tk_b2536a3e): the hosts whose page steps (a click, an input, a
// submit or a select, never the typed text) activity.steps stores; a step on any other host is dropped, and the skip
// list still wins. Owner only (OWNER_KEYS), set from Settings → Integrations → Activity through
// settings.set-steps-hosts. Empty (the default): no step is stored.

import { defineSetting } from "../../shared/setting.js";

const SHAPE = "activity.steps_hosts must be a list of distinct host names, such as [\"docs.example.com\"], or [] for none";

/** The stored list: host names, trimmed and lower case, each once, with no scheme, path or space; anything else throws. */
export function parseStepsHosts(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error(SHAPE);
  const hosts = value.map((h: unknown) => (typeof h === "string" ? h.trim().toLowerCase() : ""));
  if (hosts.some((h) => h === "" || /[\s/]/.test(h)) || new Set(hosts).size !== hosts.length) throw new Error(SHAPE);
  return hosts;
}

export default defineSetting<string[]>({
  key: "activity.steps_hosts",
  owner: "controller",
  type: "list",
  default: [],
  description: "Hosts whose page steps are stored (clicks, inputs, submits, selects; never typed text); empty: none.",
  applies: "the next step a source posts",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
