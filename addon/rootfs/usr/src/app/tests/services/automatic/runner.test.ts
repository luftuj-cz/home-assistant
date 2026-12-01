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

/** Default positions of the valves outside the set-up rooms: exhausts, rooms without a sensor. */
describe("AutomaticRunner default positions", () => {
  let cleanup: () => void;
  let runnerModule: RunnerModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    runnerModule = await import("../../../src/services/automatic/runner.js");
  });

  afterEach(() => cleanup());

  const exhaust = "number.luftator_kuchyne_odtah";
  const upstairs = "number.luftator_pokoj_2np";
  const rooms = [
    room(1, "Obývák", ["number.luftator_obyvak"], ["sensor.obyvak_co2"]),
    // Not used yet: no sensor, so not set up and its valve is outside the rooms.
    room(2, "Pokoj 2.NP", [upstairs], []),
  ];

  /** A house left by the plan mode "Noc": everything at 75°, air fine in the set-up room. */
  function setUp(defaults: { entityId: string; position: number }[]) {
    const h = house({ rooms });
    h.positions.set(exhaust, 75);
    h.positions.set(upstairs, 0);
    h.positions.set("number.luftator_obyvak", 75);
    h.co2.set("sensor.obyvak_co2", 600);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const runner = new runnerModule.AutomaticRunner({
      ...h.deps,
      logger: logger as never,
      valveDefaults: () => defaults,
    });
    function writesTo(entityId: string) {
      return h.valves.setValue.mock.calls
        .filter(([id]) => id === entityId)
        .map(([, value]) => value);
    }
    return { h, runner, logger, writesTo };
  }

  it("writes the defaults that differ when it takes over, and only once", async () => {
    const { h, runner, writesTo } = setUp([
      { entityId: exhaust, position: 0 },
      { entityId: upstairs, position: 75 },
      { entityId: "number.luftator_chodba", position: 30 },
    ]);
    await runner.tick();
    expect(writesTo(exhaust)).toEqual([0]);
    expect(writesTo(upstairs)).toEqual([75]);
    // Already in position: not written.
    expect(writesTo("number.luftator_chodba")).toEqual([]);

    await runner.tick();
    expect(h.valves.setValue).toHaveBeenCalledTimes(2);
    expect(h.journal).toHaveBeenCalledWith(
      "defaults",
      {
        cause: "takeover",
        valves: [
          { entityId: exhaust, from: 75, to: 0 },
          { entityId: upstairs, from: 0, to: 75 },
        ],
      },
      expect.any(Date),
    );
  });

  it("leaves a valve without a default alone, and ignores the default of a set-up room's valve", async () => {
    const { runner, writesTo } = setUp([{ entityId: "number.luftator_obyvak", position: 30 }]);
    await runner.tick();
    expect(writesTo(exhaust)).toEqual([]);
    expect(writesTo("number.luftator_obyvak")).not.toContain(30);
  });

  it("writes them at the start even when it cannot run", async () => {
    const { h, runner, writesTo } = setUp([{ entityId: exhaust, position: 0 }]);
    h.co2.set("sensor.obyvak_co2", null);
    expect(await runner.tick()).toBe("noReadings");
    expect(writesTo(exhaust)).toEqual([0]);
    expect(h.journal).toHaveBeenCalledWith(
      "defaults",
      expect.objectContaining({ cause: "takeover" }),
      expect.any(Date),
    );
  });

  it("keeps a manual change until it enters the safe state, then writes the default again", async () => {
    const { h, runner, writesTo } = setUp([{ entityId: exhaust, position: 0 }]);
    await runner.tick();
    // An automation closes the exhaust while automatic control runs.
    h.positions.set(exhaust, 90);
    h.advance(10);
    expect(await runner.tick()).toBeNull();
    expect(writesTo(exhaust)).toEqual([0]);

    h.co2.set("sensor.obyvak_co2", null);
    h.advance(10);
    expect(await runner.tick()).toBe("noReadings");
    expect(writesTo(exhaust)).toEqual([0, 0]);
    expect(h.journal).toHaveBeenCalledWith(
      "defaults",
      { cause: "safeState", valves: [{ entityId: exhaust, from: 90, to: 0 }] },
      expect.any(Date),
    );

    // Staying in the safe state does not write it again.
    h.positions.set(exhaust, 90);
    h.advance(10);
    await runner.tick();
    expect(writesTo(exhaust)).toEqual([0, 0]);
  });

  it("writes a changed default on the next tick, and moves nothing for a cleared one", async () => {
    const defaults = [{ entityId: exhaust, position: 75 }];
    const { h, runner, writesTo } = setUp(defaults);
    await runner.tick();
    h.positions.set(upstairs, 30);

    defaults.push({ entityId: upstairs, position: 75 });
    runner.valveDefaultChanged(upstairs);
    // Changing one default does not put back another valve someone moved.
    h.positions.set(exhaust, 0);
    await runner.tick();
    expect(writesTo(upstairs)).toEqual([75]);
    expect(writesTo(exhaust)).toEqual([]);
    expect(h.journal).toHaveBeenCalledWith(
      "defaults",
      { cause: "changed", valves: [{ entityId: upstairs, from: 30, to: 75 }] },
      expect.any(Date),
    );

    defaults.splice(1, 1);
    runner.valveDefaultChanged(upstairs);
    h.positions.set(upstairs, 0);
    await runner.tick();
    expect(writesTo(upstairs)).toEqual([75]);
  });

  it("ignores a changed default while it is not active", async () => {
    const { runner, writesTo } = setUp([{ entityId: exhaust, position: 75 }]);
    runner.valveDefaultChanged(exhaust);
    expect(writesTo(exhaust)).toEqual([]);
  });

  it("retries a failed write on the next ticks and logs it once", async () => {
    const { h, runner, logger, writesTo } = setUp([{ entityId: exhaust, position: 0 }]);
    let failures = 2;
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => {
      if (entityId === exhaust && failures-- > 0) throw new Error("Home Assistant unavailable");
      h.positions.set(entityId, value);
      return { entity_id: entityId, state: String(value), attributes: {} };
    });
    for (let tick = 0; tick < 4; tick += 1) {
      await runner.tick();
      h.advance(10);
    }
    expect(writesTo(exhaust)).toEqual([0, 0, 0]);
    expect(h.positions.get(exhaust)).toBe(0);
    const failuresLogged = logger.error.mock.calls.filter(
      ([, message]) => message === "Automatic control: could not write a valve's default position",
    );
    expect(failuresLogged).toHaveLength(1);
  });

  it("drops a valve Home Assistant does not know", async () => {
    const { UnknownValveError } = await import("../../../src/shared/errors/apiErrors.js");
    const { h, runner, writesTo } = setUp([{ entityId: "number.luftator_gone", position: 0 }]);
    h.valves.setValue.mockImplementation(async (entityId: string) => {
      throw new UnknownValveError(entityId);
    });
    await runner.tick();
    await runner.tick();
    expect(writesTo("number.luftator_gone")).toEqual([0]);
  });

  it("stops writing defaults once another source takes over", async () => {
    const { h, runner, writesTo } = setUp([
      { entityId: exhaust, position: 0 },
      { entityId: upstairs, position: 75 },
    ]);
    h.valves.setValue.mockImplementationOnce(async (entityId: string, value: number) => {
      runner.deactivate("boost");
      return { entity_id: entityId, state: String(value), attributes: {} };
    });
    await runner.tick();
    expect(writesTo(exhaust)).toEqual([0]);
    expect(writesTo(upstairs)).toEqual([]);
    expect(h.hru.writeValues).not.toHaveBeenCalled();
  });

  it("writes them again on the next takeover", async () => {
    const { h, runner, writesTo } = setUp([{ entityId: exhaust, position: 0 }]);
    await runner.tick();
    runner.deactivate("boost");
    // The boost closes the exhaust.
    h.positions.set(exhaust, 90);
    await runner.tick();
    expect(writesTo(exhaust)).toEqual([0, 0]);
  });
});

/** The valves of the set-up rooms stay where the engine wants them, whoever moves them in Home Assistant. */
describe("AutomaticRunner holding its valves", () => {
  let cleanup: () => void;
  let runnerModule: RunnerModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    runnerModule = await import("../../../src/services/automatic/runner.js");
  });

  afterEach(() => cleanup());

  const obyvak = "number.luftator_obyvak";
  const rooms = [room(1, "Obývák", [obyvak], ["sensor.obyvak_co2"])];

  /** Good air and a quiet engine: nothing it decides moves the valve during these tests. */
  function setUp() {
    const h = house({ rooms });
    h.co2.set("sensor.obyvak_co2", 600);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const runner = new runnerModule.AutomaticRunner({
      ...h.deps,
      logger: logger as never,
      valveDefaults: () => [],
    });
    function writes() {
      return h.valves.setValue.mock.calls.filter(([id]) => id === obyvak).map(([, value]) => value);
    }
    async function run(seconds = 10) {
      const reason = await runner.tick();
      h.advance(seconds);
      return reason;
    }
    return { h, runner, writes, run };
  }

  it("writes a valve moved by hand back on the next run", async () => {
    const { h, writes, run } = setUp();
    await run();
    expect(writes()).toEqual([]);

    h.positions.set(obyvak, 60);
    await run();
    expect(writes()).toEqual([0]);
    expect(h.positions.get(obyvak)).toBe(0);
    expect(h.journal).toHaveBeenCalledWith(
      "valves",
      expect.objectContaining({ valves: [{ entityId: obyvak, from: 60, to: 0, corrected: true }] }),
      expect.any(Date),
    );
  });

  it("puts back a valve an automation opened right after the takeover", async () => {
    const { h, writes, run } = setUp();
    h.positions.set(obyvak, 45);
    await run();
    // The engine started from 45° and keeps it while nothing changes.
    expect(writes()).toEqual([]);

    h.positions.set(obyvak, 0);
    await run();
    expect(writes()).toEqual([45]);
  });

  it("writes nothing while the positions match", async () => {
    const { writes, run } = setUp();
    for (let i = 0; i < 6; i += 1) await run();
    expect(writes()).toEqual([]);
  });

  it("gives a written valve 30 s to report before writing it again", async () => {
    const { h, writes, run } = setUp();
    await run();
    h.positions.set(obyvak, 60);
    // The device does not report the write: Home Assistant keeps saying 60°.
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => ({
      entity_id: entityId,
      state: String(value),
      attributes: {},
    }));
    await run(); // the write
    expect(writes()).toEqual([0]);
    await run(); // 10 s after it
    await run(); // 20 s
    expect(writes()).toEqual([0]);
    await run(); // 30 s: it never got there, write again
    expect(writes()).toEqual([0, 0]);
  });

  it("writes a new engine position at once, grace or not", async () => {
    const loznice = "number.luftator_loznice";
    const h = house({
      rooms: [rooms[0]!, room(2, "Ložnice", [loznice], ["sensor.loznice_co2"])],
    });
    h.co2.set("sensor.obyvak_co2", 600);
    // Ložnice is above TH2 from the start: at 120 s the engine opens it and partly closes Obývák.
    h.co2.set("sensor.loznice_co2", 1300);
    const runner = new runnerModule.AutomaticRunner({ ...h.deps, valveDefaults: () => [] });
    for (let t = 0; t < 110; t += 10) {
      await runner.tick();
      h.advance(10);
    }
    // At 110 s someone moves Obývák to 60°, and from now on the devices report nothing.
    h.positions.set(obyvak, 60);
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => ({
      entity_id: entityId,
      state: String(value),
      attributes: {},
    }));
    await runner.tick(); // 110 s: put back to 0°
    h.advance(10);
    await runner.tick(); // 120 s: the engine wants 45°, inside the grace of the 0° write
    const writes = h.valves.setValue.mock.calls
      .filter(([id]) => id === obyvak)
      .map(([, value]) => value);
    expect(writes).toEqual([0, 45]);
    expect(runner.status().branch).toBe("th2");
  });

  it("leaves the valves alone while it cannot run", async () => {
    const { h, writes, run } = setUp();
    await run();
    h.co2.set("sensor.obyvak_co2", null);
    expect(await run()).toBe("noReadings");
    h.positions.set(obyvak, 60);
    await run();
    await run();
    expect(writes()).toEqual([]);
    expect(h.positions.get(obyvak)).toBe(60);
  });

  it("shows the real position while putting it back fails", async () => {
    const { h, runner, run } = setUp();
    await run();
    h.positions.set(obyvak, 60);
    h.valves.setValue.mockRejectedValue(new Error("unavailable"));
    await run();
    const valve = runner.status().rooms[0]!.valves[0]!;
    expect(valve).toEqual({ entityId: obyvak, position: 60 });
  });

  it("does not rewrite a valve that rounds to its step", async () => {
    const h = house({ rooms });
    h.co2.set("sensor.obyvak_co2", 600);
    // A LUFTaTOR Control: 0–90° in steps of 5°, so the engine's 33° reads back as 35°.
    h.valves.getSnapshot.mockImplementation(async () =>
      [...h.positions].map(([entity_id, value]) => ({
        entity_id,
        state: String(value),
        attributes: { min: 0, max: 90, step: 5 },
      })),
    );
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => {
      const reported = Math.round(value / 5) * 5;
      h.positions.set(entityId, reported);
      return { entity_id: entityId, state: String(reported), attributes: {} };
    });
    const runner = new runnerModule.AutomaticRunner({ ...h.deps, valveDefaults: () => [] });
    await runner.tick();
    const engineValve = (
      runner as unknown as { setup: { valves: Map<string, { value: number }> } }
    ).setup.valves.get(obyvak)!;

    // Under 120 s: past that, good air makes the engine open the valve itself.
    engineValve.value = 33;
    for (let i = 0; i < 10; i += 1) {
      h.advance(10);
      await runner.tick();
    }
    const writes = h.valves.setValue.mock.calls
      .filter(([id]) => id === obyvak)
      .map(([, value]) => value);
    expect(writes).toEqual([33]);
  });

  it("stops writing a valve that never reports, and starts again once it moves", async () => {
    const h = house({ rooms });
    h.co2.set("sensor.obyvak_co2", 600);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const runner = new runnerModule.AutomaticRunner({
      ...h.deps,
      logger: logger as never,
      valveDefaults: () => [],
    });
    await runner.tick();
    // The controller is off: Home Assistant keeps saying 60° whatever is written.
    h.positions.set(obyvak, 60);
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => ({
      entity_id: entityId,
      state: String(value),
      attributes: {},
    }));
    function writes() {
      return h.valves.setValue.mock.calls.filter(([id]) => id === obyvak).length;
    }
    // Under 120 s of good air, so the engine keeps wanting 0°.
    for (let i = 0; i < 11; i += 1) {
      h.advance(10);
      await runner.tick();
    }
    // Written at 10, 40 and 70 s, then given up.
    expect(writes()).toBe(3);
    const warned = logger.warn.mock.calls.filter(([, message]) =>
      String(message).includes("does not report the position"),
    );
    expect(warned).toHaveLength(1);
    const journalled = h.journal.mock.calls.filter(([kind]) => kind === "valves");
    expect(journalled).toHaveLength(3);

    // Someone moves it: it is listening again, so it is put back.
    h.positions.set(obyvak, 30);
    await runner.tick();
    expect(writes()).toBe(4);
  });

  it("marks a correction as such when the first try failed", async () => {
    const { h, run } = setUp();
    await run();
    h.positions.set(obyvak, 60);
    h.valves.setValue.mockRejectedValueOnce(new Error("Home Assistant unavailable"));
    await run();
    await run();
    expect(h.journal).toHaveBeenCalledWith(
      "valves",
      expect.objectContaining({ valves: [{ entityId: obyvak, from: 60, to: 0, corrected: true }] }),
      expect.any(Date),
    );
  });

  it("does not stretch the wait when the clock is set back", async () => {
    const { h, writes, run } = setUp();
    await run();
    h.positions.set(obyvak, 60);
    h.valves.setValue.mockImplementation(async (entityId: string, value: number) => ({
      entity_id: entityId,
      state: String(value),
      attributes: {},
    }));
    await run(); // written
    h.advance(-600); // NTP sets the clock ten minutes back
    await run();
    expect(writes()).toEqual([0, 0]);
  });

  it("still puts back a moved valve that has a step", async () => {
    const h = house({ rooms });
    h.co2.set("sensor.obyvak_co2", 600);
    h.valves.getSnapshot.mockImplementation(async () =>
      [...h.positions].map(([entity_id, value]) => ({
        entity_id,
        state: String(value),
        attributes: { min: 0, max: 90, step: 5 },
      })),
    );
    const runner = new runnerModule.AutomaticRunner({ ...h.deps, valveDefaults: () => [] });
    await runner.tick();
    h.positions.set(obyvak, 5);
    h.advance(10);
    await runner.tick();
    expect(h.valves.setValue).toHaveBeenCalledWith(obyvak, 0);
  });
});
