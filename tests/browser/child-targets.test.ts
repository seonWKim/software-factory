// Design 05-browser: out-of-process iframes and workers are attached with the same policy before they run; a popup
// (a second page) or a target of any other type is closed and never let run. A fake DevTools connection stands in
// for Chrome.
import { describe, expect, it } from "vitest";
import { requestRefusal } from "../../src/browser/routing.js";
import { TargetGuard } from "../../src/impl/browser/targets.js";

const POLICY = { allow: [], dashboard_port: null };
type Call = { method: string; params: Record<string, unknown>; session: string | undefined };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

async function guarded() {
  const calls: Call[] = [];
  const guard = new TargetGuard(async (method, params = {}, session) => (calls.push({ method, params, session }), {}), async (r) => requestRefusal(r, r.page, POLICY) === null, POLICY);
  const started = guard.start("main");
  await flush();
  guard.on("Target.attachedToTarget", { sessionId: "S0", targetInfo: { targetId: "main", type: "page", url: "about:blank" }, waitingForDebugger: false });
  expect(await started).toBe("S0");
  guard.on("Page.frameNavigated", { frame: { id: "F0", url: "http://localhost:3000/" } }, "S0");
  const attach = async (sessionId: string, type: string, url: string, from = "S0") => {
    guard.on("Target.attachedToTarget", { sessionId, targetInfo: { targetId: `t-${sessionId}`, type, url }, waitingForDebugger: true }, from);
    await flush();
  };
  const of = (session: string) => calls.filter((c) => c.session === session).map((c) => c.method);
  const answer = async (session: string, requestId: string, url: string, extra: Record<string, unknown> = {}) => {
    guard.on("Fetch.requestPaused", { requestId, request: { url, method: "GET" }, resourceType: "Fetch", ...extra }, session);
    await flush();
    return calls.filter((c) => c.session === session && c.params.requestId === requestId).map((c) => c.method);
  };
  return { guard, calls, attach, of, answer };
}

describe("child targets", () => {
  it("auto-attaches every new target paused, and guards the first page", async () => {
    const { calls, of } = await guarded();
    expect(calls[0]).toMatchObject({ method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session: undefined });
    expect(of("S0")).toEqual(expect.arrayContaining(["Fetch.enable", "Network.enable", "Page.addScriptToEvaluateOnNewDocument", "Target.setAutoAttach"]));
  });

  for (const type of ["iframe", "worker", "shared_worker", "service_worker"]) {
    it(`gives a ${type} the page's interception before it runs`, async () => {
      const { of, attach } = await guarded();
      await attach("S1", type, "https://example.com/child");
      const methods = of("S1");
      expect(methods).toContain("Fetch.enable");
      expect(methods).toContain("Target.setAutoAttach");
      expect(methods.indexOf("Fetch.enable")).toBeLessThan(methods.indexOf("Runtime.runIfWaitingForDebugger"));
      expect(methods.at(-1)).toBe("Runtime.runIfWaitingForDebugger");
    });
  }

  it("closes a popup and a target of any other type, never letting it run", async () => {
    const { guard, calls, of, attach } = await guarded();
    await attach("P1", "page", "https://evil.test/popup", undefined as unknown as string);
    await attach("X1", "webview", "https://evil.test/");
    expect(of("P1")).not.toContain("Runtime.runIfWaitingForDebugger");
    expect(of("X1")).not.toContain("Runtime.runIfWaitingForDebugger");
    expect(calls.filter((c) => c.method === "Target.closeTarget").map((c) => c.params.targetId)).toEqual(["t-P1", "t-X1"]);
    expect(guard.blocked).toEqual(["page", "webview"]);
  });

  it("applies the policy to a child's requests, as sent by the child and by the page above it", async () => {
    const { attach, answer } = await guarded();
    await attach("S1", "iframe", "https://evil.test/frame");
    expect(await answer("S1", "a", "http://localhost:3000/api/me")).toEqual(["Fetch.failRequest"]);
    expect(await answer("S1", "b", "https://cdn.example.net/x.js")).toEqual(["Fetch.continueRequest"]);
    await attach("S2", "worker", "http://localhost:3000/worker.js");
    expect(await answer("S2", "c", "http://localhost:3000/api")).toEqual(["Fetch.continueRequest"]);
    await attach("S3", "worker", "https://evil.test/w.js", "S1"); // a worker the outside frame started
    expect(await answer("S3", "d", "http://localhost:3000/api")).toEqual(["Fetch.failRequest"]);
  });

  it("treats a redirect as sent by the URL that redirected", async () => {
    const { answer } = await guarded();
    expect(await answer("S0", "r1", "https://evil.test/r", { resourceType: "Document" })).toEqual(["Fetch.continueRequest"]);
    expect(await answer("S0", "r2", "http://localhost:3000/admin", { redirectedRequestId: "r1" })).toEqual(["Fetch.failRequest"]);
  });
});
