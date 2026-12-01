import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempDatabase } from "../../helpers/testDb.js";

type SchedulerModule = typeof import("../../../src/services/timelineScheduler.js");
type Scheduler = InstanceType<SchedulerModule["TimelineScheduler"]>;

interface Payload {
  source: string;
  id?: number;
  friendlyModeName?: string;
  hruConfig?: { power?: number } | null;
  activationToken?: string;
}

/** The private apply step, reached without starting timers. */
type Applier = {
  applyEventValues: (payload: Payload, throwOnApplyError?: boolean) => Promise<void>;
};

/**
 * MQTT publishes the mode as soon as the scheduler records it. The scheduler tells its listeners only when what
 * MQTT shows changes, and only once the unit confirmed the write.
 */
describe("TimelineScheduler active state notifications", () => {
  let cleanup: () => void;
  let scheduler: Scheduler;
  let writeValues: ReturnType<typeof vi.fn>;
  let override: { endTime: string } | null;
  let listener: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    const { TimelineScheduler } = await import("../../../src/services/timelineScheduler.js");
    writeValues = vi.fn(async () => undefined);
    override = null;
    scheduler = new TimelineScheduler(
      {} as never,
      { getAllUnits: () => [], writeValues } as never,
      { getTimelineOverride: () => override, setTimelineOverride: vi.fn() } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    );
    listener = vi.fn<() => void>();
    scheduler.onActiveStateChange(listener);
  });

  afterEach(() => cleanup());

  function apply(payload: Payload, throwOnApplyError = false) {
    return (scheduler as unknown as Applier).applyEventValues(payload, throwOnApplyError);
  }

  function boost(endTime: string): Payload {
    return {
      source: "boost",
      id: 1,
      friendlyModeName: "Nárazové větrání",
      hruConfig: { power: 80 },
      activationToken: `boost|${endTime}`,
    };
  }
  const plan: Payload = {
    source: "schedule",
    id: 7,
    friendlyModeName: "Noc",
    hruConfig: { power: 30 },
    activationToken: "schedule|7",
  };

  it("tells the listeners once per change, not on ticks that keep the mode", async () => {
    await apply(plan);
    await apply(plan);
    await apply(plan);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(scheduler.getFormattedActiveMode()).toBe("Schedule: Noc");

    override = { endTime: "2026-12-01T18:00:00.000Z" };
    await apply(boost(override.endTime));
    await apply(boost(override.endTime));
    expect(listener).toHaveBeenCalledTimes(2);

    override = null;
    await apply(plan);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("tells them about a new boost of the same mode", async () => {
    override = { endTime: "2026-12-01T18:00:00.000Z" };
    await apply(boost(override.endTime));
    override = { endTime: "2026-12-01T18:30:00.000Z" };
    await apply(boost(override.endTime));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("says nothing about a mode whose unit write failed", async () => {
    await apply(plan);
    writeValues.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    override = { endTime: "2026-12-01T18:00:00.000Z" };
    await expect(apply(boost(override.endTime), true)).rejects.toThrow("ECONNREFUSED");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(scheduler.getFormattedActiveMode()).toBe("Schedule: Noc");
  });

  it("keeps evaluating when a listener throws", async () => {
    listener.mockImplementation(() => {
      throw new Error("listener broke");
    });
    await expect(apply(plan)).resolves.toBeUndefined();
    expect(scheduler.getFormattedActiveMode()).toBe("Schedule: Noc");
  });

  it("stops telling a listener that unsubscribed", async () => {
    const other = vi.fn<() => void>();
    const unsubscribe = scheduler.onActiveStateChange(other);
    unsubscribe();
    await apply(plan);
    expect(other).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
