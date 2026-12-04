// The shared contract every Computer plugin passes (design 05-computer-use): plain checks, each a name and a run that
// throws on a broken rule, so tests/computer-contract.test.ts runs them over the fake with no screen, and an OS plugin's
// own test runs the same list over a real desktop. `make` builds a fresh computer per check, with at least one running app.

import type { Computer } from "../interfaces/computer.js";

export interface ContractCheck {
  name: string;
  run(): Promise<void>;
}

/** A PNG's first bytes (its signature) as base64. */
const PNG_BASE64 = "iVBORw0KGgo";
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function must(ok: boolean, why: string): void {
  if (!ok) throw new Error(`computer contract: ${why}`);
}

async function rejects(p: Promise<unknown>, why: string): Promise<void> {
  const failed = await p.then(() => false, () => true);
  must(failed, why);
}

/** The contract's checks over computers built by `make`. */
export function computerContract(make: () => Promise<Computer>): ContractCheck[] {
  return [
    {
      name: "screenshot answers the whole screen as a base64 PNG with its size in pixels",
      run: async () => {
        const s = await (await make()).screenshot();
        must(s.image.startsWith(PNG_BASE64) && BASE64.test(s.image), "the image is not a base64 PNG");
        must(Number.isSafeInteger(s.width) && s.width > 0 && Number.isSafeInteger(s.height) && s.height > 0, "the size is not two positive integers");
      },
    },
    {
      name: "listApps answers the running apps, at most one of them in front",
      run: async () => {
        const apps = await (await make()).listApps();
        must(apps.length > 0, "no running app");
        must(apps.every((a) => a.name !== "" && typeof a.window_title === "string"), "an app has no name or no window title text");
        must(apps.filter((a) => a.front).length <= 1, "more than one app is in front");
      },
    },
    {
      name: "focusApp brings a running app to the front, and rejects a name no running app has",
      run: async () => {
        const c = await make();
        const apps = await c.listApps();
        const target = apps.find((a) => !a.front) ?? apps[0]!;
        await c.focusApp(target.name);
        const front = (await c.listApps()).filter((a) => a.front).map((a) => a.name);
        must(front.length === 1 && front[0] === target.name, `${target.name} is not the one app in front after focusApp`);
        await rejects(c.focusApp("no app has this name"), "focusApp of an unknown app resolved");
      },
    },
    {
      name: "click, move and scroll act on a point on the screen, and reject a point off it",
      run: async () => {
        const c = await make();
        const { width, height } = await c.screenshot();
        const inside = { x: Math.floor(width / 2), y: Math.floor(height / 2) };
        await c.move(inside);
        await c.click(inside);
        await c.click(inside, "right");
        await c.scroll(inside, 0, 40);
        const off = { x: width + 10, y: height + 10 };
        await rejects(c.click(off), "click off the screen resolved");
        await rejects(c.move(off), "move off the screen resolved");
        await rejects(c.scroll({ x: -1, y: 0 }, 0, 40), "scroll off the screen resolved");
      },
    },
    {
      name: "type and key send keystrokes to the app in front",
      run: async () => {
        const c = await make();
        await c.type("hello");
        await c.key("return");
      },
    },
  ];
}
