// BrowseSteps (design 08-schedules-actions): the checks every recorded step of an accepted suggestion passes before
// Confirm hands any of them to the step browser (src/interfaces/step-browser.ts): the browse guards Browse holds
// (src/core/tools/browse.ts: an http or https URL, with no credentials in it), the secret rule (a step that types into
// a password, token, code or card field is never typed, whatever value it was given), a value for every input or
// select, and the egress scanner on the step and its value, which leave the machine to the page. One refused step
// refuses the whole run: nothing is handed over (src/core/automation-run.ts).

import type { EgressScanner } from "../../interfaces/egress-scanner.js";
import type { AutomationStep } from "../../interfaces/step-browser.js";

/** The words a secret field's role or name holds: such a step is never typed. */
const SECRET_FIELD = /pass(word|code|phrase)?|secret|token|api[ _-]?key|\botp\b|one[ -]?time|\bpin\b|\bcvc\b|\bcvv\b|card ?number|security code|2fa|mfa/i;

/** A code field (verification, auth, 2FA, SMS or a bare "Code") is a secret too. */
const CODE_FIELD = /\bcodes?\b/i;

/** The code fields that hold no secret: an address's, an offer's or a place's code. */
const PUBLIC_CODE_FIELD = /\b(postal|post|zip|promo|promotion|coupon|discount|voucher|referral|country|area|dialing|currency|language|region|tax|product|item)[ _-]?codes?\b/i;

/** Whether `s` types into a field: an input or a select takes a value that was not recorded. */
export const needsValue = (s: AutomationStep): boolean => s.action === "input" || s.action === "select";

/** Whether `s` asks for a secret, which is never typed. */
export function asksSecret(s: AutomationStep): boolean {
  if (!needsValue(s)) return false;
  const label = `${s.role} ${s.name}`;
  return SECRET_FIELD.test(label) || (CODE_FIELD.test(label) && !PUBLIC_CODE_FIELD.test(label));
}

/** The browse guards on a step's page: Browse's owner-URL rules (http or https, no credentials). Null when it passes. */
export function urlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "its page is not a valid URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return `its page must be http or https, not ${url.protocol}`;
  if (url.username !== "" || url.password !== "") return "its page URL may not carry credentials";
  return null;
}

/** Why `step` with `value` may not run (browse guards, secret rule, missing value, egress scan), or null. */
export async function stepRefusal(scanner: EgressScanner, step: AutomationStep, value: string | null): Promise<string | null> {
  const url = urlRefusal(step.url);
  if (url) return url;
  if (asksSecret(step)) return "it asks for a secret, which the factory never types";
  if (needsValue(step) && value === null) return "it needs a value nobody gave";
  const scan = await scanner.scan("tool_result", [step.url, step.action, step.role, step.name, value ?? ""].join("\n"));
  return scan.clean ? null : `the egress scanner refused it (${scan.findings.map((f) => f.rule).join(", ")})`;
}

/** The first step of `steps` that may not run, with `values` by step number (from 1): its number and reason, or null when all pass. */
export async function stepsRefusal(scanner: EgressScanner, steps: readonly AutomationStep[], values: ReadonlyMap<number, string>): Promise<{ step: number; reason: string } | null> {
  for (const [n, step] of steps.entries()) {
    const reason = await stepRefusal(scanner, step, values.get(n + 1) ?? null);
    if (reason) return { step: n + 1, reason };
  }
  return null;
}
