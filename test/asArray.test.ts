// Regression test for the v0.1.2 → v0.1.3 fix: a bare AuditEntry[] response
// from the daemon was being unwrapped as `res.entries`, which returned
// `Array.prototype.entries` (the method function). The provider stored that
// function in this.entries and crashed with `.entries.map is not a function`
// on the next refresh.
//
// The asArray() helper is the single chokepoint for that defense — every list-
// returning client method routes its result through it, and so does every
// provider that touches `this.<list>.map(...)`. If a future shape drift breaks
// the unwrap, this test must keep asArray() returning [] instead of a
// function or an object.

import { describe, expect, test } from "bun:test";
import { asArray } from "../src/ssgClient";

describe("asArray", () => {
  test("returns the value unchanged when it is already an array", () => {
    expect(asArray<number>([1, 2, 3])).toEqual([1, 2, 3]);
    expect(asArray<unknown>([])).toEqual([]);
  });

  test("returns [] when value is null/undefined", () => {
    expect(asArray(null)).toEqual([]);
    expect(asArray(undefined)).toEqual([]);
  });

  test("returns [] for primitive non-arrays", () => {
    expect(asArray("not an array")).toEqual([]);
    expect(asArray(42)).toEqual([]);
    expect(asArray(true)).toEqual([]);
  });

  test("returns [] for plain objects", () => {
    expect(asArray({ entries: [1, 2] })).toEqual([]);
    expect(asArray({ length: 3, 0: "a", 1: "b", 2: "c" })).toEqual([]);
  });

  test("regression: never returns Array.prototype.entries", () => {
    // The original bug — extracting `.entries` off an array returned the
    // method function, which then crashed `.map()`. asArray() must never
    // return anything that isn't `Array.isArray()`-true.
    const fn = [].entries;
    expect(typeof fn).toBe("function"); // sanity
    expect(asArray(fn)).toEqual([]);
    expect(Array.isArray(asArray(fn))).toBe(true);
  });

  test("result is always .map()-callable", () => {
    const inputs: unknown[] = [
      [1, 2, 3],
      null,
      undefined,
      "string",
      {},
      { entries: [] },
      [].entries, // the function that started it all
      new Map().entries(), // an iterator
    ];
    for (const input of inputs) {
      // If asArray ever returns a non-array, this throws — which is the bug.
      const result = asArray(input);
      expect(() => result.map((x) => x)).not.toThrow();
    }
  });
});
