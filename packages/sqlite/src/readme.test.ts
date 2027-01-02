// The README and the public API. Each test is a probe of one class of bug: an export or an option that no document names,
// or an example with a time that does not sort with the texts of `toISOString()`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as main from "./index.ts";
import * as otel from "./otel.ts";
import * as portable from "./portable.ts";
import * as tables from "./tables.ts";
import * as warning from "./warning.ts";

const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
const has = (name: string): boolean => new RegExp(String.raw`\b${name}\b`).test(readme);

describe("the README", () => {
  it.each(Object.entries({ main, otel, portable, tables, warning }))("names each value of the entry %s", (_entry, module) => {
    expect(Object.keys(module).filter((name) => !has(name))).toEqual([]);
  });

  it("names each option of the source", () => {
    const missing: string[] = [];
    let count = 0;
    for (const file of readdirSync(import.meta.dirname).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
      const source = readFileSync(join(import.meta.dirname, file), "utf8");
      for (const [, type = "", body = ""] of source.matchAll(/^export interface (\w*Options)\b[^{]*\{\n([\s\S]*?)^\}/gmu)) {
        for (const [, option = ""] of body.matchAll(/^ {2}readonly (\w+)\??:/gmu)) {
          count += 1;
          if (!has(option)) missing.push(`${type}.${option}`);
        }
      }
    }
    expect(count).toBeGreaterThan(30);
    expect(missing).toEqual([]);
  });

  it("gives each time with its milliseconds, as toISOString() does", () => {
    expect(readme.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/gu)).toBeNull();
  });
});
