// The read a question is sent with (design 04-chat-agent): "how's it going" is answered by one model call, since
// overview.brief is read as the question is sent and follows it as a read the model already made; a question that names
// a setting gets that setting's value and changes (settings.history), and one on what the schedules did today gets
// schedules.today, so neither is answered from a design document. One on what merged in the last hours or minutes gets
// items.merged of that window, so no reply counts a window itself; one on what the
// factory will look like once the queue is merged gets items.plans. readFor picks the read in code. For the digest
// (asksForStatus) the whole message must be such a question, in English or Korean, as the owner types it. A missed one
// costs the model one read; a false one costs a little context. The read is data: cut to a tool result's cap, dated,
// scanned by chatTurn (tool_result) and never stored. A read that fails leaves it out.

import { withoutContext } from "../shared/chat-context.js";
import { SETTABLE_KEYS } from "../shared/settings-keys.js";
import type { LLMMessage } from "../shared/llm-provider.js";
import type { FeatureCaller } from "./chat-agent-tools.js";
import { trimResult } from "./trim-result.js";

/** The feature that answers a status question. */
export const DIGEST_FEATURE = "overview.brief";

/** The feature that answers a question on one setting, and the one on what ran today. */
const SETTING_FEATURE = "settings.history";
const SCHEDULES_FEATURE = "schedules.today";
/** The feature that answers what merged in the last hours or minutes. */
const MERGED_FEATURE = "items.merged";
/** The feature that answers what the factory will look like once the queue is merged. */
const OUTLOOK_FEATURE = "items.plans";

/** Longer messages ask for more than the status. */
const QUESTION_MAX = 100;

// English, on lower-case words with one space between them, "what is" and "what's" both `whats` (wordsOf). The words
// of these patterns are also the spellings a typo is read as, so a new phrase is typo-proof by being here.
const LEAD = "(?:(?:hey|hello|okay|so|and|then|please|just|quick|question|good|morning|gongbang|can you|could you|i want to know|do you know|(?:show|tell|give) me(?: a| an| the| about)?) )*";
const TAIL = "(?: (?:today|now|right|currently|here|there|please|then|else|exactly|so far|yet|overall|at the moment|this morning|tonight|for today|(?:in|with|at) (?:the factory|factory|gongbang|everything)))*";
const THINGS = "(?:it|its|everything|things|all|we|you|the factory|factory|the work|work|gongbang|today)";
const ANY = "(?:whats|what|what else|anything|is anything|is there anything|anything else|which|which ones are|what are|which items are|which items|items|what items are|which prs are|prs)";
const ENGLISH = [
  // How it is going.
  `hows (?:${THINGS} )?(?:going|doing|looking|coming along)`, `hows ${THINGS}`, `how (?:are |is |${THINGS} )+(?:going|doing|looking)`, "how (?:are )?things", "how goes it",
  "whats (?:up|new|happening|going on|running|in progress|moving)", "whats (?:the factory|factory|gongbang) (?:doing|working on|up to)", "what are you (?:doing|working on)",
  "(?:whats )?(?:the |our |current |overall |factory )*(?:status|state|overview|summary)(?: update| report| of (?:things|everything|the factory))?", "(?:any )?(?:updates|update)",
  // What needs the owner.
  `(?:${ANY} )?(?:that )?(?:needs?|waits?|waiting|blocked|held|pending|is waiting)(?: for| on)? (?:me|my (?:attention|input|approval|decision|review|answer|help))`,
  "(?:what|is there anything|anything|is there something) (?:do )?i (?:need|have|should|must) (?:to )?(?:do|approve|decide|answer|look at|review)(?: first| next)?", "what (?:do )?you need from me",
  "what (?:should|must) i (?:do|approve|decide|answer|look at|review)(?: first| next)?",
  "whats on my plate",
  // What waits to merge, and what merged today.
  `(?:${ANY} )?(?:is |are )?(?:waiting|waits|wait|ready|pending|left|queued)(?: to| for| for a| for my| to be)? (?:merge|merged)`, "(?:whats|anything|is there anything|whats left) to merge", "(?:what|anything) (?:can|should|do) i (?:need to |have to )?merge",
  "(?:what|whats|which items|how many|how much|anything|what all|what items)(?: has| have| got| was| were| been| did| we| you| items)* (?:merge|merged|landed|shipped) today",
  // How loaded it is.
  `how (?:loaded|busy)(?: (?:is|are))?(?: ${THINGS}| this mac| this computer)?`, `(?:is|are) (?:${THINGS}|this mac|this computer) (?:loaded|busy|slow)`,
  "(?:hows|whats) the (?:load|memory|cpu)(?: on| of)?(?: this| the| my)?(?: mac| computer| machine)?(?: and what uses (?:it|the cpu|the memory))?", "whats using (?:the cpu|this mac|this computer|my mac)",
  // Whether main passes its tests.
  "(?:is )?(?:the )?main(?: branch)? (?:green|red|broken|passing|failing|ok)(?: (?:and )?(?:if not )?(?:which|what) tests? (?:fails?|failed|is failing|are failing))?", "hows main",
  // Which items passed review, with what waits to merge.
  "(?:which|what)(?: items| ones)?(?: are| is)? (?:waiting|ready) to merge and (?:which|what)(?: items| ones)?(?: have| has)? passed review", "(?:which|what)(?: items| ones)?(?: have| has)? passed review",
  // What comes next.
  "whats (?:next|queued|in the queue)", "what (?:is )?(?:comes|coming|runs|will run)(?: next)?",
].map((core) => new RegExp(`^${LEAD}(?:${core})${TAIL}$`));

// What the factory will look like once the queue is merged: items.plans answers it, not the digest.
const QUEUE_DONE = "(?:when|once|after) (?:everything|all|all of this|all this|all of it|it all|the queue)(?: thats| that is| which is)?(?: queued| in the queue)?(?: is| gets| has| are)?(?: been)? (?:merged|merges|done|finished|landed)";
const WILL_BE = "(?:what|how) (?:will|would|does|do|happens|changes)(?: (?:the factory|factory|gongbang|it|we|things|this))?(?: (?:look|be)(?: like)?| change| do| have)?";
const OUTLOOK = [`${QUEUE_DONE} ${WILL_BE}`, `${WILL_BE} ${QUEUE_DONE}`, "what will the queue change"].map((core) => new RegExp(`^${LEAD}(?:${core})${TAIL}$`));

const SPELLINGS = new Set([LEAD, TAIL, ...[...ENGLISH, ...OUTLOOK].map((p) => p.source)].join(" ").match(/[a-z]{3,}/g));

// Korean, with every space taken out, since the owner's spacing varies.
const KO_LEAD = "(?:안녕|자|근데|그럼|그래서|일단|혹시|지금|오늘|현재|요즘|이제|팩토리|공방|공장|전체|작업|일|은|는|이|가)*";
const KO_TAIL = "(?:은|는|이|가|들|좀|다|지금|오늘|현재|[뭐머]|뭔지|어떤|있|없|어|나|니|냐|지|죠|요|야|예요|인가|인지|까|음|알려줘|보여줘|말해줘|요약해줘|정리해줘|궁금해)*";
const KO_THING = "(?:거|것|게|건|일|pr|항목|아이템)";
const KOREAN = [
  "어[때떄떼]", "(?:어떻게|잘)(?:[되돼]|돌아|굴러|진행)(?:[되돼])?(?:가|고)?", "(?:진행)?(?:상황|상태|현황)(?:어[때떄떼])?", "무슨일", "[뭐머](?:하|돌아가|진행되)(?:고|는중|냐)?",
  "(?:내가|나는|난|나|제가)?(?:[뭐머]|[뭐머]부터|뭘|무엇을)(?:하면|해야|봐야|승인해야|결정해야)(?:[되돼하할해될됨])(?:는)?(?:거|것|게|건|일|지)?", `(?:내가|제가)(?:(?:해야|봐야)?[할될]|볼|승인할|확인할|결정할|처리할)${KO_THING}`, `(?:볼|승인할|확인할|결정할)${KO_THING}`,
  `(?:나|나를|내|날|저|저를)(?:한테|에게)?(?:필요한|기다리는|기다리고있는)${KO_THING}`,
  `(?:머지|merge|병합)(?:를|가)?(?:기다리는|기다리고있는|대기|대기중|대기중인|준비된|남은|가능한|할수있는|할|해야할|해야되는|해야하는)${KO_THING}?`,
  `오늘(?:은)?(?:[뭐머]|[뭐머]가|뭘)?(?:머지|merge|병합)(?:된|한|됐|됬|되었|했)${KO_THING}?`, "(?:얼마나|많이)?바[빠쁘]", "(?:메인|main)(?:브랜치)?(?:은|는|이|가)?(?:초록|그린|green|괜찮|깨졌|빨간|통과)", "부하(?:가)?(?:어[때떄떼]|얼마)",
].map((core) => new RegExp(`^${KO_LEAD}(?:${core})${KO_TAIL}$`));

// "큐에 있는 거 다 머지되면 공장이 어떻게 돼?", "전부 머지되면 뭐가 달라져".
const KO_OUTLOOK = /^(?:지금|그럼|근데)*(?:큐(?:에)?(?:있는|있는거|있는것|쌓인거)?|대기중인(?:거|것)?)?(?:이|가|은|는)?(?:다|전부|모두|모든(?:게|것이|일이)|큐가)(?:다)?(?:머지|병합|끝|완료)(?:가)?(?:[되돼]|나)?(?:면|고나면|면은)(?:팩토리|공방|공장|뭐|뭐가|무엇이|은|는|이|가|어떻게|어떤|모습|달라|바뀌|변하|[되돼]|보일|생기|할까|일까|까|나|지|져|어|요|야|려나)+$/;

/** Whether `a` is `b` with at most `max` letters added, left out, changed or swapped with the next. */
function near(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let above = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(above[j]! + 1, row[j - 1]! + 1, above[j - 1]! + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, before[j - 2]! + 1);
    }
    before = above;
    above = row;
  }
  return above[b.length]! <= max;
}

const letters = (word: string): string => [...word].sort().join("");

/** The word as the patterns spell it: itself, else one with its letters swapped, else the longest one a slip away (two slips from 8 letters, none in 3). */
function spelled(word: string): string {
  if (SPELLINGS.has(word) || word.length < 3) return word;
  const found = [...SPELLINGS].filter((s) => near(word, s, word.length < 8 ? 1 : 2));
  const swapped = found.find((s) => letters(s) === letters(word));
  if (swapped !== undefined || word.length === 3) return swapped ?? word;
  return found.reduce((a, b) => (b.length > a.length ? b : a), found[0] ?? word);
}

const wordsOf = (text: string): string =>
  text.replace(/['’‘`]/g, "").split(/[^a-z0-9]+/).filter((w) => w !== "").map(spelled).join(" ").replace(/\b(what|how|it) (?:is|s)\b/g, "$1s");

/** Whether the whole of the owner's message asks one of `patterns`: English ones on its words, Korean ones with every space taken out. */
function asks(message: string, english: readonly RegExp[], korean: readonly RegExp[]): boolean {
  const text = withoutContext(message).normalize("NFKC").toLowerCase().trim();
  if (text === "" || text.length > QUESTION_MAX) return false;
  if (/[가-힣]/.test(text)) {
    const joined = text.replace(/[^a-z0-9가-힣]/g, "");
    return korean.some((p) => p.test(joined));
  }
  const words = wordsOf(text);
  return english.some((p) => p.test(words));
}

/** Whether the whole of the owner's message asks what the digest answers. */
export function asksForStatus(message: string): boolean {
  // The message box's command sends its id on a line of its own, or as the whole message.
  const command = /^(?:Command: )?\/([a-z][\w.-]*)(?=\s|$)/.exec(message.trim());
  if (command) return command[1] === DIGEST_FEATURE;
  // About one item: the factory's digest does not answer it.
  if (message.startsWith("About item: ")) return false;
  return asks(message, ENGLISH, KOREAN);
}

/** One read: the feature and its input. */
export interface PreparedRead { id: string; input: Record<string, unknown> }

/** The setting a message names: its key as it is stored (`review_time`) or spaced, a one-word key (`mode`) only beside the word setting. */
function settingIn(text: string): string | null {
  const spaced = ` ${text.toLowerCase().replace(/[^a-z0-9가-힣]+/g, " ")} `;
  const about = /\bsettings?\b|설정/.test(spaced);
  const keys = SETTABLE_KEYS.filter((k) => spaced.includes(` ${k.replace(/[._]/g, " ")} `) && (about || /[._]/.test(k)));
  return keys.sort((a, b) => b.length - a.length)[0] ?? null;
}

const SCHEDULES_TODAY = /\b(?:schedules?|workflows?|routines?)\b.*\b(?:ran|run|fired|did|do)\b.*\btoday\b|\btoday\b.*\b(?:schedules?|workflows?|routines?)\b.*\b(?:ran|run|fired|did|do)\b/;

const NUMBERS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, "couple of": 2, half: 0.5, "half a": 0.5, "half an": 0.5,
  한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10, 열두: 12, 반: 0.5,
};
const numbersOf = (hangul: boolean): string =>
  ["\\d+(?:\\.\\d+)?", ...Object.keys(NUMBERS).filter((k) => /[가-힣]/.test(k) === hangul).sort((a, b) => b.length - a.length)].join("|");
// "in the last 2 hours", "over the past hour", "within 90 min", "last 1 hour and 30 minutes".
const EN_UNIT = "(hours?|hrs?|h|minutes?|mins?|m)";
const EN_WINDOW = new RegExp(`\\b(?:last|past|previous|within)(?: the)?(?: (${numbersOf(false)}))? ?${EN_UNIT}\\b(?:(?: and)? (\\d+) ?(?:minutes?|mins?|m)\\b)?`);
// "최근 2시간", "지난 두 시간 동안", "30분 사이에", "1시간 30분 안에": a window word before or after, so a clock time ("2시 30분에") is none.
const KO_SPAN = `(?:(${numbersOf(true)})\\s*시간(?:\\s*(반|\\d+\\s*분))?|(\\d+)\\s*분)`;
const KO_WINDOW = new RegExp(`(?:최근|지난|마지막)\\s*${KO_SPAN}|${KO_SPAN}\\s*(?:동안|사이|이내|안에|내에|간)`);

/** The hours of "the last N hours or minutes" in a lower-case text, or null when it names no such window. */
function windowHours(text: string): number | null {
  const en = EN_WINDOW.exec(text);
  if (en) {
    const n = en[1] === undefined ? 1 : (NUMBERS[en[1]] ?? Number(en[1]));
    return en[2]!.startsWith("h") ? n + Number(en[3] ?? 0) / 60 : n / 60;
  }
  const ko = KO_WINDOW.exec(text);
  if (!ko) return null;
  const [hours, more, minutes] = ko[1] !== undefined || ko[3] !== undefined ? ko.slice(1, 4) : ko.slice(4, 7);
  if (minutes !== undefined) return Number(minutes) / 60;
  return (NUMBERS[hours!] ?? Number(hours)) + (more === undefined ? 0 : more === "반" ? 0.5 : parseInt(more, 10) / 60);
}

const MERGED_WORDS = /\b(?:merged|landed|shipped|merges)\b|\bdid\b.*\bmerge\b|머지|병합/;

/** The read a message is sent with, or null for none. */
export function readFor(message: string): PreparedRead | null {
  if (asksForStatus(message)) return { id: DIGEST_FEATURE, input: {} };
  // A command names its own feature; a message about one item is answered by the item.
  if (/^(?:Command: )?\//.test(message.trim()) || message.startsWith("About item: ")) return null;
  if (asks(message, OUTLOOK, [KO_OUTLOOK])) return { id: OUTLOOK_FEATURE, input: {} };
  const text = withoutContext(message).trim();
  const key = settingIn(text);
  if (key !== null) return { id: SETTING_FEATURE, input: { key } };
  if (text.length > QUESTION_MAX) return null;
  const words = text.normalize("NFKC").toLowerCase();
  const hours = MERGED_WORDS.test(words) ? windowHours(words.replace(/\s+/g, " ")) : null;
  if (hours !== null && hours > 0) return { id: MERGED_FEATURE, input: { hours } };
  return SCHEDULES_TODAY.test(words) ? { id: SCHEDULES_FEATURE, input: {} } : null;
}

/** The read's answer as it is now, `{ id, input?, read_at, result }` cut to a tool result's cap, or null when the read fails. */
export async function readDigest(read: FeatureCaller, read_at: Date, ask: PreparedRead = { id: DIGEST_FEATURE, input: {} }): Promise<string | null> {
  try {
    const r = await read(ask.id, ask.input);
    const head = { id: ask.id, ...(Object.keys(ask.input).length > 0 && { input: ask.input }), read_at: read_at.toISOString() };
    const content = r.status === 200 ? trimResult(head, r.value) : null;
    return content === null ? null : JSON.stringify(content);
  } catch {
    return null;
  }
}

/** The reply, with the window's own sentence when it does not say the total items.merged gave: the total is the read's, never the model's count. */
export function namingMergedTotal(reply: string, digest: string | undefined): string {
  if (digest === undefined) return reply;
  const { id, result } = JSON.parse(digest) as { id: string; result?: { total?: unknown; says?: unknown } };
  if (id !== MERGED_FEATURE || typeof result?.total !== "number" || typeof result.says !== "string") return reply;
  const word = Object.keys(NUMBERS).find((k) => /^[a-z]{3,}$/.test(k) && k !== "half" && NUMBERS[k] === result.total);
  const said = result.total === 0 ? /\b(?:no|none|nothing|0)\b|없/i
    : new RegExp(`(?<![\\d:.])${result.total}(?![\\d:]|\\.\\d|\\s*(?:hours?|minutes?|mins?|시간|분))${word ? `|\\b${word}\\b(?! (?:hours?|minutes?))` : ""}`, "i");
  return said.test(reply) ? reply : `${reply.trimEnd()}\n\n${result.says}`.trim();
}

/** The read (readDigest's text) as the model gets it after the owner's message: the call it would have made, and its result. */
export function digestMessages(digest: string): LLMMessage[] {
  const { id, input } = JSON.parse(digest) as Pick<PreparedRead, "id"> & Partial<PreparedRead>;
  return [
    { role: "assistant", content: "", tool_calls: [{ id: "digest", name: "call_feature", arguments: JSON.stringify({ id, ...(input && { input }) }) }] },
    { role: "tool", content: digest, tool_call_id: "digest" },
  ];
}
