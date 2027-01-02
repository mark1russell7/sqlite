// The copy and the check of a folder in the process that has one of its databases open. A plain open and close of the file
// drops the locks of that connection. Then a different process removes the WAL file, and the later commits are lost.
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProcess } from "@mark1russell7/rigor-bench/fresh";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { checkDatabases, copyDatabases, databaseNames } from "./folder-copy.ts";
import { copyFolder } from "./folder-files.ts";
import { withReadDescriptor } from "./read-descriptor.ts";

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-read-descriptor-"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

/** This function starts a process that does one statement on a database and closes it, and gives the count of rows that it sees. */
async function rowsOfOther(path: string, statement: string): Promise<number> {
  const script = `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(path)});
    db.exec(${JSON.stringify(statement)});
    console.log(db.prepare("SELECT count(*) AS n FROM t").get().n);
    db.close();`;
  const exit = await startProcess([process.execPath, "--no-warnings", "--eval", script], { timeoutMs: 30_000, maxBuffer: 2 ** 20 });
  return Number(exit.stdout);
}

describe.skipIf(process.platform === "win32")("a connection of the same process", () => {
  it.each([
    ["databaseNames", (from: string) => databaseNames(from)],
    ["checkDatabases", (from: string) => checkDatabases(from)],
    ["copyDatabases", (from: string, to: string) => copyDatabases(from, to)],
    ["copyFolder", (from: string, to: string) => copyFolder(from, to)],
  ])("keeps its locks in %s, so a different process does not remove its WAL file", { timeout: 60_000 }, async (_, work) => {
    const from = mkdtempSync(join(folder, "from-"));
    const path = join(from, "app.db");
    const db = openDatabase(path, { autocheckpointPages: 0 });
    try {
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES");
      work(from, join(folder, "to"));
      expect(await rowsOfOther(path, "INSERT INTO t DEFAULT VALUES")).toBe(2);
      expect(existsSync(`${path}-wal`)).toBe(true);
      db.exec("INSERT INTO t DEFAULT VALUES");
      expect(await rowsOfOther(path, "SELECT 1")).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe("withReadDescriptor", () => {
  const first = (fd: number): string => {
    const bytes = Buffer.alloc(4);
    readSync(fd, bytes, 0, 4, 0);
    return bytes.toString("latin1");
  };

  it("opens and closes a file that the process does not have open", () => {
    const path = join(folder, "a");
    writeFileSync(path, "text");
    let used = -1;
    expect(withReadDescriptor(path, (fd) => ((used = fd), first(fd)))).toBe("text");
    expect(() => readSync(used, Buffer.alloc(1), 0, 1, 0)).toThrow(/EBADF/);
  });

  it.skipIf(process.platform === "win32")("uses a descriptor for reads, and not a descriptor for writes only", () => {
    const path = join(folder, "a");
    writeFileSync(path, "text");
    const writes = openSync(path, "a");
    expect(withReadDescriptor(path, first)).toBe("text");
    const reads = openSync(path, "r");
    expect(withReadDescriptor(path, (fd) => fd)).toBe(reads);
    // The descriptor stays open
    expect(first(reads)).toBe("text");
    closeSync(reads);
    closeSync(writes);
  });
});
