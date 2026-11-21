import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createCommonBase } from "../../src/core/CommonBaseClient.js";
import { CommonBaseProvider, MigrationProgress, StorageModeToggle } from "../../src/react/index.js";
import { fakeCloud } from "../helpers/fakeCloud.js";

describe("React bindings (SSR safety)", () => {
  it("renders on the server without touching browser storage or Firebase", () => {
    const cloud = fakeCloud();
    const client = createCommonBase({ appId: "planner", cloudServices: cloud.factory });
    const html = renderToString(createElement(CommonBaseProvider, { client }, createElement(StorageModeToggle)));
    expect(html).toContain("Enable CommonBase Cloud Storage");
    expect(html).toContain("disabled"); // not interactive until hydrated + initialized
    expect(cloud.loads).toBe(0);
    expect(client.getState().ready).toBe(false);
  });

  it("renders real migration progress", () => {
    const html = renderToString(
      createElement(MigrationProgress, {
        status: { migrationId: "m", phase: "MIGRATING", totalRecords: 200, processedRecords: 150, migratedRecords: 150, skippedRecords: 0, failedRecords: 0, conflictRecords: 0, progressPercent: 75, phaseProgressPercent: 79, currentCollection: "timesheets" },
      }),
    );
    expect(html).toContain("Migrated: <!-- -->150<!-- -->/<!-- -->200");
    expect(html).toContain('aria-valuenow="75"');
    expect(html).toContain("timesheets");
  });
});
