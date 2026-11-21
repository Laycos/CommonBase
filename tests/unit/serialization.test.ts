import { describe, expect, it } from "vitest";
import { canonicalJson, deserializeData, fingerprint, serializeData } from "../../src/utils/serialization.js";
import { isCommonBaseError } from "../../src/core/ErrorHandler.js";

describe("serialization", () => {
  it("keeps primitives, nested objects and arrays; sorts keys deterministically", () => {
    const out = serializeData({ b: 1, a: { z: null, y: [1, "x", true] } });
    expect(JSON.stringify(out)).toBe('{"a":{"y":[1,"x",true],"z":null},"b":1}');
  });

  it("converts Dates to ISO strings", () => {
    const d = new Date("2026-11-21T10:00:00.000Z");
    expect(serializeData({ d })).toEqual({ d: "2026-11-21T10:00:00.000Z" });
  });

  it("omits undefined properties but rejects undefined array elements", () => {
    expect(serializeData({ a: 1, b: undefined })).toEqual({ a: 1 });
    expect(() => serializeData({ a: [1, undefined] })).toThrowError(/undefined array element/);
  });

  it("wraps nested arrays (unsupported by Firestore) and decodes them back", () => {
    const enc = serializeData({ m: [[1, 2], [3]] });
    expect(enc).toEqual({ m: [{ $cb: "array", v: [1, 2] }, { $cb: "array", v: [3] }] });
    expect(deserializeData(enc)).toEqual({ m: [[1, 2], [3]] });
  });

  it.each([
    ["NaN", { x: NaN }],
    ["Infinity", { x: Infinity }],
    ["bigint", { x: BigInt(1) }],
    ["function", { x: () => 1 }],
    ["symbol", { x: Symbol("s") }],
    ["Map", { x: new Map() }],
    ["class instance", { x: new (class Foo {})() }],
    ["invalid date", { x: new Date("nope") }],
    ["reserved $cb key", { $cb: 1 }],
    ["reserved __x__ key", { __name__: 1 }],
  ])("rejects %s", (_name, value) => {
    try {
      serializeData(value);
      expect.fail("should throw");
    } catch (e) {
      expect(isCommonBaseError(e, "SCHEMA_VALIDATION_FAILED")).toBe(true);
    }
  });

  it("rejects non-object roots and excessive depth", () => {
    expect(() => serializeData([1] as unknown)).toThrow();
    expect(() => serializeData("x" as unknown)).toThrow();
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 20; i++) deep = deep.n = {};
    expect(() => serializeData(root)).toThrowError(/nesting/);
  });

  it("produces identical fingerprints regardless of key order", () => {
    expect(fingerprint({ a: 1, b: { c: 2, d: 3 } })).toBe(fingerprint({ b: { d: 3, c: 2 }, a: 1 }));
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
    expect(canonicalJson({ b: 1, a: [2, { y: 1, x: 0 }] })).toBe('{"a":[2,{"x":0,"y":1}],"b":1}');
  });
});
