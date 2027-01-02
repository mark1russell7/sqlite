// A process with no list of its open files, for example in a chroot with no /proc. The probe is for a backup that finds no
// database and tells success, because the absent list looks like an absent file.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./database.ts";
import { copyDatabases, databaseNames, fileKind } from "./folder-copy.ts";
import { copyFolder } from "./folder-files.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readdirSync = (path: string, ...rest: never[]): unknown => {
    if (path === "/dev/fd") throw Object.assign(new Error("ENOENT: no such file or directory, scandir '/dev/fd'"), { code: "ENOENT" });
    return (fs.readdirSync as (...values: unknown[]) => unknown)(path, ...rest);
  };
  return { ...fs, readdirSync };
});

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-no-list-"));
  const db = openDatabase(join(folder, "app.db"));
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  db.close();
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

describe.skipIf(process.platform === "win32")("a process with no list of its open files", () => {
  it("does not read a database as a file that is gone", () => {
    expect(fileKind(join(folder, "app.db"))).toBe("no-read");
    expect(fileKind(join(folder, "missing.db"))).toBe("gone");
    expect(databaseNames(folder)).toEqual(["app.db"]);
  });

  it("copies the database, because SQLite opens it", () => {
    expect(copyDatabases(folder, join(folder, "to"))).toMatchObject([{ name: "app.db", problem: null }]);
    const copy = openDatabase(join(folder, "to", "app.db"));
    expect(copy.prepare("SELECT x FROM t").all()).toEqual([{ x: 1 }]);
    copy.close();
  });

  it("gives the copy of a different file a problem that names the list", () => {
    writeFileSync(join(folder, "note.txt"), "text");
    const { files } = copyFolder(folder, join(folder, "to"));
    const note = files.find(({ name }) => name === "note.txt");
    expect(JSON.stringify(note)).toContain("/dev/fd");
  });
});
