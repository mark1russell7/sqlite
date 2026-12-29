import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TABLE } from "./gate-plan.ts";
import { inputsOfEach, planOf, type Inputs } from "./gate-walk.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HOME = "packages/sqlite/";
const IDS = TABLE.gates.map(({ id }) => id);
const inputs = inputsOfEach(ROOT, TABLE);

/** This function gives the gates that a change starts. */
function started(changed: readonly string[], lock: (npm: Inputs["npm"]) => string | undefined = () => undefined): string[] {
  return [...planOf(TABLE, inputs, changed, lock)].flatMap(([id, reason]) => (reason === undefined ? [] : [id]));
}

/** This function gives a reader of the lock file that finds a new version of one package. */
function uses(folder: string, name: string): (npm: Inputs["npm"]) => string | undefined {
  return (npm) => (npm.get(folder)?.includes(name) === true ? name : undefined);
}

describe("the gates that a change starts", () => {
  it("come from a walk that does not fail", () => {
    expect(inputs.filter((found) => typeof found === "string")).toEqual([]);
  });

  it.each([
    ["crash", ["crash/crash.test.ts", "crash/writer.ts", "crash/shared.ts", "src/event-log.ts", "src/wasm.ts", "vitest.crash.config.ts", "package.json"]],
    ["power", ["power/power.test.ts", "power/subject/writer.mts", "power/subject/check.mts", "power/subject/protocol.ts", "src/otel.ts", "vitest.power.config.ts", "package.json"]],
    ["trace", ["bench/trace-cost.ts", "bench/trace-cost-child.ts", "bench/checkpoint-cost-child.ts", "bench/trace-cost-gate.ts", "src/trace.ts", "src/otel.ts", "src/database.ts", "src/transaction.ts", "src/checkpoint-worker.ts", "src/checkpoint.ts"]],
    ["scale", ["scale/run.ts", "scale/arm.ts", "scale/growth.ts", "scale/limits.ts", "scale/verdict.ts", "src/event-log.ts", "src/checkpoint-worker.ts"]],
    ["compare", ["compare/run.ts", "compare/arm.ts", "compare/stores.ts", "compare/crash.ts", "compare/writer.ts", "compare/writers.ts"]],
  ])("start %s for its workflow, its programs and their imports", (id, files) => {
    const workflow = TABLE.gates.find((gate) => gate.id === id)?.workflow ?? "";
    expect([workflow, ...files.map((file) => HOME + file)].filter((file) => !started([file]).includes(id))).toEqual([]);
  });

  it("start the power-cut test for each module of the home, because the test copies the folder", () => {
    const modules = readdirSync(`${ROOT}${HOME}src`).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    expect(modules).not.toEqual([]);
    expect(modules.filter((name) => !started([`${HOME}src/${name}`]).includes("power"))).toEqual([]);
  });

  it("are none for a file that no gate loads", () => {
    expect(started(["README.md", "packages/sqlite/CHANGELOG.md", ".changeset/a.md", ".github/workflows/ci.yml", "packages/sqlite/scale/verdict.test.ts", "packages/sqlite/scale/good-runs.json", "packages/site/index.html"])).toEqual([]);
  });

  it("are only the gates that load a file", () => {
    expect(started(["packages/sqlite/scale/growth.ts"])).toEqual(["scale"]);
    expect(started(["packages/sqlite/compare/run.ts"])).toEqual(["compare"]);
    // The power-cut test has the whole folder as an input, with its tests.
    expect(started(["packages/sqlite/src/database.test.ts"])).toEqual(["power"]);
    expect(started(["packages/sqlite/src/event-log.ts"])).toEqual(["crash", "power", "scale"]);
  });

  it("are all gates for a path that the plan does not know, and for a change of the plan", () => {
    for (const path of ["new-folder/new-file.xyz", ".npmrc", ...TABLE.plan]) expect([path, ...started([path])]).toEqual([path, ...IDS]);
  });

  it("are the gates of a package with a new version in the lock file", () => {
    expect(started(["pnpm-lock.yaml"], uses("packages/sqlite", "mongodb"))).toEqual(["compare"]);
    expect(started(["pnpm-lock.yaml"], uses("packages/sqlite", "@mark1russell7/harness"))).toEqual(["power"]);
    expect(started(["pnpm-lock.yaml"], uses(".", "typescript"))).toEqual([]);
  });

  it("names only files of the repository in the table", () => {
    const files = TABLE.gates.flatMap((gate) => [gate.workflow, ...(gate.files ?? []), ...(gate.entries ?? [])]);
    expect(files.filter((file) => !existsSync(`${ROOT}${file}`))).toEqual([]);
  });
});
