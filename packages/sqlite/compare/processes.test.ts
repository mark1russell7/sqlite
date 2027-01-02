// The processes of the store comparison. Each test is a probe of one class of bug: a wait for a child that a signal ended,
// a server that stays after an error, a lock with two holders, or a time of a run that is the time of one writer.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { untilAcks } from "./crash.ts";
import { breakerOf, freeLock, takeLock } from "./lock.ts";
import { wallOf } from "./shared.ts";
import { withStops } from "./stops.ts";
import { armOps, freePort, type Place, startMongo } from "./stores.ts";
import { startWriter } from "./writers.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-processes-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

describe("a child that a signal ended", () => {
  it("ends the wait for the acknowledgements of a writer at once", async () => {
    const child = { exitCode: null, signalCode: "SIGKILL" } as const;
    await expect(untilAcks({ child, acks: ["a"] }, 2, 300)).rejects.toThrow("The writer stopped after 1 writes, before 2.");
  });

  it.runIf(process.platform !== "win32")("ends the start of mongod", { timeout: 30_000 }, async () => {
    writeFileSync(join(folder, "mongod"), "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
    await expect(startMongo(folder, join(folder, "data"), await freePort())).rejects.toThrow("mongod stopped at its start with SIGKILL");
  });

  it("ends the start of mongod when the program is not there", { timeout: 30_000 }, async () => {
    await expect(startMongo(folder, join(folder, "data"), await freePort())).rejects.toThrow("ENOENT");
  });
});

describe("the writers of the case concurrent", () => {
  it("counts the time from the first write of the first writer to the last write of the last writer", () => {
    expect(wallOf([{ startedAt: 1000, endedAt: 1500 }, { startedAt: 1400, endedAt: 1900 }])).toBe(900);
  });

  it("wait with an open store for the start of all writers", { timeout: 60_000 }, async () => {
    const place: Place = { arm: "sqlite", dir: folder, events: 100 };
    await armOps(place).build();
    const writer = startWriter(place, { writer: 1, writes: 2, run: "b", barrier: true });
    await writer.ready;
    const released = performance.timeOrigin + performance.now();
    writer.go();
    const result = await writer.done;
    expect(writer.acks).toHaveLength(2);
    expect(result?.startedAt).toBeGreaterThanOrEqual(released - 5);
    expect(result?.endedAt).toBeGreaterThan(result?.startedAt ?? Number.NaN);
  });

  it("tell the cause when a writer stops before its barrier", { timeout: 60_000 }, async () => {
    const writer = startWriter({ arm: "sqlite", dir: join(folder, "missing"), events: 100 }, { writer: 1, writes: 1, run: "b", barrier: true });
    writer.done.catch(() => undefined);
    await expect(writer.ready).rejects.toThrow("stopped before its first write");
  });
});

describe("the push lock of the arm git", () => {
  const gone = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

  it("has the process id of its holder from its start, and goes away with no other file", () => {
    const lock = join(folder, "push.lock");
    takeLock(lock);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(() => takeLock(lock, 30)).toThrow("stayed taken for 30 ms");
    freeLock(lock);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("goes from a dead holder to the next writer", () => {
    const lock = join(folder, "push.lock");
    writeFileSync(lock, String(gone()));
    takeLock(lock, 1000);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(existsSync(breakerOf(lock))).toBe(false);
  });

  it("goes to the next writer when the remover of the dead lock is dead too", () => {
    const lock = join(folder, "push.lock");
    writeFileSync(lock, String(gone()));
    writeFileSync(breakerOf(lock), String(gone()));
    takeLock(lock, 1000);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    freeLock(lock);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("does not go to a writer while a different writer removes the dead lock", () => {
    const lock = join(folder, "push.lock");
    writeFileSync(lock, String(gone()));
    writeFileSync(breakerOf(lock), String(process.pid));
    expect(() => takeLock(lock, 30)).toThrow("stayed taken");
  });

  it("has one holder at a time with six writers that find a dead lock", { timeout: 60_000 }, async () => {
    const lock = join(folder, "push.lock");
    const log = join(folder, "log.txt");
    const script = `import { takeLock, freeLock } from ${JSON.stringify(new URL("lock.ts", import.meta.url).href)};
      import { appendFileSync } from "node:fs";
      for (let k = 0; k < 15; k++) {
        takeLock(${JSON.stringify(lock)}, 30000);
        appendFileSync(${JSON.stringify(log)}, "in\\n");
        appendFileSync(${JSON.stringify(log)}, "out\\n");
        // At its last turn, the writer goes away with the lock, as after a stop
        if (k === 14) process.exit(0);
        freeLock(${JSON.stringify(lock)});
      }`;
    const file = join(folder, "writer.mts");
    writeFileSync(file, script);
    const flags = Number(process.versions.node.split(".")[0]) >= 23 ? [] : ["--experimental-strip-types"];
    const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => spawn(process.execPath, [...flags, file], { stdio: "ignore" }).once("close", resolve))));
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    expect(readFileSync(log, "utf8")).toBe("in\nout\n".repeat(6 * 15));
  });
});

describe("the arm git", () => {
  it("syncs each object and each reference, in the clone and in the remote, and its record tells it", { timeout: 60_000 }, async () => {
    const ops = armOps({ arm: "git", dir: folder, events: 100 });
    expect(await ops.build()).toMatch(/^git version .*, core\.fsync all$/);
    for (const repository of ["work", "remote.git"]) {
      expect(spawnSync("git", ["-C", join(folder, repository), "config", "--local", "core.fsync"], { encoding: "utf8" }).stdout.trim()).toBe("all");
    }
  });
});

describe("withStops", () => {
  it("does each stop and the clean after a stop that fails, and throws the error", async () => {
    const done = vi.fn<(name: string) => void>();
    const clean = vi.fn<() => void>();
    const work = withStops(async (stops) => {
      stops.push(async () => Promise.reject(new Error("no answer")), async () => done("second"));
      return "the record";
    }, clean);
    await expect(work).rejects.toThrow("no answer");
    expect(done).toHaveBeenCalledWith("second");
    expect(clean).toHaveBeenCalledTimes(1);
  });

  it("keeps the error of the work as the cause when a stop fails too", async () => {
    const first = new Error("the measure failed");
    const failed = await withStops(
      async (stops) => {
        stops.push(async () => Promise.reject(new Error("no answer")));
        throw first;
      },
      () => undefined,
    ).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(AggregateError);
    expect((failed as AggregateError).cause).toBe(first);
    expect((failed as AggregateError).errors).toHaveLength(2);
  });

  it("gives the value of the work when each stop is good", async () => {
    await expect(withStops(async () => 7, () => undefined)).resolves.toBe(7);
  });
});
