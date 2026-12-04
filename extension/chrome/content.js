// The content script (design 09-my-day): registered by the worker only for the hosts the owner opted in and gave the
// extension access to, after steps.js. It listens for the owner's clicks, changed fields and selects, and submits,
// builds each step with steps.js (role, name, action; never a value, nothing for a password field) and hands it to the
// worker, which drops it in incognito, while paused, or off the opt-in list, and queues the rest.

(() => {
  const S = globalThis.mydaySteps;
  if (!S || globalThis.mydayStepsListening) return;
  globalThis.mydayStepsListening = true;
  let order = 0;

  function send(el, action) {
    const step = S.stepFor(el, action, { url: location.href, at: new Date().toISOString(), order });
    if (step === null) return;
    order += 1;
    try {
      chrome.runtime.sendMessage({ type: S.MESSAGE, step }).catch(() => undefined);
    } catch {
      // The extension was reloaded or removed: this page's script is orphaned and sends nothing.
    }
  }

  document.addEventListener("click", (e) => send(S.controlOf(e.target), "click"), true);
  document.addEventListener("change", (e) => send(e.target, e.target?.tagName === "SELECT" ? "select" : "input"), true);
  document.addEventListener("submit", (e) => send(e.target, "submit"), true);
})();
