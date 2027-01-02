// The order of the steps of a snapshot and of a quarantine on the file system. Each test is a probe of one class of bug: a
// rename before the sync, a file with too many rights, and a main file with no WAL file after a move that fails.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quarantine, snapshot } from "./recovery.ts";

const probe = vi.hoisted(() => ({
  calls: [] as string[],
  /** This function tells if a rename fails. */
  refuse: (_from: string, _to: string): boolean => false,
}));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const names = new Map<number, string>();
  return {
    ...fs,
    openSync: (path: string, flags: string, mode?: number) => {
      const fd = fs.openSync(path, flags, mode);
      names.set(fd, path);
      return fd;
    },
    fsyncSync: (fd: number) => {
      probe.calls.push(`sync ${names.get(fd) ?? "?"}`);
      fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      if (probe.refuse(from, to)) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      probe.calls.push(`rename ${from} ${to}`);
      fs.renameSync(from, to);
    },
  };
});

const POSIX = process.platform !== "win32";
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-steps-"));
  probe.calls.length = 0;
  probe.refuse = () => false;
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("the steps of a snapshot", () => {
  it.runIf(POSIX)("syncs the copy before its rename, and the folder after it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (x)");
    const path = join(folder, "copy.db");
    snapshot(db, path);
    db.close();
    expect(probe.calls).toHaveLength(3);
    const [first, second, third] = probe.calls;
    const temporary = String(first).slice("sync ".length);
    expect(temporary).toMatch(/\.tmp$/);
    expect(second).toBe(`rename ${temporary} ${path}`);
    expect(third).toBe(`sync ${folder}`);
  });

  it.runIf(POSIX)("writes a copy with a read-only mode, and the copy has that mode", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (7)");
    for (const mode of [0o400, 0o440, 0o600]) {
      const path = join(folder, `copy-${String(mode)}.db`);
      snapshot(db, path, { mode });
      expect(statSync(path).mode & 0o777 & ~mode).toBe(0);
      expect(statSync(path).mode & 0o600).toBe(mode & 0o600);
      const copy = new DatabaseSync(path, { readOnly: true });
      expect(copy.prepare("SELECT x FROM t").get()).toEqual({ x: 7 });
      copy.close();
    }
    db.close();
  });
});

describe("the steps of a quarantine", () => {
  const file = (): string => join(folder, "log.db");
  const write = (): void => {
    for (const end of ["", "-wal", "-shm"]) writeFileSync(file() + end, `bytes${end}`);
  };

  it("moves the WAL file back when the move of the main file fails, and leaves no folder", () => {
    write();
    probe.refuse = (from) => from === file();
    expect(() => quarantine(file())).toThrow("EIO");
    expect(readdirSync(folder).sort()).toEqual(["log.db", "log.db-shm", "log.db-wal"]);
    expect(readFileSync(`${file()}-wal`, "utf8")).toBe("bytes-wal");
    // The last file that moved goes back first
    expect(probe.calls.filter((call) => call.startsWith("rename")).slice(-2).map((call) => basename(call))).toEqual(["log.db-shm", "log.db-wal"]);
  });

  it("names the folder of a file that does not go back", () => {
    write();
    probe.refuse = (from, to) => from === file() || to === `${file()}-wal`;
    let message = "";
    try {
      quarantine(file(), { now: new Date("2026-11-16T12:00:00Z") });
    } catch (error) {
      message = (error as Error).message;
      expect((error as Error).cause).toMatchObject({ code: "EIO" });
    }
    const broken = join(folder, "log.db.broken-20261116T120000Z");
    expect(message).toContain(`log.db-wal is now in ${broken}`);
    expect(existsSync(join(broken, "log.db-wal"))).toBe(true);
    expect(existsSync(`${file()}-shm`)).toBe(true);
  });
});
