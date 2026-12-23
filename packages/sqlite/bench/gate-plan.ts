/**
 * The timed gates that a pull request needs. The job `changes` of `.github/workflows/gates.yml` starts this script on the
 * merge commit. `gate-walk.ts` holds the rules.
 *
 * - `node packages/sqlite/bench/gate-plan.ts [base] [head]` compares two commits: without them, the merge commit and its
 *   first parent. It writes the output `gates` of the step, and a table with the reason of each gate.
 * - `node packages/sqlite/bench/gate-plan.ts --list` writes the inputs of each gate.
 *
 * The variable `LOCK_READER` names the file of `@mark1russell7/package-id/lockfile`.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inputsOf, planBetween, planTable, type LockReader, type Table } from "./gate-walk.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The gates of this repository. */
export const TABLE: Table = {
  gates: [
    // The two jobs of one workflow: the crash suite and the power-cut test. Each one has its own programs.
    {
      id: "crash",
      workflow: ".github/workflows/crash.yml",
      entries: ["packages/sqlite/crash/crash.test.ts"],
      within: ["packages/sqlite/src/", "packages/sqlite/crash/", "packages/sqlite/vitest.crash.config.ts", "packages/sqlite/package.json"],
    },
    {
      id: "power",
      workflow: ".github/workflows/crash.yml",
      entries: ["packages/sqlite/power/power.test.ts", "packages/sqlite/power/subject/check.mts", "packages/sqlite/power/subject/writer.mts"],
      within: ["packages/sqlite/power/", "packages/sqlite/vitest.power.config.ts", "packages/sqlite/package.json"],
      // The test copies the modules of the folder into its container.
      files: ["packages/sqlite/src/"],
    },
    { id: "trace", workflow: ".github/workflows/trace-cost.yml" },
    { id: "scale", workflow: ".github/workflows/scale.yml" },
    // The run of a pull request shows only that the bench operates. Thus it starts for a change of the bench.
    { id: "compare", workflow: ".github/workflows/compare.yml", within: ["packages/sqlite/compare/"] },
  ],
  plan: [".github/workflows/gates.yml", "packages/sqlite/bench/gate-plan.ts", "packages/sqlite/bench/gate-walk.ts"],
  known: [
    // Text, tests, the site and the other workflows. No gate loads them.
    /\.md$/,
    /\.test\.ts$/,
    /^(?:docs|notes|\.changeset|\.github|packages\/site)\//,
    // The code and the data of the package. The walk and the names in the programs give the gates that read them.
    /^packages\/sqlite\/(?:src|bench|compare|crash|power|scale|test)\//,
    // The settings of the tools. The lock file holds the packages.
    /^(?:packages\/sqlite\/)?(?:package\.json|LICENSE|tsconfig[\w.]*\.json|(?:vitest|tsdown)[\w.]*\.config\.ts|vitest\.(?:crash|power)\.config\.ts)$/,
    /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|renovate\.json|ste\.config\.json|\.gitignore|\.gitattributes|\.dependency-cruiser\.ts)$/,
  ],
  // The two sources start a worker from text. The power test reads each import of the files that it copies.
  opaque: {
    "packages/sqlite/src/background-check.ts": 2,
    "packages/sqlite/src/checkpoint-worker.ts": 1,
    "packages/sqlite/power/power.test.ts": 1,
  },
  // A list of files names test files that no gate starts.
  aside: [/\.test\.ts$/],
};

/** This function starts the script. */
async function main(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<void> {
  if (args.includes("--list")) {
    for (const gate of TABLE.gates) {
      const { files, npm } = inputsOf(ROOT, gate, TABLE);
      const packages = [...npm].map(([folder, names]) => `  packages of ${folder}: ${names.join(" ")}`);
      process.stdout.write(`${[gate.id, ...files.map((file) => `  ${file}`), ...packages].join("\n")}\n`);
    }
    return;
  }
  const { LOCK_READER: file, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = env;
  const reader = file !== undefined && existsSync(file) ? ((await import(pathToFileURL(file).href)) as LockReader) : undefined;
  const git = (...call: readonly string[]): string => execFileSync("git", call, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "pipe"] });
  const plan = planBetween(git, ROOT, TABLE, args[0] ?? "HEAD^1", args[1] ?? "HEAD", reader);
  process.stdout.write(`${planTable(plan)}\n`);
  if (summary) appendFileSync(summary, `${planTable(plan)}\n`);
  if (output) appendFileSync(output, `gates=${[...plan].flatMap(([id, reason]) => (reason === undefined ? [] : [id])).join(" ")}\n`);
}

if (import.meta.main) await main(process.argv.slice(2), process.env);
