import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupTempDatabase } from "../../helpers/testDb.js";

type RunsModule = typeof import("../../../src/services/db/automaticRuns.js");

const START = Date.parse("2026-11-26T10:00:00Z") / 1000;

describe("automatic control run log storage", () => {
  let cleanup: () => void;
  let runs: RunsModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    runs = await import("../../../src/services/db/automaticRuns.js");
    runs.resetRunPruneClock();
  });

  afterEach(() => cleanup());

  it("reads the runs back in the order they were stored, two in one second included", () => {
    runs.appendRun(START, { o: { b: "none" } });
    runs.appendRun(START, {});
    runs.appendRun(START + 10, { i: { p: 2 } });
    expect(runs.readRuns()).toEqual([
      { at: START, record: { o: { b: "none" } } },
      { at: START, record: {} },
      { at: START + 10, record: { i: { p: 2 } } },
    ]);
  });

  it("drops runs older than 7 days", () => {
    runs.appendRun(START, {});
    runs.appendRun(START + 60, {});
    runs.appendRun(START + runs.RUN_RETENTION_SECONDS + 30, {});
    expect(runs.readRuns().map((run) => run.at)).toEqual([
      START + 60,
      START + runs.RUN_RETENTION_SECONDS + 30,
    ]);
  });
});
