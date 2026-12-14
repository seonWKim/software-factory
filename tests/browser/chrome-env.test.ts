// Design 05-browser: Chrome runs with a minimal environment: PATH, HOME and TMPDIR inside the temporary profile, and the
// locale. No other worker environment variable reaches it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chromeEnv } from "../../src/impl/browser/devtools.js";

const WORKER_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/Users/owner", TMPDIR: "/var/folders/x", LANG: "ko_KR.UTF-8",
  GITHUB_TOKEN: "ghp_secret", ANTHROPIC_API_KEY: "sk-ant-secret", AWS_SECRET_ACCESS_KEY: "aws", HTTPS_PROXY: "http://proxy:8080", NODE_OPTIONS: "--inspect",
};

describe("Chrome's environment", () => {
  it("is PATH, HOME and TMPDIR inside the profile, and the locale, nothing else", () => {
    const profile = "/run/dir/.browser-profile-abc";
    const env = chromeEnv(profile, WORKER_ENV);
    expect(env).toEqual({ PATH: WORKER_ENV.PATH, HOME: profile, TMPDIR: join(profile, "tmp"), LANG: "ko_KR.UTF-8" });
    for (const key of ["GITHUB_TOKEN", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "HTTPS_PROXY", "NODE_OPTIONS"]) expect(env, key).not.toHaveProperty(key);
  });

  it("keeps LC_ALL when the worker sets it, and gives a locale when it sets none", () => {
    expect(chromeEnv("/p", { PATH: "/bin", LC_ALL: "C.UTF-8" })).toMatchObject({ LC_ALL: "C.UTF-8", LANG: "en_US.UTF-8" });
    expect(chromeEnv("/p", {})).toMatchObject({ PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" });
  });

  it("is the environment the driver starts Chrome with", () => {
    const src = readFileSync(join("src", "impl", "browser", "devtools.ts"), "utf8");
    expect(src).toMatch(/const env = chromeEnv\(profile_dir\);/);
    expect(src).toMatch(/spawn\(bin, chromeArgs\(profile_dir\), \{[^}]*\benv \}\)/);
    expect(src.match(/\bspawn\(/g)).toHaveLength(1);
  });
});
