// What an ask of the owner records: its reason code and tier (design 03-risk).

import type { BlockedOn, StateChangeDetail, Tier } from "./types.js";

/** The detail keys an owner entry carries. */
export const ASK_REASON = "ask_reason";

export const ASK_TIER = "ask_tier";

/** The reason code of a `blocked_reason`: the text before its first `:`, trimmed; `unknown` when there is none. */
export function reasonCode(blocked_reason: string | null | undefined): string {
  const code = (blocked_reason ?? "").split(":", 1)[0]!.trim();
  return code === "" ? "unknown" : code;
}

/** The detail an entry into an owner state adds (reason code and tier); null for a patch that does not block on the owner. */
export function askDetail(patch: { blocked_on?: BlockedOn; blocked_reason?: string | null }, tier: Tier | null): StateChangeDetail | null {
  if (patch.blocked_on !== "human") return null;
  return { [ASK_REASON]: reasonCode(patch.blocked_reason), [ASK_TIER]: tier };
}
