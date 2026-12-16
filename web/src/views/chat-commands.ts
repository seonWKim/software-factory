import { type MessageKey, en } from "../i18n/en.js";
import { t } from "../i18n/index.js";

// The chat's `/` commands in the owner's words (design 09-dashboard-chat-composer). A capability shows only when it is
// listed here, with its words in web/src/i18n/en/slash.ts: a new one never shows its id. Whether a command reads or
// changes something is the registry's word (its method), never this list's.

type Words<K = MessageKey> = K extends `slash.${infer W}.about` ? W : never;

export interface OwnerCommand {
  /** The capability that answers it. One may answer several plain questions. */
  id: string;
  /** Its words: `slash.<words>`. */
  words: Words;
  /** It needs the owner's own words (the task's title): they are typed in the message box and confirmed with it. */
  takes?: true;
  /** The chat has a tool of its own for it, which it finds by the command's name; call_write refuses or repeats it. */
  named?: true;
  /** The word `proposals.verdict` takes, sent on its own line after the name (the API's word, not the owner's). */
  verdict?: "promote" | "reject";
}

/** How many of COMMANDS an unfiltered `/` shows: the daily ones, in the owner's order. The rest appear by typing. */
export const DAILY = 6;

export const COMMANDS: readonly OwnerCommand[] = [
  { id: "overview.brief", words: "needsMe" },
  { id: "overview.brief", words: "going" },
  { id: "tasks.create", words: "addTask", takes: true, named: true },
  { id: "overview.brief", words: "mergedToday" },
  { id: "spend.read", words: "spend" },
  { id: "schedules.list", words: "schedules" },
  { id: "items.list", words: "workItems" },
  { id: "tasks.list", words: "myTasks" },
  { id: "runs.list", words: "recentRuns" },
  { id: "queue.list", words: "upNext" },
  { id: "activity.actors", words: "runningNow" },
  { id: "failures.list", words: "failed" },
  { id: "unreviewed-merges.list", words: "unreviewed" },
  { id: "efficiency.read", words: "speed" },
  { id: "data.autonomy", words: "withoutYou" },
  { id: "health.read", words: "health" },
  { id: "system.load", words: "computer" },
  { id: "pauses.list", words: "paused" },
  { id: "calendar.events", words: "calendar" },
  { id: "day.recent", words: "visited" },
  { id: "suggestions.list", words: "suggestions" },
  { id: "proposals.list", words: "improvements" },
  { id: "rules.list", words: "rules" },
  { id: "standing.read", words: "automatic" },
  { id: "contexts.list", words: "folders" },
  { id: "settings.capabilities", words: "skills" },
  { id: "settings.read", words: "settings" },
  { id: "settings.history", words: "settingsChanges" },
  { id: "schedules.add", words: "addSchedule", takes: true },
  { id: "calendar.local-event-add", words: "addEvent", takes: true },
  { id: "projects.create", words: "addProject", takes: true },
  { id: "appearance.write", words: "look", takes: true, named: true },
  { id: "proposals.verdict", words: "approveImprovement", takes: true, verdict: "promote" },
  { id: "proposals.verdict", words: "rejectImprovement", takes: true, verdict: "reject" },
  { id: "health.run", words: "checkHealth" },
  { id: "proposals.improve-run", words: "improveNow" },
  { id: "pauses.stop-agents", words: "stop" },
  { id: "pauses.resume", words: "resume" },
  { id: "pauses.dismiss-alarm", words: "dismissAlarm", takes: true },
  { id: "standing.write", words: "changeStanding", takes: true },
];

export const commandName = (c: OwnerCommand): string => t(`slash.${c.words}`);
export const commandAbout = (c: OwnerCommand): string => t(`slash.${c.words}.about`);

/** The question a change asks before it is sent; one with no words of its own asks by its name. */
export function commandAsk(c: OwnerCommand): string {
  const key = `slash.${c.words}.ask`;
  return key in en ? t(key as MessageKey) : `${commandName(c)}?`;
}

/**
 * The message a picked command sends: its name, with the owner's `words` after it, under a line that names the
 * capability for the chat. The page never shows that line (src/shared/chat-context.ts).
 */
export const commandMessage = (c: OwnerCommand, words: string): string =>
  `${c.named ? "" : `Command: /${c.id}\n\n`}${words === "" ? commandName(c) : `${commandName(c)}: ${words}`}${c.verdict ? `\nverdict: ${c.verdict}` : ""}`;
