import { TRIAGE_SCHEMA, parseTriage } from "../../../shared/outputs.js"; import { annotationCompanions, annotationKinds, readAnnotations } from "../../../shared/companion-annotations.js"; import { pinTests } from "../../triage-pins.js"; import { checkTestFiles } from "../../../shared/done-checks.js";
import type { Run, WorkItem } from "../../../shared/types.js";
import type { SandboxHandle } from "../../../shared/sandbox.js";
import { ownerAnswersFor } from "../../../shared/command-notes.js";
import { recoverLeakedFields } from "../../../shared/leaked-fields.js";
import { RunFailure, addedContext, renderAttachments, renderOwnerAnswers, renderRevision, renderWorkItem, tail } from "../../support.js";
import { isRecord } from "../../../shared/is-record.js";
import type { Worker } from "../../runner.js";
import { DEFAULT_TIMEOUTS, type RunCall, defineRunKind } from "../../run-kind.js";

/** The answer fields a leaked parameter tag may name. */
const TRIAGE_FIELDS = Object.keys(TRIAGE_SCHEMA.properties);

/** The `parseTriage` refusal (issue #454) that earns one re-prompt (issue #488). */
const MARKUP_REFUSAL = ": tool-call markup outside code";
/** A `done_checks` refusal (design 04-triage, 2026-12-05): a line reworded or split, a `<stamp>` test file, a line with no check. */
const DONE_CHECKS_REFUSAL = /^done_checks\b/;

/** What to tell triage after a refused answer, per refusal that earns the one re-prompt, and the re-prompt's step name. */
const RETRY = {
  markup: { text: "Never write tool-call tags inside a field value. Answer with the JSON only.", step: "markup-retry" },
  check_files: {
    text: "Name an existing test file for each done-when check, or mark a test file the change creates with new: true and list it in allowed_paths. Answer with the whole spec as JSON.",
    step: "check-files-retry",
  },
  done_checks: {
    text: "Give done_checks one entry per done_criteria line, in the same order, each line copied exactly as written there. Answer with the whole spec as JSON.",
    step: "done-checks-retry",
  },
} as const;

/** The re-prompt a `parseTriage` refusal earns, or null when it fails at once. */
const retryFor = (error: string) => (error.endsWith(MARKUP_REFUSAL) ? RETRY.markup : DONE_CHECKS_REFUSAL.test(error) ? RETRY.done_checks : null);

/**
 * The base's files under tests/, from the run folder's index; null when git cannot list them or lists none (then nothing
 * is checked: with no test file on the base there is nothing to compare a name with, as for a fake folder). Checking an
 * empty listing too would refuse the shared test spec's check file in every fixture repo that has no tests/ folder.
 */
async function testFiles(w: Worker, handle: SandboxHandle): Promise<string[] | null> {
  try {
    const r = await w.gitRaw(handle, ["ls-files", "-z", "--", "tests"]);
    const files = r.exit_code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
    return files.length > 0 ? files : null;
  } catch {
    return null; // a sandbox that cannot run git (a narrow test fake)
  }
}

/** Git on the run folder's index for the pin rules (design 04-triage); a sandbox that cannot run git (a narrow test fake) reads as a failed call. */
const pinGit = (w: Worker, handle: SandboxHandle) => async (args: string[]) => {
  try {
    return await w.gitRaw(handle, args);
  } catch {
    return { exit_code: 128, stdout: "" };
  }
};

async function triage(w: Worker, run: Run, item: WorkItem, handle: SandboxHandle, signal: AbortSignal, model: RunCall["model"], step: RunCall["step"]) {
  // One journaled step: a takeover after it returns the stored spec.
  return step("run-agent", async () => {
    // The owner's stored answers bind every re-write of the spec, a phase's from its parent's split (design 04-agents.md).
    // The item's own changes are read once: they carry both its answers and its added context.
    const own = await w.d.store.listStateChanges(item.id);
    const answers = renderOwnerAnswers(await ownerAnswersFor(item, (id) => (id === item.id ? Promise.resolve(own) : w.d.store.listStateChanges(id))));
    // Context added on a New or in-triage item and its attachments (design 02-attachments): untrusted, after the filed text; images as image input.
    // A store without attachments (a narrow test fake) reads as none.
    const [contexts, attachments] = [addedContext(own), (await w.d.store.listAttachments?.(item.id)) ?? []];
    const added = renderAttachments(contexts, attachments);
    const images = attachments.flatMap((a) => (a.kind === "image" && a.media_type && a.data ? [{ media_type: a.media_type, data: a.data }] : []));
    const base = item.revision_count > 0
      ? await w.withIndex(renderRevision(item, answers), [item.issue_text ?? item.problem, item.spec_feedback ?? "", ...contexts].join("\n"), { kind: "triage", allowed_paths: item.allowed_paths })
      : await w.withIndex(renderWorkItem(item, { includeSpec: false, answers }), [item.problem, ...contexts].join("\n"), { kind: "triage", allowed_paths: item.allowed_paths });
    const prompt = added ? `${base}\n\n${added}` : base;
    const ask = (text: string, agentStep?: string) =>
      w.agent(run, item, handle, signal, { prompt: text, model_class: model, output_schema: TRIAGE_SCHEMA, ...(images.length > 0 ? { images } : {}) }, agentStep);
    // The run folder is a checkout of the base (no clone of its own): its tests/ files are what the spec's test file names are checked against (design 04-pre-push-gates).
    const tests = await testFiles(w, handle);
    // A done-check test file the base lacks must be marked new and covered by allowed_paths (design 04-triage).
    // The base tests that hold a string the answer quotes, import a module it changes or assert on its lists or counts
    // join its paths, as "Tests that pin this" (design 04-triage).
    // The `@companion-of` annotations of the base checkout (design 04-triage, 2026-12-07): the kinds triage may name, and the files they add.
    const annotations = await readAnnotations(pinGit(w, handle));
    const parse = async (output: unknown) => {
      // A field the model wrote as a parameter tag inside the one before it is moved back first (design 04-triage, 2026-12-05).
      const pinned = await pinTests(recoverLeakedFields(output, TRIAGE_FIELDS), pinGit(w, handle));
      const checked = tests ? checkTestFiles(pinned, tests) : { answer: pinned, refusal: null };
      const spec = parseTriage(checked.answer, { kinds: annotationKinds(annotations) });
      if (!spec.ok) return { ...spec, retry: retryFor(spec.error) };
      if (checked.refusal) return { ok: false as const, error: checked.refusal, retry: RETRY.check_files };
      // The tests left out by the total pin cap (MAX_PIN_TESTS_TOTAL), kept on the answer so the spec states how many.
      const skipped = isRecord(pinned) && typeof pinned.pinned_skipped === "number" ? { pinned_skipped: pinned.pinned_skipped } : {};
      const annotated = annotationCompanions(annotations, spec.value.files_to_change, spec.value.change_kinds ?? []);
      return { ...spec, value: { ...spec.value, ...skipped, ...(annotated.length > 0 ? { annotated_companions: annotated } : {}) } };
    };
    let result = await ask(prompt);
    let spec = await parse(result.output);
    if (!spec.ok && spec.retry) {
      // One more call in the same step, naming the error; a second refusal fails the run with that error.
      result = await ask(`${prompt}\n\n## Your previous answer was refused\n\n${spec.error}\n\n${spec.retry.text}`, spec.retry.step);
      spec = await parse(result.output);
    }
    if (!spec.ok) throw new RunFailure("invalid_output", spec.error, false, { output_tail: tail(result.transcript) });
    return { spec: spec.value };
  });
}

export default defineRunKind({
  name: "triage",
  folder: true,
  timeouts: DEFAULT_TIMEOUTS,
  execute: (w, c) => triage(w, c.run, c.item, c.handle!, c.signal, c.model, c.step),
});
