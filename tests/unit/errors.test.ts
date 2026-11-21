import { describe, expect, it, vi } from "vitest";
import { CommonBaseError, normalizeError, sanitizeErrorForLog, withRetry } from "../../src/core/ErrorHandler.js";

describe("ErrorHandler", () => {
  it("maps quota DOMExceptions", () => {
    const e = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
    expect(normalizeError(e).code).toBe("LOCAL_QUOTA_EXCEEDED");
  });

  it("maps Firebase error codes", () => {
    expect(normalizeError({ code: "permission-denied", message: "x" }).code).toBe("PERMISSION_DENIED");
    const u = normalizeError({ code: "unavailable", message: "x" });
    expect(u.code).toBe("NETWORK_ERROR");
    expect(u.retryable).toBe(true);
    expect(normalizeError({ code: "auth/network-request-failed" }).code).toBe("NETWORK_ERROR");
    expect(normalizeError({ code: "unauthenticated" }).code).toBe("AUTH_REQUIRED");
  });

  it("provides UI-safe messages and developer details", () => {
    const e = new CommonBaseError("APP_ACCESS_DENIED", { details: { appId: "planner" } });
    expect(e.userMessage).toMatch(/not authorized/);
    expect(e.toJSON()).toMatchObject({ code: "APP_ACCESS_DENIED", details: { appId: "planner" } });
  });

  it("retries transient errors with backoff and gives up on permanent ones", async () => {
    const sleep = vi.fn(async () => {});
    let n = 0;
    const r = await withRetry(
      async () => {
        if (++n < 3) throw new CommonBaseError("NETWORK_ERROR");
        return "ok";
      },
      { sleep },
    );
    expect(r).toBe("ok");
    expect(sleep).toHaveBeenCalledTimes(2);

    let m = 0;
    await expect(withRetry(async () => { m++; throw new CommonBaseError("PERMISSION_DENIED"); }, { sleep })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(m).toBe(1);
  });

  it("sanitizes payloads out of log messages", () => {
    const s = sanitizeErrorForLog(new Error('bad value {"ssn":"123"}'));
    expect(s.message).not.toContain("ssn");
  });
});
