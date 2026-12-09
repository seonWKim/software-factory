import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commentEvent } from "../src/core/comment-event.js";
import type { SourceRef } from "../src/shared/types.js";
import type { ExternalIdentity } from "../src/shared/auth-provider.js";

// The comment-to-event mapping has one copy, in core (issue #282): the command inbox reader and the Slack source
// import it, and no copy remains under src/impl.

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("comment event mapping", () => {
  it("maps a command, an unknown word and a plain comment", () => {
    const source: SourceRef = { type: "local", id: "local-1", link: "local:local-1" };
    const who: ExternalIdentity = { provider: "local", subject: "alice" };
    expect(commentEvent(source, "c1", who, "/approve ok")).toEqual({ kind: "spec_approved", source, comment_id: "c1", approver: who, note: "ok" });
    expect(commentEvent(source, "c2", who, "/frobnicate")).toEqual({ kind: "unknown_command", source, comment_id: "c2", requester: who, command: "frobnicate" });
    expect(commentEvent(source, "c3", who, "hello")).toEqual({ kind: "plain_comment", source, comment_id: "c3", author: who, body: "hello" });
  });
});
