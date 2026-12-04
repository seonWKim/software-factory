// Key combos ("cmd+shift+k", "enter", "tab") turned into one macOS virtual keycode and CGEvent modifier flags.
// Keycodes are the ANSI-layout positions (HIToolbox Events.h, kVK_*): a letter names the key where it sits on a US
// keyboard, so on another layout the key at that position is pressed. Text goes through type(), never key().

/** CGEventFlags masks (CGEventTypes.h). */
export const MODIFIER_FLAGS: Readonly<Record<string, number>> = {
  shift: 0x20000,
  ctrl: 0x40000,
  control: 0x40000,
  alt: 0x80000,
  option: 0x80000,
  opt: 0x80000,
  cmd: 0x100000,
  command: 0x100000,
  meta: 0x100000,
  super: 0x100000,
  fn: 0x800000,
};

/** kVK_* virtual keycodes for every key key() accepts by name. */
export const KEYCODES: Readonly<Record<string, number>> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43,
  "/": 44, n: 45, m: 46, ".": 47, "`": 50,
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 51, escape: 53, esc: 53,
  forwarddelete: 117, home: 115, end: 119, pageup: 116, pagedown: 121,
  left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

/** Aliases for key names people and models also write. */
const ALIASES: Readonly<Record<string, string>> = {
  del: "forwarddelete", arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down",
  page_up: "pageup", page_down: "pagedown", pgup: "pageup", pgdn: "pagedown", plus: "=", minus: "-", ctl: "ctrl", cmdorctrl: "cmd",
};

export interface KeyPress {
  keycode: number;
  flags: number;
}

/**
 * "cmd+shift+k" → the keycode of k with the command and shift flags. Case and spaces around "+" do not matter;
 * exactly one non-modifier key, last. An unknown name throws, listing what is known.
 */
export function parseCombo(combo: string): KeyPress {
  const parts = combo.split("+").map((p) => p.trim().toLowerCase());
  // "cmd++" means command and the "=" / "+" key: a trailing empty part after a "+" is the plus key.
  if (parts.length > 1 && parts.at(-1) === "" && parts.at(-2) === "") parts.splice(-2, 2, "=");
  if (parts.some((p) => p === "")) throw new Error(`key combo ${JSON.stringify(combo)} has an empty part`);
  const names = parts.map((p) => ALIASES[p] ?? p);
  const key = names.pop()!;
  let flags = 0;
  for (const m of names) {
    const flag = MODIFIER_FLAGS[m];
    if (flag === undefined) throw new Error(`key combo ${JSON.stringify(combo)}: "${m}" is not a modifier; modifiers are cmd, shift, ctrl, alt, fn`);
    flags |= flag;
  }
  const keycode = KEYCODES[key];
  if (keycode === undefined) {
    if (MODIFIER_FLAGS[key] !== undefined) throw new Error(`key combo ${JSON.stringify(combo)} names only modifiers; add the key to press`);
    throw new Error(`key combo ${JSON.stringify(combo)}: unknown key "${key}"; known keys: ${Object.keys(KEYCODES).join(" ")}`);
  }
  return { keycode, flags };
}
