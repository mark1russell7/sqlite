import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { childLine, startProcess } from "@mark1russell7/rigor-bench/fresh";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Case, CASES } from "./shared.ts";
import { armOps, type Place } from "./stores.ts";

const ARM = fileURLToPath(new URL("./arm.ts", import.meta.url));
// Node.js 22 strips the types of TypeScript only with this flag
const NODE_FLAGS = Number(process.versions.node.split(".")[0]) >= 23 ? [] : ["--experimental-strip-types"];
const EVENTS = 100;
let place: Place;

beforeAll(async () => {
  place = { arm: "sqlite", dir: mkdtempSync(join(tmpdir(), "sqlite-compare-")), events: EVENTS };
  await armOps(place).build();
});
afterAll(() => rmSync(place.dir, { recursive: true, force: true, maxRetries: 5 }));

/** This function starts the child of a case, and gives its exit. */
async function child(name: string): ReturnType<typeof startProcess> {
  const args = ["--arm", place.arm, "--dir", place.dir, "--events", String(EVENTS), "--writes", "3", "--writers", "2", "--writer-writes", "2", "--history-queries", "2"];
  return await startProcess([process.execPath, ...NODE_FLAGS, "--disable-warning=ExperimentalWarning", ARM, ...args, "--case", name], { timeoutMs: 60_000, maxBuffer: 2 ** 20 });
}

describe("the child of the comparison", () => {
  const wanted: Readonly<Record<Case, object>> = {
    write: { errors: 0, starts: 0 },
    concurrent: { writers: 2, writes: 4, errors: 0 },
    history: {},
    backup: {},
  };

  it.each(CASES)("times the case %s two times on one store, and gives its facts", async (name) => {
    // The children of all rounds use one store, so the second child must not write an id of the first child
    for (let round = 0; round < 2; round++) {
      const line = childLine((await child(name)).stdout);
      expect(line.skipped).toBeUndefined();
      expect(line.ms).toBeGreaterThan(0);
      expect(line).toMatchObject({ extra: wanted[name] });
    }
  }, 120_000);

  it("stops with an error for a case that it does not know", async () => {
    const exit = await child("read");
    expect(exit.stderr).toContain("The child needs --arm, --dir and --case");
  }, 60_000);
});
