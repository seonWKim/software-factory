import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { readLogTail } from "../src/impl/log/console-logger.js";
import { LOCK_STALE_MS, LOG_FILE_LIMIT_BYTES, appendRotating } from "../src/impl/log/log-rotation.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "log-rotation-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const line = (n: number) => `line-${String(n).padStart(3, "0")}\n`; // 9 bytes
const file = () => join(dir, "controller.log");

describe("rotation", () => {
  it("keeps the limit as a fixed 50 MB", () => {
    expect(LOG_FILE_LIMIT_BYTES).toBe(50 * 1024 * 1024);
  });

  it("makes the current file the older one past the limit, replacing the previous older file", () => {
    const clock = new FakeClock();
    for (let i = 0; i < 25; i++) appendRotating(file(), line(i), clock.now().getTime(), 90); // 10 lines per file
    expect(readFileSync(file(), "utf8")).toBe(Array.from({ length: 5 }, (_, k) => line(20 + k)).join(""));
    expect(readFileSync(`${file()}.1`, "utf8")).toBe(Array.from({ length: 10 }, (_, k) => line(10 + k)).join(""));
    expect(existsSync(`${file()}.lock`)).toBe(false);
  });

  it("appends without rotating when the lock is held, then rotates on a later line", () => {
    const clock = new FakeClock();
    for (let i = 0; i < 10; i++) appendRotating(file(), line(i), clock.now().getTime(), 90);
    writeFileSync(`${file()}.lock`, "");
    appendRotating(file(), line(10), clock.now().getTime(), 90);
    expect(existsSync(`${file()}.1`)).toBe(false);
    expect(readFileSync(file(), "utf8")).toContain(line(10));
    // A lock older than 10 s is stale: the next writer removes it, the one after rotates.
    const old = new Date(clock.now().getTime() - LOCK_STALE_MS - 1000);
    utimesSync(`${file()}.lock`, old, old);
    appendRotating(file(), line(11), clock.now().getTime(), 90);
    expect(existsSync(`${file()}.lock`)).toBe(false);
    appendRotating(file(), line(12), clock.now().getTime(), 90);
    expect(existsSync(`${file()}.1`)).toBe(true);
    expect(readFileSync(file(), "utf8")).toBe(line(12));
  });

  it("rotates once and loses no line when two writers reach the limit together", () => {
    const clock = new FakeClock();
    for (let i = 0; i < 10; i++) appendRotating(file(), line(i), clock.now().getTime(), 90);
    // Writer B saw the full file, and A rotated first: B's check under the lock finds a short file.
    appendRotating(file(), line(10), clock.now().getTime(), 90); // A rotates
    appendRotating(file(), line(11), clock.now().getTime(), 90); // B appends to the new file
    const all = readFileSync(`${file()}.1`, "utf8") + readFileSync(file(), "utf8");
    expect(all).toBe(Array.from({ length: 12 }, (_, k) => line(k)).join(""));
  });
});

describe("tail", () => {
  it("fills a short current file from the older one right after a rotation", async () => {
    const clock = new FakeClock();
    for (let i = 0; i < 11; i++) appendRotating(file(), line(i), clock.now().getTime(), 90);
    const tail = await readLogTail(dir, "controller", 45); // 5 lines asked; the older file's cut line start is dropped
    expect(tail?.text.endsWith([8, 9, 10].map(line).join(""))).toBe(true);
    expect(tail?.text).not.toContain(line(5));
    expect(tail?.cut).toBe(true);
  });

  it("answers from the older file alone and null with no file", async () => {
    expect(await readLogTail(dir, "worker", 100)).toBeNull();
    writeFileSync(join(dir, "worker.log.1"), line(1));
    expect(await readLogTail(dir, "worker", 100)).toEqual({ text: line(1), cut: false });
  });
});
