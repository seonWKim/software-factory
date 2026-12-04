// The step builder (design 09-my-day): what the content script reads from a control the owner used on an opted-in
// page. It reads only the control's role, its name (aria-label, else its label's text, else a button's or link's own
// text, at most 80 characters) and the action; never a value, and never the text inside a field. A password field gives
// no step. Pure: no chrome API and no page globals, so tests run it on plain objects.
// A classic script, not a module: Chrome loads registered content scripts as classic scripts, in the extension's
// isolated world, so it sets one global (unseen by the page) that content.js reads.

globalThis.mydaySteps = (() => {
  const ACTIONS = ["click", "input", "submit", "select"];
  const MAX_NAME = 80;
  /** The elements a click is reported on: the nearest of these around the click target. */
  const CONTROL = "a[href], button, input, select, textarea, summary, [role]";
  /** Elements whose own text is the owner's data: skipped when reading a label's or a button's text. */
  const FIELDS = ["INPUT", "SELECT", "TEXTAREA", "OPTION", "DATALIST", "SCRIPT", "STYLE"];
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio",
    range: "slider", number: "spinbutton", search: "searchbox",
  };

  const tag = (el) => String(el?.tagName ?? "").toUpperCase();
  const attr = (el, name) => (typeof el?.getAttribute === "function" ? el.getAttribute(name) : null);
  const clean = (s) => [...String(s ?? "").replace(/\s+/g, " ").trim()].slice(0, MAX_NAME).join("");

  /** A password field, by its type or its autocomplete hint. */
  function isPassword(el) {
    if (tag(el) !== "INPUT") return false;
    const type = String(attr(el, "type") ?? el.type ?? "").toLowerCase();
    const auto = String(attr(el, "autocomplete") ?? "").toLowerCase();
    return type === "password" || /(^|\s)(current|new)-password(\s|$)/.test(auto);
  }

  /** The text of `node` and its children, leaving out every field and editable area. */
  function ownText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return String(node.nodeValue ?? "");
    if (node.nodeType !== 1 || FIELDS.includes(tag(node)) || node.isContentEditable === true) return "";
    return [...(node.childNodes ?? [])].map(ownText).join(" ");
  }

  /** The control's ARIA role: its role attribute, else the one its tag implies. */
  function roleOf(el) {
    const explicit = String(attr(el, "role") ?? "").trim().split(/\s+/)[0];
    if (explicit) return explicit.toLowerCase();
    const t = tag(el);
    if (t === "A") return "link";
    if (t === "BUTTON" || t === "SUMMARY") return "button";
    if (t === "INPUT") return INPUT_ROLES[String(attr(el, "type") ?? "").toLowerCase()] ?? "textbox";
    if (t === "TEXTAREA") return "textbox";
    if (t === "SELECT") return attr(el, "multiple") !== null ? "listbox" : "combobox";
    if (t === "FORM") return "form";
    return t.toLowerCase();
  }

  /** The control's name: aria-label, else its label's text, else a button's or link's own text; at most 80 characters. */
  function nameOf(el) {
    const aria = clean(attr(el, "aria-label"));
    if (aria) return aria;
    const label = clean([...(el?.labels ?? [])].map(ownText).join(" "));
    if (label) return label;
    const role = roleOf(el);
    return ["A", "BUTTON", "SUMMARY"].includes(tag(el)) || role === "button" || role === "link" ? clean(ownText(el)) : "";
  }

  /** The control a click on `target` is about, or null when it is not on one. */
  const controlOf = (target) => (typeof target?.closest === "function" ? target.closest(CONTROL) : null);

  /**
   * The step for `action` on `el`, or null: no element, an unknown action, or a password field. It carries the page
   * url, the time, the action, the control's role and name and the step's order on the page, and nothing else.
   */
  function stepFor(el, action, { url, at, order }) {
    if (!el || !ACTIONS.includes(action) || isPassword(el)) return null;
    return { url, at, action, role: roleOf(el), name: nameOf(el), order };
  }

  return Object.freeze({ ACTIONS, MAX_NAME, MESSAGE: "myday-step", controlOf, isPassword, nameOf, roleOf, stepFor });
})();
