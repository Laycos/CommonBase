import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SchemaRegistry } from "../../src/core/SchemaRegistry.js";

describe("SchemaRegistry", () => {
  const timesheet = z.object({ clientId: z.string(), month: z.string().regex(/^\d{4}-\d{2}$/), days: z.number().int().min(0).max(31), note: z.string().optional() });

  it("validates payloads with Zod schemas", () => {
    const reg = new SchemaRegistry(1, { timesheets: { version: 1, schema: timesheet } });
    expect(reg.validate("timesheets", { clientId: "C1", month: "2026-11", days: 18 })).toEqual({ clientId: "C1", month: "2026-11", days: 18 });
    expect(() => reg.validate("timesheets", { clientId: "C1", month: "Nov", days: 40 })).toThrowError(/Validation failed/);
  });

  it("passes unregistered collections unless strict", () => {
    expect(new SchemaRegistry().validate("free", { a: 1 })).toEqual({ a: 1 });
    expect(() => new SchemaRegistry(1, {}, true).validate("free", { a: 1 })).toThrow();
  });

  it("upgrades older payloads step by step and flags newer ones read-only", () => {
    const reg = new SchemaRegistry(1, {
      timesheets: {
        version: 3,
        upgrades: {
          1: (d) => ({ ...d, days: Number(d.days) }),
          2: (d) => ({ ...d, status: d.status ?? "draft" }),
        },
      },
    });
    expect(reg.upgrade("timesheets", { days: "5" }, 1)).toEqual({ data: { days: 5, status: "draft" }, version: 3, upgraded: true, readOnly: false });
    expect(reg.upgrade("timesheets", { days: 5 }, 4).readOnly).toBe(true);
    const broken = new SchemaRegistry(1, { x: { version: 2 } });
    expect(() => broken.upgrade("x", {}, 1)).toThrowError(/No upgrader/);
  });
});
