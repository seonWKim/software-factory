// What each store table State declares holds, one line each: the migration bookkeeping, the extension packs, the chat messages, the chat spend, the chat turns, the held writes, the host test slots, the activity events, the paired activity sources, the flow steps, the pending automation runs, the computer run slot, the end of each computer goal run and its steps.
// `legacy_` copies get no line: no code reads them, and the contract migration drops them (design 10-event-driven).
// Read by the Data page (src/ui/data.ts, design 09-dashboard-app); checked by tests/data-table-docs.test.ts.

export const TABLE_DOCS: Readonly<Record<string, string>> = {
  schema_migrations: "The numbered baseline schema steps applied to this store.",
  ext_packs_entries: "Extension pack tools and MCP servers, with their approval status; an imported MCP server is a pointer to its source file, never a copy.",
  ext_packs_approvals: "Every approval or refusal of an extension pack, by whom and when.",
  ext_skill_refs: "Skills and commands imported from Claude Code and Codex, one per source and path: kind, name, path and SHA-256, never the text.",
  ext_mcp_tool_lists: "Tool names of approved imported MCP servers, listed once per description by a worker; never descriptions or error text.",
  controller_chat_messages: "Every message of a chat session, one per session and seq: its role, text, the tool calls it asked for (JSON) and the tool call a tool result answers.",
  controller_chat_spend: "The spend of every chat turn and coordinator cycle, one per turn id, with its session and kind (chat or coordinator): its UTC day, its known cost in dollars (empty when unknown) and its tokens.",
  controller_chat_turns: "Every chat turn the dashboard sent, one per turn id, with its session: running at its start, then answered, refused or failed, its phase while it runs (writing, reading or adding_task), the reason when refused or failed, and when it started and ended.",
  controller_held_writes: "Every agent write the permission gate held for the owner's confirm, one per held write and pending once per write key: the command, its arguments (JSON), the agent, the permission mode it ran under, its write origin (agent; empty on older rows), its status and when it was held.",
  controller_activity_events: "Every activity event a source posted and the skip and allow lists let through, one per source, time, host and page: the source plugin, the host, the page address and title, when it happened and when it was stored, and its kind (visit, focus or close) and time spent when the source sent them; deleted after activity.retention_days.",
  controller_activity_sources: "Every paired activity source, one per source name: the hash of its pairing token (never the token), whether it is enabled, when it was last paired and when it last posted an event.",
  controller_flow_steps: "Every page step a paired source posted on a host the owner opted in, one per source, time and order: the page address, when it happened, the action (click, input, submit or select), the control's role and name (at most 80 characters, never typed text), its order on the page and when it was stored; deleted after activity.retention_days.",
  controller_automation_pending_runs: "Every confirmed automation run queued for a paired source, one per held write: its steps, its status (pending, claimed, done or failed), the reason it ended, when it was queued, when and by which source it was claimed and when it finished, each step's outcome the source reported, and the values typed at Confirm until the run finishes.",
  controller_computer_runs: "The one computer run slot (slot desktop): the computer run that holds it, when it was claimed and when its lease expires, the app in front at its last skip-list check; a claim takes it only once that lease has expired.",
  controller_computer_goal_steps: "Every step a computer goal run took, one per run and step, written as it happened: the action in plain words (never typed text the model marked sensitive), the screenshot the model saw at that step after the leak scan (empty when none) and when it ran.",
  controller_computer_goal_screenshots: "The end of every computer goal run, one per run: whether it was done or stopped, why it stopped, the last screenshot the model saw after the leak scan (empty when none) and when it ended.",
  worker_test_slots: "Every full test run in progress on the host, one per holder: the run ID that took the slot and when its lease expires; an expired slot is deleted by the next take.",
  worker_test_slot_waits: "One row per host test slot wait that ended in a grant or a release: the run ID, its kind, the milliseconds it waited and when the wait ended. A waiter that died is not recorded.",
  ext_skill_versions: "Every version of an imported skill, one per changed folder hash: the skill folder's hash, its full SKILL.md text, its source and when the import saw it.",
};
