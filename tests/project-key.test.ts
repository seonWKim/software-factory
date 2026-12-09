import { afterEach, describe, expect, it, vi } from "vitest";
import { githubProjectKey } from "../src/impl/github/forge.plugin.js";
import { assertProjectKey, isLegacyProject, isProjectKey, projectLabel } from "../src/shared/project.js";
import { cliUserConfig } from "../src/shared/cli-user-config.js";
import { GitHubClient, webHost } from "../src/impl/github/github-client.js";
import type { Secret } from "../src/shared/secret-store.js";
import { KEY, NODE_ID } from "./helpers/project-key.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ProjectRef: key and label", () => {
  it("the key is provider, host and node ID; the label is host/owner/name", () => {
    expect(githubProjectKey("github.com", NODE_ID)).toBe(KEY);
    expect(projectLabel("github.com", "o", "r")).toBe("github.com/o/r");
    expect(isProjectKey(KEY)).toBe(true);
    expect(isProjectKey("o/r")).toBe(false);
    expect(isLegacyProject("o/r")).toBe(true);
    expect(isLegacyProject(KEY)).toBe(false);
    expect(() => assertProjectKey("o/r")).toThrow(/project key/);
    expect(() => githubProjectKey("github.com", "bad id/x")).toThrow("not a repository node ID");
  });

  it("a cli_user that is no user ID is refused with a forge-neutral example", () => {
    expect(() => cliUserConfig({ cli_user: "alice" })).toThrow("(<provider>:<id>, e.g. local:<name>)");
  });

  it("the web host comes from the API base URL (github.com, or a GHES host)", () => {
    expect(webHost("https://api.github.com")).toBe("github.com");
    expect(webHost("https://ghe.example.com/api/v3")).toBe("ghe.example.com");
  });
});

describe("GitHubClient.repoIdentity", () => {
  const credentials = { token: async () => ({ reveal: () => "t" }) as unknown as Secret };

  it("returns the node ID and the path GitHub reports now (a renamed repo's new path)", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ node_id: NODE_ID, full_name: "new-owner/new-name" }), { status: 200 });
    });
    const id = await new GitHubClient(credentials).repoIdentity({ owner: "o", name: "r" });
    expect(urls).toEqual(["https://api.github.com/repos/o/r"]);
    expect(id).toEqual({ node_id: NODE_ID, owner: "new-owner", name: "new-name", host: "github.com" });
  });

  it("throws when GitHub's answer has no node_id", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ full_name: "o/r" }), { status: 200 }));
    await expect(new GitHubClient(credentials).repoIdentity({ owner: "o", name: "r" })).rejects.toThrow(/node_id/);
  });
});
