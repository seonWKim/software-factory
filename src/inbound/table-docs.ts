// What each store table Inbound declares holds, one line each, and what a column means where its name does not say
// (key `table.column`). Read by the Data page (src/ui/data.ts, design 09-dashboard-app); checked by
// tests/data-table-docs.test.ts.

export const TABLE_DOCS: Readonly<Record<string, string>> = {
  inbound_commands: "Commands received from the CLI, the app and chat, and whether each was handled or refused.",
  "inbound_commands.origin": "Where the command came from: cli, app, a source, or agent (a write the permission gate ran).",
  "inbound_commands.refusal_code": "The code of the refusal stored with a dashboard reply (for example no_files); empty when applied, refused without a code, or handled before the column existed.",
  "inbound_commands.write_origin": "Who wrote the command: human_command (a typed command) or agent (a write the permission gate ran); empty on older rows and app requests.",
  "inbound_commands.permission_mode": "The permission mode in force when the command was written, read from the store at that write; empty on older rows and app requests.",
  inbound_cursors: "How far each source poll has read (a cursor or timestamp per name).",
  inbound_inbox: "Bus messages Inbound already handled, kept so a message is handled once.",
  inbound_listener_leases: "Which process holds each source listener, until when.",
  inbound_outbox: "Messages Inbound emitted for the bus, until they are published.",
  inbound_raw_records: "Raw events received from sources, deduplicated by key.",
  inbound_sequence_locks: "Locks that keep inbound sequence numbers in order.",
  inbound_sync_leases: "Which process holds each sync job, until when.",
};
