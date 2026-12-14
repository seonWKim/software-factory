// A browser that dies in the middle of `npm run check:responsive` (it crashed, or somebody quit it: Playwright's WebKit is
// an app on a Mac, and a Cmd+Q reached it on 2026-12-13) is no finding about the page it was on. Both passes
// (chrome.mjs, webkit.mjs) go through their states here.

/**
 * Looks at each of `states` ({ where, ... }) with `look(open, state)`, in order. When `died(error)` says the browser is
 * gone, it is started again and that state alone is looked at once more, with a warning; gone twice on one state, that is
 * a failure naming it. `first` is the open browser, `start()` opens another; each has close(), and none is left open.
 * `look` returns { failures, warnings } and adds nothing anywhere else, so a repeated state counts once.
 */
export async function survive({ name, first, start, died, states, look }) {
  const [failures, warnings] = [[], []];
  let checks = 0;
  let open = first;
  try {
    for (const state of states) {
      for (let tries = 1; tries <= 2; tries++) {
        try {
          open ??= await start();
          const found = await look(open, state);
          failures.push(...found.failures);
          warnings.push(...found.warnings);
          checks++;
          break;
        } catch (e) {
          if (!open || !died(e)) throw e;
          await open.close().catch(() => {});
          open = null;
          const why = e.message.split("\n")[0].replace(`${state.where}: `, "");
          if (tries === 2) failures.push(`${state.where}  browser-died  (${name} died here twice: ${why})`);
          else console.warn(`check:responsive: warning: ${state.where}: ${name} died (${why}); starting it again for this page and size`);
        }
      }
    }
  } finally {
    await open?.close();
  }
  return { failures, warnings, checks };
}
