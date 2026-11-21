import { describe, expect, it } from "vitest";
import { NamespaceManager } from "../../src/core/NamespaceManager.js";
import { isCommonBaseError } from "../../src/core/ErrorHandler.js";

describe("NamespaceManager", () => {
  const ns = new NamespaceManager("planner");

  it("builds LocalStorage keys following the convention", () => {
    expect(ns.localRecordKey("local-123", "timesheets", "ts001")).toBe("commonbase:v1:planner:local-123:timesheets:ts001");
  });

  it("builds Firestore paths following the convention", () => {
    expect(ns.cloudRecordPath("user123", "timesheets", "ts001")).toBe("applications/planner/users/user123/records/timesheets/items/ts001");
    expect(ns.cloudMemberDocPath("user123")).toBe("applications/planner/members/user123");
  });

  it("rejects invalid appIds, collections and ids (no manual prefix injection)", () => {
    expect(() => new NamespaceManager("Planner")).toThrow();
    expect(() => new NamespaceManager("pl:anner")).toThrow();
    expect(() => ns.localRecordKey("p", "__index__", "x")).toThrow();
    expect(() => ns.localRecordKey("p", "time:sheets", "x")).toThrow();
    expect(() => ns.localRecordKey("p", "timesheets", "a:b")).toThrow();
    expect(() => ns.cloudRecordPath("u", "timesheets", "../x")).toThrow();
    expect(() => ns.cloudRecordPath("a/b", "timesheets", "x")).toThrow();
  });

  it("parses only this app's record keys", () => {
    expect(ns.parseLocalRecordKey("p1", "commonbase:v1:planner:p1:timesheets:t1")).toEqual({ collection: "timesheets", objectId: "t1" });
    expect(ns.parseLocalRecordKey("p1", "commonbase:v1:auditor:p1:audits:a1")).toBeNull();
    expect(ns.parseLocalRecordKey("p1", "commonbase:v1:planner:p2:timesheets:t1")).toBeNull();
    expect(ns.parseLocalRecordKey("p1", "commonbase:v1:planner:p1:__index__:timesheets")).toBeNull();
    expect(ns.parseLocalRecordKey("p1", "commonbase:v1:planner-x:p1:timesheets:t1")).toBeNull();
  });

  it("detects cross-app requests", () => {
    try {
      ns.assertSameApp("auditor");
      expect.fail();
    } catch (e) {
      expect(isCommonBaseError(e, "APP_ACCESS_DENIED")).toBe(true);
    }
  });
});
