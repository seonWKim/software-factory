// The rules capabilities (design 09-dashboard-rules): the Rules page's read, one entry, a verdict on a rule or a proposal,
// an edit of a class, a pushback's dismissal and a verdict on a skill draft. The handlers stay in src/ui/rules-api.ts; each
// run calls the one its hand-wired route calls (src/api/legacy.ts), through a dynamic import. Each write checks the owner
// itself (ownerOf, 403), so a run answers what the route answers.
import { type Declared, declare } from "../registry.js";
import { type Answer, hasPauses, wiredGet, wiredPost } from "../legacy.js";
import { jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();
const ruleWrite = (path: "RULE_VERDICT_PATH" | "RULE_EDIT_PATH" | "PUSHBACK_DISMISS_PATH" | "SKILL_VERDICT_PATH" | "RULE_REMEMBER_PATH") =>
  wiredPost(hasPauses, async (d, i: Answer) => {
    const api = await import("../../ui/rules-api.js");
    return api.RULE_WRITES[api[path]]!(d, d.pauses!, i);
  });

export const RULES: readonly Declared[] = [
  declare({
    id: "rules.list", area: "rules", permission: "read", method: "GET", path: "/api/v1/rules",
    description: "The Rules page: the tacit-rule ledger's classes and proposals, the pushbacks waiting for a rule, the skill drafts and whether the ledger is on.",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/rules-api.js")).readRules(d)),
  }),
  declare({
    id: "rules.entry", area: "rules", permission: "read", method: "GET", path: "/api/v1/rules/entry",
    description: "One rule or proposal by its id (id, as the list gives it) with its full text and history; 400 for no id, 404 for an unknown one.",
    input: object({ id: optional(string()) }), output: OUT,
    run: wiredGet(async (d, i: { id?: string }) => (await import("../../ui/rules-api.js")).readRuleEntry(d, i.id ?? null)),
  }),
  declare({
    id: "rules.verdict", area: "rules", permission: "owner", method: "POST", path: "/api/v1/rules/verdict",
    description: "Judge a rule or a proposal (id) with a verdict and a reason; promoting a class also sends its text, default and exception. 400 for a bad body, 403 for anyone but the owner, 409 when the ledger refuses.",
    input: object({ id: string(), verdict: string(), reason: string(), text: optional(string()), default: optional(string()), exception: optional(string()) }), output: OUT,
    run: ruleWrite("RULE_VERDICT_PATH"),
  }),
  declare({
    id: "rules.edit", area: "rules", permission: "owner", method: "POST", path: "/api/v1/rules/edit",
    description: "Edit a rule class (id, a C- id) with its text, default and exception, each 1 to 2000 characters. 400 for a bad id or field, 403 for anyone but the owner, 409 with no ledger, 502 when the write failed.",
    input: object({ id: string(), text: string(), default: string(), exception: string() }), output: OUT,
    run: ruleWrite("RULE_EDIT_PATH"),
  }),
  declare({
    id: "rules.dismiss-pushback", area: "rules", permission: "owner", method: "POST", path: "/api/v1/rules/pushbacks/dismiss",
    description: "Dismiss a pushback (id) the owner will not turn into a rule. 400 for a bad id, 403 for anyone but the owner, 409 with no ledger or a plugin that cannot.",
    input: object({ id: string() }), output: OUT,
    run: ruleWrite("PUSHBACK_DISMISS_PATH"),
  }),
  declare({
    id: "rules.skill-verdict", area: "rules", permission: "owner", method: "POST", path: "/api/v1/rules/skill-verdict",
    description: "Judge a skill draft (id) with a verdict. 400 for a bad id or verdict, 403 for anyone but the owner.",
    input: object({ id: string(), verdict: string() }), output: OUT,
    run: ruleWrite("SKILL_VERDICT_PATH"),
  }),
  declare({
    id: "rules.remember", area: "rules", permission: "owner", method: "POST", path: "/api/v1/rules/remember", reversible: true,
    description: "Remember words as a rule candidate (pushback, 1 to 2000 characters; turn_id, the chat turn's ID, makes the session chat_<turn_id>): the ledger captures it and it waits for the owner's verdict on the Rules page; nothing is promoted. 400 for a bad body, 403 for anyone but the owner, 409 with no ledger, 502 when the capture failed.",
    input: object({ pushback: string(), turn_id: string() }), output: OUT,
    run: ruleWrite("RULE_REMEMBER_PATH"),
  }),
];
