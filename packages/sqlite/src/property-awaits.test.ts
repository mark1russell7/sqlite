import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

// With fast-check 5, `fc.assert` gives a promise. A test that does not wait for it passes before its property fails.
// This gate reads the source of the tests. Each call that gives such a promise must reach the test function.

/** The count of these calls in this package. A change that adds a property can raise it. */
const FLOOR = 14;

interface Node {
  readonly type: string;
  readonly start: number;
  readonly [field: string]: unknown;
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Partial<Node>).type === "string";
const nodeOf = (value: unknown): Node | undefined => (isNode(value) ? value : undefined);

/** The functions of fast-check and of the test kit that give a promise. */
const PROMISES = /^fc\.(?:assert|sample|statistics|asyncModelRun|scheduledModelRun)$|(?:^|\.)(?:runModel|checkRelations)(?:Async)?$/;
/** The functions that wait for the promise of their callback. */
const RUNNERS = /^(?:it|test|beforeAll|beforeEach|afterAll|afterEach)(?:\.|$)/;
/** This function gives the name of a called function, for example `fc.assert` or `it.each`. */
function nameOf(callee: Node | undefined): string {
  if (callee?.type === "Identifier") return String(callee["name"]);
  if (callee?.type === "MemberExpression") return `${nameOf(nodeOf(callee["object"]))}.${nameOf(nodeOf(callee["property"]))}`;
  return callee?.type === "CallExpression" ? nameOf(nodeOf(callee["callee"])) : "";
}

/** This function gives the count of the calls that give a promise, and the place of each call with no wait. */
function propertyCalls(sources: Readonly<Record<string, string>>): { readonly count: number; readonly lost: readonly string[] } {
  const parents = new Map<Node, Node>();
  const calls: { readonly node: Node; readonly name: string; readonly place: string }[] = [];
  const lost: string[] = [];
  for (const [file, source] of Object.entries(sources)) {
    const placeOf = (node: Node): string => `${file}:${String(source.slice(0, node.start).split("\n").length)}`;
    const walk = (value: unknown, parent?: Node): void => {
      if (Array.isArray(value)) for (const each of value) walk(each, parent);
      if (!isNode(value)) return;
      if (parent !== undefined) parents.set(value, parent);
      if (value.type === "CallExpression") calls.push({ node: value, name: nameOf(nodeOf(value["callee"])), place: placeOf(value) });
      // A named import of fast-check, or a new name for a function of the test kit, hides the calls from this gate.
      const hides = value.type === "ImportDeclaration" && nodeOf(value["source"])?.["value"] === "fast-check" && !/^import (?:type |\* as fc )/.test(source.slice(value.start));
      const renames = value.type === "ImportSpecifier" && PROMISES.test(nameOf(nodeOf(value["imported"]))) && !PROMISES.test(nameOf(nodeOf(value["local"])));
      if (hides || renames) lost.push(`${placeOf(value)} import`);
      for (const field of Object.values(value)) walk(field, value);
    };
    walk(parseAst(source, { lang: file.endsWith("x") ? "tsx" : "ts" }));
  }

  /** The functions with a name that give the promise of a property. Each of their calls gives one too, in each file. */
  const helpers = new Set<string>();

  /** This function follows a promise, or a list of promises, to the test function that waits for it. */
  const reaches = (node: Node, list = false): boolean => {
    const parent = parents.get(node);
    if (parent?.type === "ArrayExpression") return reaches(parent, true);
    if (parent?.type === "CallExpression" && parent["callee"] !== node) {
      const name = nameOf(nodeOf(parent["callee"]));
      if (name === "Promise.all") return reaches(parent);
      if (name !== "expect") return false;
      // `expect(...).rejects.toThrow(...)` gives the promise of its argument.
      let top = parent;
      for (let next = parents.get(top); next?.type === "MemberExpression" || (next?.type === "CallExpression" && next["callee"] === top); next = parents.get(top)) top = next;
      return /^expect\.(?:rejects|resolves)\./.test(nameOf(top)) && reaches(top);
    }
    const waits = parent?.type === "AwaitExpression" || parent?.type === "ReturnStatement" || (parent?.type === "ArrowFunctionExpression" && parent["body"] === node);
    if (list || !waits) return false;
    let holder: Node | undefined = parent;
    while (holder !== undefined && !holder.type.includes("Function")) holder = parents.get(holder);
    // An await at the top level of a module.
    if (holder === undefined) return true;
    const outer = parents.get(holder);
    if (outer?.type !== "CallExpression") {
      const helper = nameOf(nodeOf(holder["id"]) ?? nodeOf(outer?.["id"]));
      if (helper !== "") helpers.add(helper);
      return helper !== "";
    }
    const name = nameOf(nodeOf(outer["callee"]));
    if (RUNNERS.test(name)) return true;
    if (name === "expect") return reaches(holder);
    // A map gives a list of promises. This gate cannot see that a different function waits for its callback.
    return name.endsWith(".map") && reaches(outer, true);
  };

  const done = new Set<Node>();
  for (let before = -1; before < done.size; ) {
    before = done.size;
    for (const { node, name, place } of calls) {
      if (done.has(node) || !(PROMISES.test(name) || helpers.has(name))) continue;
      done.add(node);
      if (!reaches(node)) lost.push(`${place} ${name}`);
    }
  }
  return { count: done.size, lost };
}

describe("the promises of the property tests", () => {
  it("reach the test function in each file of the package", () => {
    const root = join(import.meta.dirname, "..");
    const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !/^(?:\..*|node_modules|build|dist|coverage|reports)$/.test(entry.name));
    const files = folders.flatMap(({ name }) => readdirSync(join(root, name), { recursive: true, encoding: "utf8" }).map((file) => join(name, file))).filter((file) => /\.[cm]?tsx?$/.test(file));
    const { count, lost } = propertyCalls(Object.fromEntries(files.map((file) => [file, readFileSync(join(root, file), "utf8")])));
    expect(lost).toEqual([]);
    expect(count).toBeGreaterThanOrEqual(FLOOR);
  });

  it.each([
    ["a call with no await", 'it("a", async () => { fc.assert(p); });'],
    ["a void call", 'it("a", () => { void runModel(o); });'],
    ["a failure that the test drops", 'it("a", async () => { await fc.assert(p).catch(() => {}); });'],
    ["a call in the callback of forEach", 'it("a", async () => { await xs.forEach(async (x) => { await fc.assert(x); }); });'],
    ["a call in a list with no Promise.all", 'it("a", async () => { await xs.map(async (x) => { await fc.assert(x); }); });'],
    ["a call in the callback of a different function", 'it("a", async () => { await withDb(async () => { await fc.assert(p); }); });'],
    ["a call in describe", 'describe("a", async () => { await fc.assert(p); });'],
    ["a helper with no await", 'const check = async () => { await fc.assert(p); }; it("a", () => { check(); });'],
    ["a rejection with no await", 'it("a", async () => { expect(() => checkRelations(r)).rejects.toThrow(); });'],
    ["a promise that expect does not wait for", 'it("a", async () => { await expect(fc.assert(p)).toBeDefined(); });'],
    ["a named import", 'import { assert } from "fast-check";'],
    ["a default import", 'import fc from "fast-check";'],
    ["a new name for a function of the test kit", 'import { runModel as run } from "@mark1russell7/rigor-testkit/model";'],
    ["a call through the namespace of the test kit", 'it("a", () => { laws.checkRelations(r); });'],
  ])("finds %s", (_, source) => {
    expect(propertyCalls({ "a.ts": source }).lost).toHaveLength(1);
  });

  it("finds a helper of a different file with no await", () => {
    const helper = "export async function laws() { await fc.assert(p); }";
    expect(propertyCalls({ "a.test.ts": 'it("a", () => { laws(); });', "laws.ts": helper }).lost).toEqual(["a.test.ts:1 laws"]);
  });

  it.each([
    ["an await", 'it("a", async () => { for (const p of ps) await fc.assert(p); });'],
    ["a returned call", 'it.each(rows)("a", () => fc.assert(p));'],
    ["a list that the test waits for", 'it("a", async () => { await Promise.all(ps.map((p) => fc.assert(p))); });'],
    ["a helper that the test waits for", 'function check() { return fc.assert(p); } it("a", async () => { await check(); });'],
    ["a rejection that the test waits for", 'it("a", async () => { await expect(() => fc.assert(p)).rejects.toThrow(); await expect(fc.assert(p)).rejects.toThrow(); });'],
    ["a type import", 'import type { Arbitrary } from "fast-check";'],
  ])("accepts %s", (_, source) => {
    expect(propertyCalls({ "a.ts": source }).lost).toEqual([]);
  });
});
