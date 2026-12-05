// The reply to a command from someone who is not the owner (design 08-permissions).

/** The owner check's refusal reason. */
export const NOT_OWNER = "not_owner";

/** The reply a command refused by the owner check gets. */
export const NOT_OWNER_REPLY = "only the owner may send this command";

/** The reply for a refused decision: the owner check's text, with the reason when it is not `not_owner`. */
export function refusalReply(reason: string): string {
  return reason === NOT_OWNER ? NOT_OWNER_REPLY : `${NOT_OWNER_REPLY} (\`${reason}\`)`;
}
