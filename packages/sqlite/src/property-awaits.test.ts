import { join } from "node:path";
import { unawaitedProperties } from "@mark1russell7/rigor-testkit/awaits";
import { expect, it } from "vitest";

/** The count of the calls that run a property in the packages. A change that adds a property can raise it. */
const FLOOR = 14;

it("code waits for each property test of the packages", () => {
  const { calls, lost } = unawaitedProperties(join(import.meta.dirname, "../.."));
  expect(lost).toEqual([]);
  expect(calls).toBeGreaterThanOrEqual(FLOOR);
});
