// The digest a status question is sent with (design 04-chat-agent): "how's it going" is answered by one model call,
// since overview.brief is read as the question is sent and follows it as a read the model already made. asksForStatus
// says which messages get it: the whole message must be such a question, in English or Korean, as the owner types it.
// A missed one costs the model one read; a false one costs a little context. The digest is data: cut to a tool
// result's cap, dated, scanned by chatTurn (tool_result) and never stored. A read that fails leaves it out.

import { withoutContext } from "../shared/chat-context.js";
import type { LLMMessage } from "../shared/llm-provider.js";
import type { FeatureCaller } from "./chat-agent-tools.js";
import { trimResult } from "./trim-result.js";

/** The feature that answers a status question. */
export const DIGEST_FEATURE = "overview.brief";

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
  `how (?:loaded|busy)(?: (?:is|are))?(?: ${THINGS})?`, `(?:is|are) ${THINGS} (?:loaded|busy)`, "hows the load",
].map((core) => new RegExp(`^${LEAD}(?:${core})${TAIL}$`));

const SPELLINGS = new Set([LEAD, TAIL, ...ENGLISH.map((p) => p.source)].join(" ").match(/[a-z]{3,}/g));

// Korean, with every space taken out, since the owner's spacing varies.
const KO_LEAD = "(?:안녕|자|근데|그럼|그래서|일단|혹시|지금|오늘|현재|요즘|이제|팩토리|공방|공장|전체|작업|일|은|는|이|가)*";
const KO_TAIL = "(?:은|는|이|가|들|좀|다|지금|오늘|현재|[뭐머]|뭔지|어떤|있|없|어|나|니|냐|지|죠|요|야|예요|인가|인지|까|음|알려줘|보여줘|말해줘|요약해줘|정리해줘|궁금해)*";
const KO_THING = "(?:거|것|게|건|일|pr|항목|아이템)";
const KOREAN = [
  "어[때떄떼]", "(?:어떻게|잘)(?:[되돼]|돌아|굴러|진행)(?:[되돼])?(?:가|고)?", "(?:진행)?(?:상황|상태|현황)(?:어[때떄떼])?", "무슨일", "[뭐머](?:하|돌아가|진행되)(?:고|는중|냐)?",
  "(?:내가|나는|난|나|제가)?(?:[뭐머]|[뭐머]부터|뭘|무엇을)(?:하면|해야|봐야|승인해야|결정해야)(?:[되돼하할해될됨])(?:는)?(?:거|것|게|건|일|지)?", `(?:내가|제가)(?:(?:해야|봐야)?[할될]|볼|승인할|확인할|결정할|처리할)${KO_THING}`, `(?:볼|승인할|확인할|결정할)${KO_THING}`,
  `(?:나|나를|내|날|저|저를)(?:한테|에게)?(?:필요한|기다리는|기다리고있는)${KO_THING}`,
  `(?:머지|merge|병합)(?:를|가)?(?:기다리는|기다리고있는|대기|대기중|대기중인|준비된|남은|가능한|할수있는|할|해야할|해야되는|해야하는)${KO_THING}?`,
  `오늘(?:은)?(?:[뭐머]|[뭐머]가|뭘)?(?:머지|merge|병합)(?:된|한|됐|됬|되었|했)${KO_THING}?`, "(?:얼마나|많이)?바[빠쁘]", "부하(?:가)?(?:어[때떄떼]|얼마)",
].map((core) => new RegExp(`^${KO_LEAD}(?:${core})${KO_TAIL}$`));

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

/** Whether the whole of the owner's message asks what the digest answers. */
export function asksForStatus(message: string): boolean {
  // The message box's command sends its id on a line of its own, or as the whole message.
  const command = /^(?:Command: )?\/([a-z][\w.-]*)(?=\s|$)/.exec(message.trim());
  if (command) return command[1] === DIGEST_FEATURE;
  // About one item: the factory's digest does not answer it.
  if (message.startsWith("About item: ")) return false;
  const text = withoutContext(message).normalize("NFKC").toLowerCase().trim();
  if (text === "" || text.length > QUESTION_MAX) return false;
  if (/[가-힣]/.test(text)) {
    const joined = text.replace(/[^a-z0-9가-힣]/g, "");
    return KOREAN.some((p) => p.test(joined));
  }
  const words = wordsOf(text);
  return ENGLISH.some((p) => p.test(words));
}

/** The digest as it is now, `{ id, read_at, result }` cut to a tool result's cap, or null when the read fails. */
export async function readDigest(read: FeatureCaller, read_at: Date): Promise<string | null> {
  try {
    const r = await read(DIGEST_FEATURE, {});
    const content = r.status === 200 ? trimResult({ id: DIGEST_FEATURE, read_at: read_at.toISOString() }, r.value) : null;
    return content === null ? null : JSON.stringify(content);
  } catch {
    return null;
  }
}

/** The digest as the model gets it after the owner's message: the read it would have asked for, and its result. */
export const digestMessages = (digest: string): LLMMessage[] => [
  { role: "assistant", content: "", tool_calls: [{ id: "digest", name: "call_feature", arguments: JSON.stringify({ id: DIGEST_FEATURE }) }] },
  { role: "tool", content: digest, tool_call_id: "digest" },
];
