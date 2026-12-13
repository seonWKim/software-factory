// Store contract types of the chat's messages (design 04-chat-agent), kept out of src/interfaces/factory-store.ts for its line budget.

/**
 * An append at the session's next free seqs, found in the write itself: the batch's own seqs give only its order.
 * `replace` (chat.send's replace_last_turn) also removes the messages of those seqs, both inclusive, and their images.
 * `once_from` refuses (false, nothing written) a batch whose first message, with its images, the session already holds
 * at that seq or later: the same turn sent twice is stored once.
 */
export interface ChatAppendNext { replace?: { from: number; to: number }; once_from?: number }
