import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

// With fast-check 5, `fc.assert` gives a promise. A test that does not wait for it passes before its property fails.
// This gate reads the source of the tests. Each call that gives such a promise must reach the test function.

interface Node {
  readonly type: string;
  readonly start: number;
  readonly [field: string]: unknown;
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Partial<Node>).type === "string";
const nodeOf = (value: unknown): Node | undefined => (isNode(value) ? value : undefined);

/** The functions of fast-check and of the test kit that give the promise of a property. */
const PROMISES = /^(?:fc\.(?:assert|sample|statistics)|runModel|runModelAsync|checkRelations)$/;
/** The functions that wait for the promise of their callback. */
const RUNNERS = /^(?:it|test|beforeAll|beforeEach|afterAll|afterEach)(?:\.|$)/;

/** This function gives the name of a called function, for example `fc.assert` or `it.each`. */
function nameOf(callee: Node | undefined): string {
  if (callee?.type === "Identifier") return String(callee["name"]);
  if (callee?.type === "MemberExpression") return `${nameOf(nodeOf(callee["object"]))}.${nameOf(nodeOf(callee["property"]))}`;
  return callee?.type === "CallExpression" ? nameOf(nodeOf(callee["callee"])) : "";
}

/** This function gives the count of the calls that give a promise of a property, and the lines of the calls with no wait. */
function propertyCalls(source: string): { readonly count: number; readonly lost: readonly string[] } {
  const parents = new Map<Node, Node>();
  const calls: Node[] = [];
  const lost: string[] = [];
  const lose = (node: Node, why: string): void => void lost.push(`${String(source.slice(0, node.start).split("\n").length)}: ${why}`);
  const walk = (value: unknown, parent?: Node): void => {
    if (Array.isArray(value)) for (const each of value) walk(each, parent);
    if (!isNode(value)) return;
    if (parent !== undefined) parents.set(value, parent);
    if (value.type === "CallExpression") calls.push(value);
    // A named import hides a call from this gate.
    if (value.type === "ImportDeclaration" && nodeOf(value["source"])?.["value"] === "fast-check" && !/^import (?:type )?\* as fc /.test(source.slice(value.start))) lose(value, "import * as fc");
    for (const field of Object.values(value)) walk(field, value);
  };
  walk(parseAst(source, { lang: "ts" }));

  /** This function follows a promise to the test function that waits for it. */
  const reaches = (node: Node, helpers: Set<string>): boolean => {
    let at = node;
    let parent = parents.get(at);
    // `expect(...).rejects.toThrow(...)` gives the promise of its argument.
    while (parent?.type === "MemberExpression" || (parent?.type === "CallExpression" && parent["callee"] === at)) [at, parent] = [parent, parents.get(parent)];
    if (parent?.type !== "AwaitExpression" && parent?.type !== "ReturnStatement" && !(parent?.type === "ArrowFunctionExpression" && parent["body"] === at)) return false;
    while (parent !== undefined && !parent.type.includes("Function")) parent = parents.get(parent);
    // An await at the top level of a module.
    if (parent === undefined) return true;
    const holder = parents.get(parent);
    if (holder?.type === "CallExpression") {
      const name = nameOf(nodeOf(holder["callee"]));
      return RUNNERS.test(name) || (!name.endsWith(".forEach") && reaches(holder, helpers));
    }
    // A helper with a name: each of its calls also gives the promise.
    const helper = nameOf(nodeOf(parent["id"]) ?? nodeOf(holder?.["id"]));
    if (helper !== "") helpers.add(helper);
    return helper !== "";
  };

  const helpers = new Set<string>();
  const done = new Set<Node>();
  for (let before = -1; before < done.size; ) {
    before = done.size;
    for (const call of calls) {
      const name = nameOf(nodeOf(call["callee"]));
      if (done.has(call) || !(PROMISES.test(name) || helpers.has(name))) continue;
      done.add(call);
      if (!reaches(call, helpers)) lose(call, name);
    }
  }
  return { count: done.size, lost };
}

describe("the promises of the property tests", () => {
  it("reach the test function in each file", () => {
    const folder = import.meta.dirname;
    const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
    const reads = files.map((name) => ({ name, ...propertyCalls(readFileSync(join(folder, name), "utf8")) }));
    expect(reads.flatMap(({ name, lost }) => lost.map((each) => `${name}:${each}`))).toEqual([]);
    // A gate that finds no call examines nothing.
    expect(reads.reduce((sum, { count }) => sum + count, 0)).toBeGreaterThan(0);
  });

  it.each([
    ["a call with no await", 'it("a", async () => { fc.assert(p); });'],
    ["a void call", 'it("a", () => { void runModel(o); });'],
    ["a call in the callback of forEach", 'it("a", async () => { await xs.forEach(async (x) => { await fc.assert(x); }); });'],
    ["a call in a callback whose result is lost", 'it("a", async () => { withDb(async () => { await fc.assert(p); }); });'],
    ["a call in describe", 'describe("a", async () => { await fc.assert(p); });'],
    ["a helper with no await", 'const check = async () => { await fc.assert(p); }; it("a", () => { check(); });'],
    ["a rejection with no await", 'it("a", async () => { expect(() => checkRelations(r)).rejects.toThrow(); });'],
    ["a named import", 'import { assert } from "fast-check";'],
  ])("finds %s", (_, source) => {
    expect(propertyCalls(source).lost).toHaveLength(1);
  });

  it.each([
    ["an await", 'it("a", async () => { for (const p of ps) await fc.assert(p); });'],
    ["a returned call", 'it.each(rows)("a", () => fc.assert(p));'],
    ["a callback that the test waits for", 'it("a", async () => { await withDb(async () => { await fc.assert(p); }); });'],
    ["a helper that the test waits for", 'function check() { return fc.assert(p); } it("a", async () => { await check(); });'],
    ["a rejection that the test waits for", 'it("a", async () => { await expect(() => fc.assert(p)).rejects.toThrow(); });'],
  ])("accepts %s", (_, source) => {
    expect(propertyCalls(source)).toMatchObject({ lost: [] });
  });
});
