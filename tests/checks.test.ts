import { describe, expect, it } from "vitest";
import { missingToolchain, toolchainMissing } from "../src/shared/checks.js";

// The tool a missing-toolchain line is about comes from the pattern that matched it (design 03-risk), never from a
// word elsewhere on the line.

describe("missingToolchain: the line and the tool of the pattern it matched", () => {
  it("a Gradle wrapper that cannot run on a path through a `java` folder is Gradle", () => {
    expect(missingToolchain("sh: 1: backend/src/main/java/../gradlew: Permission denied")).toEqual({ line: "sh: 1: backend/src/main/java/../gradlew: Permission denied", tool: "Gradle" });
    expect(missingToolchain("zsh: command not found: /opt/java/bin/gradle")?.tool).toBe("Gradle");
  });

  it("JAVA_HOME and a missing java or javac are the JDK, even on a gradle path", () => {
    expect(missingToolchain("ERROR: JAVA_HOME is not set and no 'java' command could be found")?.tool).toBe("the JDK");
    expect(missingToolchain("/home/gradle/bin/sh: javac: not found")?.tool).toBe("the JDK");
    expect(missingToolchain("sh: command not found: /usr/gradle/java")?.tool).toBe("the JDK");
  });

  it("a Node line is the Node tools, though it holds the words gradle and java", () => {
    expect(missingToolchain("Error: Cannot find module '/w/gradle-java/node_modules/typescript/bin/tsc'")?.tool).toBe("the Node tools");
    expect(missingToolchain("Error: spawnSync /java/gradle/node_modules/.bin/tsc ENOENT")?.tool).toBe("the Node tools");
  });

  it("a gradle or java word outside a toolchain pattern names no tool", () => {
    expect(missingToolchain("error: file Main.java: not found in sources\n> Task :gradle failed")).toBeNull();
    expect(toolchainMissing("error: file Main.java: not found in sources")).toBeNull();
  });

  it("a JAVA_HOME pointing at an invalid directory, or no matching Gradle toolchain, is the JDK", () => {
    expect(missingToolchain("ERROR: JAVA_HOME is set to an invalid directory: /usr/lib/jvm/missing")).toEqual({
      line: "ERROR: JAVA_HOME is set to an invalid directory: /usr/lib/jvm/missing",
      tool: "the JDK",
    });
    expect(missingToolchain("> No matching toolchains found for requested specification: {languageVersion=21}")?.tool).toBe("the JDK");
  });

  it("a JDK too old for the build is the JDK; a port in use is the port", () => {
    expect(missingToolchain("Exception: java.lang.UnsupportedClassVersionError: Foo has been compiled by a more recent version")?.tool).toBe("the JDK");
    expect(missingToolchain("Main.java:1: error: invalid source release: 21")?.tool).toBe("the JDK");
    expect(missingToolchain("Error: listen EADDRINUSE: address already in use :::3000")?.tool).toBe("the port");
  });

  it("an assertion failure is not a toolchain problem", () => {
    expect(missingToolchain("AssertionError: expected 1 to be 2")).toBeNull();
  });

  it("npm not found is the Node tools", () => {
    expect(missingToolchain("sh: 1: npm: not found")?.tool).toBe("the Node tools");
    expect(missingToolchain("bash: npm: command not found")?.tool).toBe("the Node tools");
  });

  it("a Gradle wrapper that cannot download its distribution is Gradle", () => {
    expect(missingToolchain("Exception in thread \"main\" java.lang.RuntimeException: Could not install Gradle distribution from 'https://services.gradle.org/distributions/gradle-8.5-bin.zip'.")?.tool).toBe("Gradle");
    expect(missingToolchain("Caused by: java.net.UnknownHostException: services.gradle.org")?.tool).toBe("Gradle");
  });

  it("a code failure is still no toolchain problem", () => {
    expect(missingToolchain("sh: Main.java: not found")).toBeNull();
    expect(missingToolchain("AssertionError: expected 1 to be 2\n  at Main.test(Main.java:12)")).toBeNull();
    expect(missingToolchain("java.net.UnknownHostException: api.example.com")).toBeNull();
    expect(missingToolchain("error: cannot find symbol npm_config\n  symbol: variable npmClient")).toBeNull();
  });

  it("toolchainMissing keeps returning the matched line", () => {
    expect(toolchainMissing("ok\n  sh: gradlew: command not found  \n")).toBe("sh: gradlew: command not found");
  });
});
