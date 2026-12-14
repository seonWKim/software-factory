// Design 05-browser: WebSockets outside localhost and browser.allow are refused: by the site policy, by the in-page
// guard every frame and worker runs first, and by closing a target Chrome reports opening a refused one.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { requestRefusal } from "../../src/browser/routing.js";
import { TargetGuard, socketGuard } from "../../src/impl/browser/targets.js";

const POLICY = { allow: ["docs.example.com"], dashboard_port: 4310 };
const ws = (url: string) => ({ url, method: "GET", form_submit: false });

/** Runs the in-page guard in a fresh realm on `page`, and says which WebSocket URLs it lets open. */
function opens(page: string, urls: string[]): string[] {
  class FakeSocket {
    constructor(readonly url: string) {}
  }
  const realm: Record<string, unknown> = { WebSocket: FakeSocket, WebSocketStream: class {}, location: { href: page }, URL, DOMException };
  realm.globalThis = realm;
  runInNewContext(socketGuard(POLICY), realm);
  const Guarded = realm.WebSocket as new (url: string) => FakeSocket;
  expect(realm.WebSocketStream).toBeUndefined();
  return urls.filter((u) => {
    try {
      return new Guarded(u) instanceof FakeSocket;
    } catch {
      return false;
    }
  });
}

describe("WebSockets", () => {
  it("are refused by the site policy outside localhost and browser.allow", () => {
    expect(requestRefusal(ws("wss://evil.test/feed"), "http://localhost:3000/", POLICY)).toMatch(/WebSocket to evil\.test is refused/);
    expect(requestRefusal(ws("ws://example.com/"), null, POLICY)).toMatch(/WebSocket/);
    expect(requestRefusal(ws("ws://localhost:5173/hmr"), "http://localhost:5173/", POLICY)).toBeNull();
    expect(requestRefusal(ws("wss://live.docs.example.com/"), "https://docs.example.com/", POLICY)).toBeNull();
    expect(requestRefusal(ws("ws://localhost:5173/hmr"), "https://evil.test/", POLICY)).not.toBeNull();
    expect(requestRefusal(ws("ws://localhost:4310/"), "http://localhost:3000/", POLICY)).toMatch(/dashboard port/);
  });

  it("are refused in the page before the handshake, by the guard each frame runs first", () => {
    const urls = ["ws://localhost:5173/hmr", "wss://docs.example.com/live", "wss://evil.test/feed", "ws://localhost:4310/"];
    expect(opens("http://localhost:5173/", urls)).toEqual(["ws://localhost:5173/hmr", "wss://docs.example.com/live"]);
    expect(opens("https://evil.test/", urls)).toEqual([]);
  });

  it("close the page Chrome reports opening a refused one, and fail the read", async () => {
    const closed: unknown[] = [];
    const guard = new TargetGuard(async (method, params = {}) => (method === "Target.closeTarget" && closed.push(params.targetId), {}), async (r) => requestRefusal(r, r.page, POLICY) === null, POLICY);
    const started = guard.start("main");
    guard.on("Target.attachedToTarget", { sessionId: "S0", targetInfo: { targetId: "main", type: "page", url: "about:blank" }, waitingForDebugger: false });
    await started;
    guard.on("Page.frameNavigated", { frame: { id: "F0", url: "http://localhost:3000/" } }, "S0");
    guard.on("Network.webSocketCreated", { requestId: "w1", url: "ws://localhost:3000/hmr" }, "S0");
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).toEqual([]);
    guard.on("Network.webSocketCreated", { requestId: "w2", url: "wss://evil.test/exfil" }, "S0");
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).toEqual(["main"]);
    expect(guard.refusal).toMatch(/WebSocket to wss:\/\/evil\.test\/exfil, which is refused/);
  });
});
