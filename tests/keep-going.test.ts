import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAT } from "../src/api/capabilities/chat.js";

// Keep going is headless first (design 09-api-registry, 04-chat-agent): its three capabilities are declared once in
// the chat's list, and the chat page and the CLI's `keep-going` call them, with no hand-written route.

const IDS = ["chat.keep-going", "chat.keep-going.start", "chat.keep-going.end"] as const;
const read = (path: string) => readFileSync(path, "utf8");

describe("the Keep going capabilities", () => {
  it("are declared in src/api/capabilities/chat.ts: a read, the held start and End now", () => {
    expect(CHAT.map((c) => c.id)).toEqual(expect.arrayContaining([...IDS]));
    expect(CHAT.find((c) => c.id === "chat.keep-going")).toMatchObject({ method: "GET", path: "/api/v1/chat/keep-going" });
    expect(CHAT.find((c) => c.id === "chat.keep-going.start")).toMatchObject({ method: "POST", path: "/api/v1/chat/keep-going/start" });
    expect(CHAT.find((c) => c.id === "chat.keep-going.end")).toMatchObject({ method: "POST", path: "/api/v1/chat/keep-going/end" });
    // Declaring neither reversible nor without_asking is what holds the start in every mode.
    const start = CHAT.find((c) => c.id === "chat.keep-going.start");
    expect(start?.without_asking).toBeUndefined();
    expect(start?.reversible).toBeUndefined();
  });

  it("the generated client calls each declared path", () => {
    const client = read("web/src/api/generated.ts");
    for (const c of CHAT.filter((x) => (IDS as readonly string[]).includes(x.id))) expect(client).toContain(`"${c.path}"`);
  });

  it("the chat page calls them through the generated client", () => {
    const view = read("web/src/views/chat-keep-going.tsx");
    expect(view).toMatch(/\bchatKeepGoing\b/);
    expect(view).toMatch(/\bchatKeepGoingEnd\b/);
    expect(view).toContain('from "../api/generated.js"');
    expect(read("web/src/views/chat-page.tsx")).toContain("<ChatKeepGoing");
    // The card's Start answers the held write (chat.held); the window itself is written only by the held capability.
    expect(read("web/src/views/chat-held.tsx")).toMatch(/\bchatHeld\b/);
  });

  it("the CLI's keep-going calls the same capabilities by id, through the registry", () => {
    const cli = read("src/cli/handlers/keep-going/keep-going.command.ts");
    for (const id of IDS) expect(cli).toContain(`"${id}"`);
    expect(cli).toMatch(/\bcallCapability\b/);
    expect(cli).toMatch(/\bregistryWrite\b/);
    expect(cli).not.toContain("/api/v1/");
  });

  it("has no hand-written route: the path appears only in the registry and its generated client", () => {
    const files = execFileSync("git", ["grep", "-l", "/api/v1/chat/keep-going", "--", "src", "web/src"], { encoding: "utf8" }).split("\n").filter((f) => f !== "");
    expect(files).toContain("src/api/capabilities/chat.ts");
    for (const file of files) expect(["src/api/capabilities/chat.ts", "web/src/api/generated.ts"], file).toContain(file);
  });
});
