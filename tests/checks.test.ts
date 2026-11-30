import { describe, expect, it } from "vitest";
import { missingToolchain, toolchainMissing } from "../src/core/checks.js";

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

  it("toolchainMissing keeps returning the matched line", () => {
    expect(toolchainMissing("ok\n  sh: gradlew: command not found  \n")).toBe("sh: gradlew: command not found");
  });
});
