import { describe, expect, it } from "vitest";
import { failingTestFiles, withTestFiles } from "../src/shared/checks.js";

describe("the base rerun's command", () => {
  it("takes the failing test files from vitest's FAIL lines, each once, in order", () => {
    const out = " FAIL  tests/b.test.ts > one\n FAIL  tests/a.test.ts > two\n FAIL  tests/b.test.ts > three\n Test Files  2 failed (9)\n";
    expect(failingTestFiles(out)).toEqual(["tests/b.test.ts", "tests/a.test.ts"]);
    expect(failingTestFiles("src/a.ts(1,7): error TS2322")).toEqual([]);
  });

  it("puts the files after `--` for npm, and as they are for a command with `--` or another runner", () => {
    expect(withTestFiles(["npm", "test"], ["tests/a.test.ts"])).toEqual(["npm", "test", "--", "tests/a.test.ts"]);
    expect(withTestFiles(["npm", "run", "t", "--", "--bail"], ["tests/a.test.ts"])).toEqual(["npm", "run", "t", "--", "--bail", "tests/a.test.ts"]);
    expect(withTestFiles(["vitest", "run"], ["tests/a.test.ts"])).toEqual(["vitest", "run", "tests/a.test.ts"]);
    expect(withTestFiles(["pytest", "-q"], ["tests/test_a.py"])).toEqual(["pytest", "-q", "tests/test_a.py"]);
    expect(withTestFiles({ dir: "web", argv: ["npm", "test"] }, ["src/a.test.ts"])).toEqual({ dir: "web", argv: ["npm", "test", "--", "src/a.test.ts"] });
  });

  it("gives a Gradle command each file as a `--tests \"*.<BaseName>\"` filter, never the raw path", () => {
    const java = "src/test/java/com/acme/FooTest.java";
    expect(withTestFiles(["./gradlew", "--offline", "test"], [java])).toEqual(["./gradlew", "--offline", "test", "--tests", "*.FooTest"]);
    expect(withTestFiles(["gradle", "test"], [java, "src/test/kotlin/BarSpec.kt"])).toEqual(["gradle", "test", "--tests", "*.FooTest", "--tests", "*.BarSpec"]);
    expect(withTestFiles({ dir: "backend", argv: ["./gradlew", "--offline", "test"] }, [java])).toEqual({
      dir: "backend", argv: ["./gradlew", "--offline", "test", "--tests", "*.FooTest"],
    });
    expect(withTestFiles(["./gradlew", "test"], [java])).not.toContain(java);
  });

  it("filters a Gradle command on the test classes with one --tests each", () => {
    expect(withTestFiles(["./gradlew", "test"], ["com.x.ATest", "BTest"])).toEqual(["./gradlew", "test", "--tests", "com.x.ATest", "--tests", "BTest"]);
    expect(withTestFiles(["gradle", "test"], ["ATest"])).toEqual(["gradle", "test", "--tests", "ATest"]);
    expect(withTestFiles({ dir: "backend", argv: ["backend/gradlew.bat", "check"] }, ["ATest"])).toEqual({ dir: "backend", argv: ["backend/gradlew.bat", "check", "--tests", "ATest"] });
  });
});
