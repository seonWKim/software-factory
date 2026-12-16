// One rerun of failing test files in a merge-check run: the failing Gradle test tests (fake sandbox).

import { describe, expect, it } from "vitest";
import { renderMergeCheckFailure } from "../src/worker/support.js";
import { rerunRun } from "./helpers/merge-check-rerun.js";

describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
  // Gradle names a failed test `<class> > <method> FAILED`: the red result names it, and the rerun filters on its class.
  describe("a failing Gradle test", () => {
    const GRADLE = "> Task :test FAILED\n\ncom.example.CartTest > addsItem() FAILED\n    org.opentest4j.AssertionFailedError at CartTest.java:21\n"
      + "com.example.CartTest > removesItem() FAILED\nAppTest > greets() FAILED\n\nBUILD FAILED in 4s\n";
    const checks = [["./gradlew", "test"], ["npm", "run", "lint"]];
    const rerun = "./gradlew test --tests com.example.CartTest --tests AppTest";

    it("a failing rerun is red with why checks and failing_tests naming the tests", async () => {
      const r = await rerunRun({ "./gradlew test": [{ exit: 1, out: GRADLE }], [rerun]: [{ exit: 1, out: GRADLE }] }, { checks });
      expect(r.commands).toEqual(["npm ci", "./gradlew test", rerun]);
      expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "./gradlew test", how: "exited 1" } });
      expect(r.data.failing_tests).toEqual(["com.example.CartTest > addsItem()", "com.example.CartTest > removesItem()", "AppTest > greets()"]);
      // The implement loop the red result starts (merge_check_failed) lists the same names in its prompt.
      const prompt = renderMergeCheckFailure({ failing_tests: JSON.stringify(r.data.failing_tests), command: "./gradlew test", how: "exited 1" });
      expect(prompt).toContain("- com.example.CartTest > addsItem()\n- com.example.CartTest > removesItem()\n- AppTest > greets()");
    });

    it("a passing rerun of only its classes goes green and lists the tests as flaky", async () => {
      const r = await rerunRun({ "./gradlew test": [{ exit: 1, out: GRADLE }] }, { checks });
      expect(r.commands).toEqual(["npm ci", "./gradlew test", rerun, "npm run lint"]);
      expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
      expect(r.data.flaky_tests).toEqual(["com.example.CartTest > addsItem()", "com.example.CartTest > removesItem()", "AppTest > greets()"]);
    });
  });
});
