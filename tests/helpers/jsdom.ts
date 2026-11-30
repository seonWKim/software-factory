/**
 * Tears down a jsdom a test file installed itself (vitest's `builtinEnvironments.jsdom.setup(globalThis, …)`), after
 * the page's last scheduled work has run. React Query notifies on a 0 ms timer and React flushes passive effects on
 * the next immediate; if the window goes first, react-dom throws "window is not defined" after teardown, vitest
 * reports it as an unhandled error and exits 1 with every test green. So: one timer turn, one immediate, then teardown.
 * Pass the teardown bound to `globalThis` (undefined when setup never ran: nothing to tear down, nothing waited for).
 */
export async function settleAndTeardownDom(teardown: (() => unknown) | undefined): Promise<void> {
  if (!teardown) return;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setImmediate(resolve));
  await teardown();
}
