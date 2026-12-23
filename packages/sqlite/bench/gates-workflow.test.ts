import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TABLE } from "./gate-plan.ts";

const FOLDER = fileURLToPath(new URL("../../../.github/workflows/", import.meta.url));
const IDS = TABLE.gates.map(({ id }) => id);
const FILES = [...new Set(TABLE.gates.map(({ workflow }) => workflow.replace(/^.*\//u, "")))];
/** The job of `gates.yml` for each workflow file. The gates `crash` and `power` are two inputs of one job. */
const JOBS = { "crash.yml": "crash", "trace-cost.yml": "trace", "scale.yml": "scale", "compare.yml": "compare" };

const read = (name: string): string => readFileSync(`${FOLDER}${name}`, "utf8").replaceAll("\r\n", "\n");

/** This function gives the text of one job of a workflow. */
function job(id: string, name = "gates.yml"): string {
  return new RegExp(`^  ${id}:\\n(?:(?: {3}.*)?\\n)*`, "mu").exec(read(name))?.[0] ?? "";
}

/** This function gives the jobs that a job of `gates.yml` waits for. */
function needs(id: string): string[] {
  return (/needs: \[(.*)\]/u.exec(job(id))?.[1]?.split(", ") ?? []).sort();
}

const has = (id: string): string => `contains(needs.changes.outputs.gates, '${id}')`;

describe("gates.yml", () => {
  it("calls the workflow of each gate of the plan, and no other", () => {
    const called = [...read("gates.yml").matchAll(/uses: \.\/\.github\/workflows\/([\w-]+\.yml)/gu)].map((match) => match[1]);
    expect(called.sort()).toEqual([...FILES].sort());
    expect(Object.keys(JOBS).sort()).toEqual([...FILES].sort());
    for (const [name, id] of Object.entries(JOBS)) expect(job(id)).toContain(`uses: ./.github/workflows/${name}\n`);
  });

  it("starts each gate from its own id", () => {
    for (const id of ["trace", "scale", "compare"]) expect(job(id)).toContain(`    needs: changes\n    if: ${has(id)}\n`);
    expect(job("crash")).toContain(`    if: ${has("crash")} || ${has("power")}\n`);
    expect(job("crash")).toContain(`suite: \${{ ${has("crash")} }}\n      power: \${{ ${has("power")} }}\n`);
    expect(job("crash", "crash.yml")).toContain("if: ${{ github.event_name != 'pull_request' || inputs.suite }}");
    expect(job("power", "crash.yml")).toContain("if: ${{ github.event_name != 'pull_request' || inputs.power }}");
  });

  it("finds an id in the output only for its own gate, because no id is a part of another id", () => {
    for (const id of IDS) expect(IDS.filter((other) => other.includes(id))).toEqual([id]);
  });

  it("starts nothing on a draft, and a draft has no check with a required name", () => {
    expect(read("gates.yml")).toContain("types: [opened, synchronize, reopened, ready_for_review]");
    expect(job("changes")).toContain("if: ${{ !github.event.pull_request.draft }}");
    for (const [id, name] of [["scale-ok", "Scale OK"], ["compare-ok", "Compare OK"]] as const) {
      expect(job(id)).toContain("if: ${{ !cancelled() && !github.event.pull_request.draft }}");
      expect(job(id)).toMatch(new RegExp(`name: \\$\\{\\{ github\\.event\\.pull_request\\.draft && '[^']+' \\|\\| '${name}' \\}\\}`, "u"));
    }
  });

  it("holds the required checks until the gates end, and Scale OK judges each gate that has no required check", () => {
    expect(needs("scale-ok")).toEqual(["changes", ...Object.values(JOBS)].sort());
    expect(needs("compare-ok")).toEqual(["changes", "compare"]);
    for (const id of ["scale", "trace", "crash"]) expect(job("scale-ok")).toContain(`"${id}": \${{ toJSON(needs.${id}) }}}`);
    expect(job("compare-ok")).toContain('"compare": ${{ toJSON(needs.compare) }}}');
  });

  it("is the only workflow that starts these gates on a pull request, and each gate has its own concurrency group", () => {
    for (const name of FILES) {
      expect(read(name)).toMatch(/^ {2}workflow_call:/mu);
      expect(read(name)).not.toMatch(/^ {2}pull_request:/mu);
      // In a called workflow, github.workflow is the name of the caller, thus two gates with it cancel each other.
      expect(read(name)).toContain(`\n  group: ${name.replace(".yml", "")}-\${{ `);
      const callers = readdirSync(FOLDER).filter((other) => read(other).includes(`uses: ./.github/workflows/${name}`));
      expect(callers).toEqual(["gates.yml"]);
    }
  });
});
