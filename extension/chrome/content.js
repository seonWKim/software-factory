// The content script (design 09-my-day): registered by the worker only for the hosts the owner opted in and gave the
// extension access to, after steps.js. It listens for the owner's clicks, changed fields and selects, and submits,
// builds each step with steps.js (role, name, action; never a value, nothing for a password field) and hands it to the
// worker, which drops it in incognito, while paused, or off the opt-in list, and queues the rest.

(() => {
  const S = globalThis.mydaySteps;
  if (!S || globalThis.mydayStepsListening) return;
  globalThis.mydayStepsListening = true;
  let order = 0;

  function send(e, el, action) {
    // Only the owner's own actions: a click the runner replays (design 09-my-day) is not a step of theirs.
    if (e.isTrusted !== true) return;
    const step = S.stepFor(el, action, { url: location.href, at: new Date().toISOString(), order });
    if (step === null) return;
    order += 1;
    try {
      chrome.runtime.sendMessage({ type: S.MESSAGE, step }).catch(() => undefined);
    } catch {
      // The extension was reloaded or removed: this page's script is orphaned and sends nothing.
    }
  }

  document.addEventListener("click", (e) => send(e, S.controlOf(e.target), "click"), true);
  document.addEventListener("change", (e) => send(e, e.target, e.target?.tagName === "SELECT" ? "select" : "input"), true);
  document.addEventListener("submit", (e) => send(e, e.target, "submit"), true);
})();
