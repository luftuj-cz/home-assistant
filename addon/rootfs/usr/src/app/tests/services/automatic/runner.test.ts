import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HruVariable } from "../../../src/features/hru/hru.definitions.js";
import type { Room } from "../../../src/services/db/rooms.js";
import type { HassState } from "../../../src/services/homeAssistantClient.js";
import { silentLogger } from "../../helpers/httpRouter.js";
import { setupTempDatabase } from "../../helpers/testDb.js";

type RunnerModule = typeof import("../../../src/services/automatic/runner.js");

function unitVariables(code: string): HruVariable[] {
  const file = path.resolve(`src/features/hru/definitions/units/${code}.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { variables: HruVariable[] }).variables;
}

function room(id: number, name: string, valves: string[], sensors: string[]): Room {
  return {
    id,
    name,
    sortOrder: id,
    valves,
    sensors: sensors.map((entityId) => ({ entityId, attribute: null })),
    setUp: valves.length > 0 && sensors.length > 0,
  };
}

/** A house around the runner: a clock, valves, a unit and sensors, all in memory. */
function house(options: { unit?: string; power?: number; rooms: Room[]; hour?: number }) {
  let now = new Date(2026, 10, 26, options.hour ?? 12, 0, 0);
  const positions = new Map<string, number>();
  for (const r of options.rooms) for (const v of r.valves) positions.set(v, 0);
  positions.set("number.luftator_chodba", 30);
  const unit = { power: options.power ?? 20 };
  const co2 = new Map<string, number | null>();
  let hruOnline = true;
  /** When set, the cached HRU read keeps this time instead of following the clock. */
  let hruFetchedAt: number | null = null;

  const valves = {
    getSnapshot: vi.fn(async () =>
      [...positions].map(([entity_id, value]) => ({
        entity_id,
        state: String(value),
        attributes: {},
      })),
    ),
    setValue: vi.fn(async (entityId: string, value: number) => {
      positions.set(entityId, value);
      return { entity_id: entityId, state: String(value), attributes: {} };
    }),
  };
  const hru = {
    getCachedRead: () =>
      hruOnline
        ? {
            result: { values: { power: unit.power }, displayValues: {}, variables: [] },
            fetchedAt: hruFetchedAt ?? now.getTime(),
          }
        : null,
    getResolvedConfiguration: () => ({
      settings: { unit: options.unit ?? "atrea-am", host: "", port: 502, unitId: 1 },
      unit: { variables: unitVariables(options.unit ?? "atrea-am") },
    }),
    writeValues: vi.fn(async (data: Record<string, number>) => {
      unit.power = data.power ?? unit.power;
    }),
  };
  const sensors = {
    get(entityId: string): HassState | null | undefined {
      const value = co2.get(entityId);
      if (value === undefined) return undefined;
      return {
        entity_id: entityId,
        state: value === null ? "unavailable" : String(value),
        attributes: { unit_of_measurement: "ppm" },
        last_reported: now.toISOString(),
      };
    },
  };
  const journal = vi.fn();
  const samples = vi.fn();
  const runs = vi.fn();

  return {
    deps: {
      valves,
      hru,
      sensors,
      logger: silentLogger() as never,
      now: () => now,
      journal,
      samples,
      runs,
      rooms: () => options.rooms,
    },
    valves,
    hru,
    unit,
    positions,
    co2,
    journal,
    samples,
    runs,
    setHruOnline(value: boolean) {
      hruOnline = value;
    },
    /** The monitor stops getting reads: the cache keeps the last one from now on. */
    freezeHruRead() {
      hruFetchedAt = now.getTime();
    },
    advance(seconds: number) {
      now = new Date(now.getTime() + seconds * 1000);
    },
  };
}

describe("AutomaticRunner", () => {
  let cleanup: () => void;
  let runnerModule: RunnerModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    runnerModule = await import("../../../src/services/automatic/runner.js");
  });

  afterEach(() => cleanup());

  async function runFor(
    runner: InstanceType<RunnerModule["AutomaticRunner"]>,
    h: ReturnType<typeof house>,
    seconds: number,
  ) {
    for (let elapsed = 0; elapsed < seconds; elapsed += 10) {
      await runner.tick();
      h.advance(10);
    }
  }

  const twoRooms = [
    room(1, "Obývák", ["number.luftator_obyvak"], ["sensor.obyvak_co2"]),
    room(2, "Ložnice", ["number.luftator_loznice"], ["sensor.loznice_co2"]),
  ];

  it("a room above TH2 opens itself, closes the others partly and raises the power", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);

    await runFor(runner, h, 200);

    expect(runner.status().branch).toBe("th2");
    expect(h.positions.get("number.luftator_loznice")).toBe(45);
    expect(h.valves.setValue).not.toHaveBeenCalledWith("number.luftator_obyvak", expect.anything());
    expect(h.hru.writeValues).toHaveBeenCalledWith({ power: 30 });
    expect(h.journal).toHaveBeenCalledWith("power", expect.anything(), expect.any(Date));
  });

  it("writes nothing in quiet runs", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 600);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 60);
    expect(h.valves.setValue).not.toHaveBeenCalled();
    expect(h.hru.writeValues).not.toHaveBeenCalled();
  });

  it("never writes a valve outside the rooms, and starts from the real positions", async () => {
    const h = house({ rooms: twoRooms });
    h.positions.set("number.luftator_obyvak", 45);
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 200);
    // Obývák started partly closed and needs air: opened from its real 45.
    expect(h.valves.setValue).toHaveBeenCalledWith("number.luftator_obyvak", 0);
    expect(h.valves.setValue).not.toHaveBeenCalledWith("number.luftator_chodba", expect.anything());
    expect(runner.lockedValves().map((v) => v.entityId)).toEqual([
      "number.luftator_obyvak",
      "number.luftator_loznice",
    ]);
  });

  it("reports each reason it cannot run, and runs again once it clears", async () => {
    const noRooms = house({ rooms: [room(1, "Koupelna", ["number.luftator_k"], [])] });
    const idle = new runnerModule.AutomaticRunner(noRooms.deps);
    expect(await idle.tick()).toBe("noRooms");

    const h = house({ rooms: twoRooms });
    const runner = new runnerModule.AutomaticRunner(h.deps);
    expect(await runner.tick()).toBe("noReadings");
    h.co2.set("sensor.obyvak_co2", null);
    expect(await runner.tick()).toBe("noReadings");
    h.setHruOnline(false);
    h.co2.set("sensor.obyvak_co2", 700);
    expect(await runner.tick()).toBe("hruUnavailable");
    h.setHruOnline(true);
    expect(await runner.tick()).toBeNull();
    expect(runner.status()).toMatchObject({
      active: true,
      reason: null,
      branch: expect.any(String),
    });
    expect(h.journal).toHaveBeenCalledWith(
      "cannotRun",
      { reason: null, previous: "hruUnavailable" },
      expect.any(Date),
    );
  });

  it("cannot run without a known power maximum", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    h.deps.hru.getResolvedConfiguration = () => ({
      settings: { unit: "x", host: "", port: 502, unitId: 1 },
      unit: {
        variables: [
          { name: "power", type: "number", editable: true, label: "p", class: "power" },
        ] as HruVariable[],
      },
    });
    expect(await new runnerModule.AutomaticRunner(h.deps).tick()).toBe("noPowerMax");
  });

  it("steps a unit with levels one level at a time", async () => {
    const h = house({ unit: "zehnder", power: 1, rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 200);
    expect(h.hru.writeValues).toHaveBeenCalledWith({ power: 2 });
    expect(h.unit.power).toBe(2);
  });

  it("keeps a unit with levels at or under the night maximum, shown the same way", async () => {
    // Night maximum 5 lies between level 1 (3.33) and level 2 (6.67): the unit stays at level 1.
    const h = house({ unit: "zehnder", power: 1, rooms: twoRooms, hour: 23 });
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 1800);
    expect(h.hru.writeValues).not.toHaveBeenCalled();
    expect(h.unit.power).toBe(1);
    expect(runner.status().power).toMatchObject({ max: 5, unit: { after: 1, max: 1 } });
  });

  it("starts a fresh engine on every activation", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 200);
    runner.deactivate("boost");
    expect(runner.isActive()).toBe(false);
    expect(runner.lockedValves()).toEqual([]);
    await runner.tick();
    // A new engine has no timers yet: the room is not counted above TH2 until Tzone passes again.
    expect(runner.status().branch).not.toBe("th2");
    expect(h.journal).toHaveBeenCalledWith("stop", { source: "boost" }, expect.any(Date));
  });

  it("keeps running through a short HRU read outage, and stops after a minute without a read", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    expect(await runner.tick()).toBeNull();
    h.freezeHruRead();
    h.advance(30);
    expect(await runner.tick()).toBeNull();
    h.advance(40);
    expect(await runner.tick()).toBe("hruUnavailable");
  });

  it("unlocks the valves while it cannot run", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    expect(await runner.tick()).toBeNull();
    expect(runner.lockedValves()).toHaveLength(2);
    h.co2.set("sensor.obyvak_co2", null);
    expect(await runner.tick()).toBe("noReadings");
    expect(runner.lockedValves()).toEqual([]);
    expect(runner.status().lockedValves).toEqual([]);
  });

  it("stops writing once another source takes over mid-run", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 1300);
    h.co2.set("sensor.loznice_co2", 1300);
    // Neither position is known, so the first run writes both.
    h.positions.delete("number.luftator_obyvak");
    h.positions.delete("number.luftator_loznice");
    const runner = new runnerModule.AutomaticRunner(h.deps);
    h.valves.setValue.mockImplementationOnce(async (entityId: string, value: number) => {
      runner.deactivate("boost");
      return { entity_id: entityId, state: String(value), attributes: {} };
    });
    await runner.tick();
    expect(h.valves.setValue).toHaveBeenCalledTimes(1);
    expect(h.hru.writeValues).not.toHaveBeenCalled();
  });

  it("logs a valve it cannot move once, and keeps trying", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    // Unavailable in Home Assistant: no position, and every write fails.
    h.positions.delete("number.luftator_obyvak");
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => {
      if (entityId === "number.luftator_obyvak") throw new Error("unavailable");
      return { entity_id: entityId, state: String(value), attributes: {} };
    });
    const runner = new runnerModule.AutomaticRunner({ ...h.deps, logger: logger as never });
    await runFor(runner, h, 30);
    const tries = h.valves.setValue.mock.calls.filter(([id]) => id === "number.luftator_obyvak");
    expect(tries).toHaveLength(3);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("stores one chart sample a minute while it runs, none while it cannot", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 812.4);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 120);
    expect(h.samples).toHaveBeenCalledTimes(2);
    expect(h.samples.mock.calls[0]?.[0]).toMatchObject({
      at: Math.floor(new Date(2026, 10, 26, 12, 0, 0).getTime() / 1000),
      power: expect.any(Number),
      unit: expect.any(Number),
      rooms: { "1": [812, expect.any(Number)], "2": [600, expect.any(Number)] },
    });
    h.co2.set("sensor.obyvak_co2", null);
    h.co2.set("sensor.loznice_co2", null);
    await runFor(runner, h, 120);
    expect(h.samples).toHaveBeenCalledTimes(2);
  });

  it("logs each engine build and every run for the simulator's replay", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 30);
    const at = Math.floor(new Date(2026, 10, 26, 12, 0, 0).getTime() / 1000);
    expect(h.runs.mock.calls[0]).toEqual([
      at,
      {
        build: {
          rooms: [
            {
              id: 1,
              name: "Obývák",
              valves: ["number.luftator_obyvak"],
              sensors: [{ entityId: "sensor.obyvak_co2", attribute: null }],
            },
            {
              id: 2,
              name: "Ložnice",
              valves: ["number.luftator_loznice"],
              sensors: [{ entityId: "sensor.loznice_co2", attribute: null }],
            },
          ],
          valves: { "number.luftator_obyvak": 0, "number.luftator_loznice": 0 },
          params: expect.objectContaining({ th1: 800 }),
        },
      },
    ]);
    expect(h.runs.mock.calls[1]).toEqual([
      at,
      {
        i: {
          s: { "sensor.obyvak_co2": 700, "sensor.loznice_co2": 600 },
          p: 2,
          tz: new Date(2026, 10, 26, 12, 0, 0).getTimezoneOffset(),
        },
        o: { b: expect.any(String), p: expect.any(Number) },
      },
    ]);
    // Three runs, ten seconds apart, after the build.
    expect(h.runs.mock.calls.map(([time]) => time - at)).toEqual([0, 0, 10, 20]);
  });

  it("saves the engine's state in the run log once an hour, after a run", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    h.co2.set("sensor.loznice_co2", 600);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runFor(runner, h, 2 * 3600 + 10);
    const start = Math.floor(new Date(2026, 10, 26, 12, 0, 0).getTime() / 1000);
    const checkpoints = h.runs.mock.calls.filter(([, record]) => record.checkpoint);
    expect(checkpoints.map(([at]) => at - start)).toEqual([3600, 7200]);
    const [at, record] = checkpoints[0]!;
    expect(record.checkpoint).toMatchObject({
      sensors: { "sensor.obyvak_co2": 700, "sensor.loznice_co2": 600 },
      power: expect.any(Number),
      branch: expect.any(String),
      state: expect.objectContaining({ version: 1, rooms: expect.any(Object) }),
    });
    // Right after the run of the same second.
    const index = h.runs.mock.calls.findIndex((call) => call[1] === record);
    expect(h.runs.mock.calls[index - 1]?.[0]).toBe(at);
    expect(h.runs.mock.calls[index - 1]?.[1].checkpoint).toBeUndefined();
  });

  it("forgets the valve positions when it stops", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    const runner = new runnerModule.AutomaticRunner(h.deps);
    await runner.tick();
    expect(runner.status().rooms[0]?.valves[0]?.position).toBe(0);
    runner.deactivate("boost");
    expect(runner.status().rooms[0]?.valves[0]?.position).toBeNull();
  });

  it("treats a value unchanged longer than the limit as no reading", async () => {
    const h = house({ rooms: twoRooms });
    h.co2.set("sensor.obyvak_co2", 700);
    h.co2.set("sensor.loznice_co2", 650);
    const frozenSince = Date.parse("2026-11-26T08:00:00");
    const runner = new runnerModule.AutomaticRunner({
      ...h.deps,
      sensors: { ...h.deps.sensors, changedAt: () => frozenSince },
    });
    expect(await runner.tick()).toBe("noReadings");
    expect(runner.status().rooms[0]!.sensors[0]).toMatchObject({ problem: "stale" });
  });
});
