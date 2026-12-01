import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempDatabase } from "../../helpers/testDb.js";

type SchedulerModule = typeof import("../../../src/services/timelineScheduler.js");
type Scheduler = InstanceType<SchedulerModule["TimelineScheduler"]>;

/**
 * While the unit does not answer, a mode still applies: the valves are written, the mode is reported, and the
 * 10 s tick keeps writing the unit. Only commissioning, which exists to check the unit, fails on it.
 */
describe("TimelineScheduler during a unit outage", () => {
  let cleanup: () => void;
  let scheduler: Scheduler;
  let writeValues: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let HruConnectionError: typeof import("../../../src/shared/errors/apiErrors.js").HruConnectionError;
  let override: Record<string, unknown> | null;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    temp.db
      .prepare(
        `INSERT INTO timelines (season_key, hru_id, span_start, span_end, enabled, sort_order)
         VALUES ('spring', 'atrea-am', '01-01', '12-31', 1, 0)`,
      )
      .run();
    temp.db
      .prepare(
        `INSERT INTO timeline_modes (id, name, color, is_boost, hru_id)
         VALUES (1, 'Nárazové větrání', '#fd7e14', 1, 'atrea-am')`,
      )
      .run();
    temp.db
      .prepare("INSERT INTO app_settings (key, value) VALUES ('hru.settings', ?)")
      .run(JSON.stringify({ unit: "atrea-am", host: "192.168.1.10", port: 502, unitId: 1 }));
    ({ HruConnectionError } = await import("../../../src/shared/errors/apiErrors.js"));
    const { TimelineScheduler } = await import("../../../src/services/timelineScheduler.js");
    writeValues = vi.fn(async () => {
      throw new HruConnectionError("Failed to write HRU values", new Error("ECONNREFUSED"));
    });
    setValue = vi.fn(async (entityId: string, value: number) => ({
      entity_id: entityId,
      state: String(value),
      attributes: {},
    }));
    override = {
      modeId: 1,
      durationMinutes: 30,
      endTime: new Date(Date.now() + 30 * 60_000).toISOString(),
      customConfig: {
        power: 80,
        luftatorConfig: { "number.luftator_kuchyne": 0 },
      },
    };
    scheduler = new TimelineScheduler(
      {
        getSnapshot: vi.fn(async () => [
          { entity_id: "number.luftator_kuchyne", state: "45", attributes: {} },
        ]),
        setValue,
      } as never,
      { getAllUnits: () => [], writeValues } as never,
      {
        getTimelineOverride: () => override,
        setTimelineOverride: vi.fn((next) => {
          override = next;
        }),
      } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    );
  });

  afterEach(() => cleanup());

  it("runs a boost on the valves and reports it when the unit does not answer", async () => {
    await expect(scheduler.executeScheduledEventOrThrow()).resolves.toBeUndefined();
    expect(setValue).toHaveBeenCalledWith("number.luftator_kuchyne", 0);
    expect(writeValues).toHaveBeenCalledTimes(1);
    expect(scheduler.getActiveState()?.source).toBe("boost");
    expect(override).not.toBeNull();
  });

  it("keeps writing the unit on every tick until it answers", async () => {
    await scheduler.executeScheduledEventOrThrow();
    await scheduler.executeScheduledEvent();
    writeValues.mockResolvedValueOnce(undefined);
    await scheduler.executeScheduledEvent();
    expect(writeValues).toHaveBeenCalledTimes(3);
    expect(writeValues).toHaveBeenLastCalledWith(expect.objectContaining({ power: 80 }));
  });

  it("fails for commissioning and a mode's test, which check the unit", async () => {
    await expect(
      scheduler.executeScheduledEventOrThrow({ strictUnit: true }),
    ).rejects.toBeInstanceOf(HruConnectionError);
    expect(scheduler.getActiveState()).toBeNull();
  });

  it("treats a gateway reporting that the unit behind it did not answer as an outage", async () => {
    const noAnswer = Object.assign(new Error("Gateway target device failed to respond"), {
      modbusCode: 11,
    });
    writeValues.mockRejectedValue(new HruConnectionError("Failed to write HRU values", noAnswer));
    await expect(scheduler.executeScheduledEventOrThrow()).resolves.toBeUndefined();
    expect(scheduler.getActiveState()?.source).toBe("boost");
  });

  it("still fails when the unit answered and rejected the values", async () => {
    const rejected = Object.assign(new Error("Illegal data value"), { modbusCode: 3 });
    writeValues.mockRejectedValue(new HruConnectionError("Failed to write HRU values", rejected));
    await expect(scheduler.executeScheduledEventOrThrow()).rejects.toBeInstanceOf(
      HruConnectionError,
    );
    expect(scheduler.getActiveState()).toBeNull();
  });

  it("still fails when the unit refused the values", async () => {
    writeValues.mockRejectedValue(new Error("value out of range"));
    await expect(scheduler.executeScheduledEventOrThrow()).rejects.toThrow("value out of range");
    expect(scheduler.getActiveState()).toBeNull();
  });

  it("still fails when a valve could not be written", async () => {
    setValue.mockRejectedValue(new Error("valve unavailable"));
    await expect(scheduler.executeScheduledEventOrThrow()).rejects.toThrow();
  });
});
