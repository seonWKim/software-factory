// The calendar capabilities (design 09-dashboard-settings, 02-calendar): the Calendar section's status, connect, disconnect
// and Sync now, the Calendar page's range read and the local events' add, edit and delete. The handlers stay in
// src/ui/calendar-api.ts, calendar-events-api.ts and calendar-local-api.ts; each run calls the one its hand-wired route
// calls (src/api/legacy.ts), through a dynamic import. The hand-wired routes come first, so a request keeps their
// status and text.
import { type Declared, declare } from "../registry.js";
import { type Answer, hasCalendar, hasCommands, wiredGet, wiredPost } from "../legacy.js";
import { boolean, jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();
/** A local event write by its path's name in calendar-local-api.ts: the handler with the store's local events, as write-routes-work.ts calls it. */
const localWrite = (path: "LOCAL_EVENTS_PATH" | "LOCAL_EVENT_EDIT_PATH" | "LOCAL_EVENT_DELETE_PATH") =>
  wiredPost(hasCommands, async (d, i: Answer) => {
    const api = await import("../../ui/calendar-local-api.js");
    const { localEvents } = await import("../../calendar/index.js"), { storeSql } = await import("../../impl/store/sql/store-sql.js");
    return api.LOCAL_EVENT_WRITES[api[path]]!(d, i, localEvents(storeSql(d.store)));
  });

const LOCAL_EVENT = { title: string(), starts_at: string(), ends_at: string(), all_day: optional(boolean()), repeats: optional(string()) };

export const CALENDAR: readonly Declared[] = [
  declare({
    id: "calendar.status", area: "calendar", permission: "read", method: "GET", path: "/api/v1/calendar",
    description: "The Calendar section's state: each calendar plugin, whether it is connected, with write access or read-only, what it needs to connect and the page's CSRF token.",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/calendar-api.js")).readCalendarStatus(d)),
  }),
  declare({
    id: "calendar.events", area: "calendar", permission: "read", method: "GET", path: "/api/v1/calendar/events",
    description: "The stored calendar events and tasks of a range (from and to, as days), as the Calendar page shows them; 400 for a range the page does not take.",
    input: object({ from: optional(string()), to: optional(string()) }), output: OUT,
    run: wiredGet(async (d, i: { from?: string; to?: string }) => (await import("../../ui/calendar-events-api.js")).readCalendarEvents(d, i.from ?? null, i.to ?? null)),
  }),
  declare({
    id: "calendar.connect", area: "calendar", permission: "owner", method: "POST", path: "/api/v1/calendar/connect", status: 202,
    description: "Connect a calendar plugin (plugin), with write access when write is true; own_client: true sends the plugin's own client secrets as values. 202 with the consent URL while it signs in; 400, 403 (not the owner) and 404 as the handler answers.",
    input: object({ plugin: string(), own_client: optional(boolean()), write: optional(boolean()), values: optional(jsonObject()) }), output: OUT,
    run: wiredPost(hasCalendar, async (d, i) => (await import("../../ui/calendar-api.js")).writeCalendar(d, "/api/v1/calendar/connect", i)),
  }),
  declare({
    id: "calendar.disconnect", area: "calendar", permission: "owner", method: "POST", path: "/api/v1/calendar/disconnect",
    description: "Disconnect a calendar plugin (plugin) and forget its tokens; 400 for a plugin no calendar connects here, 403 for anyone but the owner.",
    input: object({ plugin: string() }), output: OUT,
    run: wiredPost(hasCalendar, async (d, i) => (await import("../../ui/calendar-api.js")).writeCalendar(d, "/api/v1/calendar/disconnect", i)),
  }),
  declare({
    id: "calendar.sync", area: "calendar", permission: "owner", method: "POST", path: "/api/v1/calendar/sync", status: 202,
    description: "Ask for a sync of the connected calendars over a range (from and to, as days): 202 with the request, created false when the same range was asked already; 400 for a bad range, 403 for anyone but the owner.",
    input: object({ from: string(), to: string() }), output: OUT,
    run: wiredPost(hasCalendar, async (d, i) => (await import("../../ui/calendar-api.js")).writeCalendarSync(d, i)),
  }),
  declare({
    id: "calendar.local-event-add", area: "calendar", without_asking: true, permission: "owner", method: "POST", path: "/api/v1/calendar/local-events",
    description: "Add a local calendar event (title, starts_at, ends_at; all_day, repeats) under the caller's id (le_ and 8 to 64 characters), so a retry stores one; sync: true then copies it to the first connected calendar that takes writes. 400, 503 with no commands actor.",
    input: object({ id: optional(string()), sync: optional(boolean()), ...LOCAL_EVENT }), output: OUT,
    run: localWrite("LOCAL_EVENTS_PATH"),
  }),
  declare({
    id: "calendar.local-event-edit", area: "calendar", without_asking: true, permission: "owner", method: "POST", path: "/api/v1/calendar/local-events/edit",
    description: "Edit a local calendar event (id): the fields sent replace the stored ones. 400 for a bad field, 404 for an unknown event.",
    input: object({ id: string(), title: optional(string()), starts_at: optional(string()), ends_at: optional(string()), all_day: optional(boolean()), repeats: optional(string()) }), output: OUT,
    run: localWrite("LOCAL_EVENT_EDIT_PATH"),
  }),
  declare({
    id: "calendar.local-event-delete", area: "calendar", permission: "owner", method: "POST", path: "/api/v1/calendar/local-events/delete",
    description: "Delete a local calendar event (id) and its copy on a connected calendar. 400 for an id that is not a local event's, 404 for an unknown event.",
    input: object({ id: string() }), output: OUT,
    run: localWrite("LOCAL_EVENT_DELETE_PATH"),
  }),
];
