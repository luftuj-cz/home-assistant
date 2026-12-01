import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempDatabase } from "../helpers/testDb.js";
import { serveRouters, silentLogger, type ServedRouter } from "../helpers/httpRouter.js";

const UNIT = "atrea-am";

/**
 * A mode's "Test" exists to try the values on the unit: unlike a boost, an unreachable unit is an error there, not
 * a mode to keep running on the valves.
 */
describe("POST /api/timeline/test with an unreachable unit", () => {
  let cleanup: () => void;
  let api: ServedRouter;
  let apply: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    temp.database.setAppSetting("hru.settings", JSON.stringify({ unit: UNIT }));
    const { HruConnectionError } = await import("../../src/shared/errors/apiErrors.js");
    apply = vi.fn(async (options?: { strictUnit?: boolean }) => {
      if (options?.strictUnit) throw new HruConnectionError("Failed to write HRU values");
    });
    const { createTimelineRouter } = await import("../../src/routes/timeline.js");
    api = await serveRouters({
      "/api/timeline": createTimelineRouter(
        silentLogger() as never,
        { executeScheduledEventOrThrow: apply } as never,
        { getAllUnits: () => [{ id: UNIT }] } as never,
        { refreshDiscovery: vi.fn(async () => undefined) } as never,
      ),
    });
  });

  afterEach(async () => {
    await api.close();
    cleanup();
  });

  it("applies the test strictly and reports the unit's failure", async () => {
    const response = await api.call("POST", "/api/timeline/test", {
      durationMinutes: 1,
      // No unit values to validate: the scheduler stub stands in for the unit's failure.
      config: { name: "Zkouška" },
    });
    expect(apply).toHaveBeenCalledWith({ strictUnit: true });
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ code: "HRU_CONNECTION_ERROR" });
  });
});
