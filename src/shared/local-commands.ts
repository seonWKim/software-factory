// The names local commands go by: the local source and the merge and held-write confirm commands.

import type { SourceType } from "./types.js";

/**
 * The source type of items filed in the factory itself: the store holds their thread and state, so they need no
 * adapter (issue #282), and they take the local broker and the local merge, never the forge (design 05-sources).
 */
export const LOCAL_SOURCE: SourceType = "local";

/** The command inbox name `factory merge <id>` stores; the controller applies it as the local merge. */
export const MERGE_COMMAND = "merge";

/** The command a held write's `confirm <id>` stores in the command inbox: args `held`, the held write's ID. */
export const HELD_CONFIRM_COMMAND = "held_write_confirm";
