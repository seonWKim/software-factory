// Design 08-contexts: the owner's runtime switch for each context folder of the `contexts` key (name → true or
// false). Owner only (OWNER_KEYS). A name it does not list keeps its config `enabled`; chat.send reads it at each send.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting<Record<string, boolean>>({
  key: "contexts_enabled",
  owner: "controller",
  type: "object",
  default: {},
  description: "Which context folders the chat reads, by name; a name not listed keeps its config enabled.",
  applies: "the next model call",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
