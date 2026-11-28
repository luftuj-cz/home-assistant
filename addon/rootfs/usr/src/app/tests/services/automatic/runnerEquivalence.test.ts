import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AutomaticModeEngine,
  Box,
  Building,
  type HRU,
  Room as EngineRoom,
  Sensor,
  Timestamp,
  Valve,
  ValveType,
} from "@luftator/algo-co2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HruVariable } from "../../../src/features/hru/hru.definitions.js";
import type { Room } from "../../../src/services/db/rooms.js";
import type { HassState } from "../../../src/services/homeAssistantClient.js";
import { silentLogger } from "../../helpers/httpRouter.js";
import { setupTempDatabase } from "../../helpers/testDb.js";

/**
 * The app against the simulator: the same CO2 day fed to the engine the way the Algo CO2 simulator drives it
 * (exact power, valves that always move) and to the AutomaticRunner over a fake Home Assistant and unit (power
 * written as the unit's value and read back, valves written through Home Assistant). Both run every 10 s, so any
 * difference comes from how the app connects the engine to the hardware.
 */

const PERIOD_S = 10;
const DAY_S = 24 * 3600;
/** Sensors report once a minute, like the Zigbee2MQTT air quality sensors. */
const SENSOR_PERIOD_S = 60;

function unitVariables(code: string): HruVariable[] {
  const file = path.resolve(`src/features/hru/definitions/units/${code}.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { variables: HruVariable[] }).variables;
}

interface ScenarioRoom {
  id: number;
  name: string;
  valve: string;
  sensor: string;
  /** CO2 at a local second of the day; null while the sensor is unavailable. */
  co2(secondOfDay: number): number | null;
}

function hours(value: number): number {
  return value * 3600;
}

/** A smooth rise from `base` to `peak` between `from` and `to` (seconds of the day), back down after. */
function bump(second: number, base: number, peak: number, from: number, to: number): number {
  if (second < from || second > to) return base;
  const share = Math.sin((Math.PI * (second - from)) / (to - from));
  return base + (peak - base) * share;
}

/** A small wiggle, so a sensor's value changes every report as a real one does. */
function wiggle(second: number, phase: number): number {
  return 12 * Math.sin(second / 600 + phase);
}

/**
 * A day in a four-room flat, starting at 06:00. The living room passes TH2 in the evening, the bedroom stays
 * around TH1 overnight, the study swings across TH1 through the working day, and the nursery's sensor drops out
 * at noon while its room is above TH1.
 */
const ROOMS: ScenarioRoom[] = [
  {
    id: 1,
    name: "Obývák",
    valve: "number.luftator_obyvak",
    sensor: "sensor.obyvak_co2",
    co2: (s) => bump(s, 620, 1450, hours(17), hours(22)) + wiggle(s, 0),
  },
  {
    id: 2,
    name: "Ložnice",
    valve: "number.luftator_loznice",
    sensor: "sensor.loznice_co2",
    co2: (s) =>
      Math.max(bump(s, 560, 1050, hours(22), hours(24)), bump(s, 560, 1050, 0, hours(6))) +
      wiggle(s, 1),
  },
  {
    id: 3,
    name: "Pracovna",
    valve: "number.luftator_pracovna",
    sensor: "sensor.pracovna_co2",
    co2: (s) =>
      s >= hours(8) && s < hours(16) ? 800 + 70 * Math.sin(s / 900) : 540 + wiggle(s, 2),
  },
  {
    id: 4,
    name: "Dětský pokoj",
    valve: "number.luftator_detsky",
    sensor: "sensor.detsky_co2",
    co2: (s) =>
      s >= hours(12) && s < hours(13)
        ? null
        : bump(s, 600, 980, hours(10), hours(15)) + wiggle(s, 3),
  },
];

/** What one side decided after a run. */
interface Decision {
  branch: string | null;
  power: number;
  valves: Record<string, number>;
}

interface Mismatch {
  at: string;
  field: string;
  simulator: unknown;
  app: unknown;
}

class ExactHru implements HRU {
  constructor(public power: number) {}

  getPower(): number {
    return this.power;
  }

  setPower(power: number): void {
    this.power = power;
  }
}

function secondOfDay(date: Date): number {
  return date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds();
}

/** The sensor's value at a time: the scenario at the last report, rounded like a real sensor. */
function reported(room: ScenarioRoom, date: Date): number | null {
  const second = secondOfDay(date);
  const value = room.co2(second - (second % SENSOR_PERIOD_S));
  return value === null ? null : Math.round(value);
}

describe("the app runs the engine as the simulator does", () => {
  let cleanup: () => void;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
  });

  afterEach(() => cleanup());

  async function compareDay(unitCode: string) {
    const { AutomaticRunner } = await import("../../../src/services/automatic/runner.js");
    const { powerScaleFor } = await import("../../../src/services/automatic/powerScale.js");
    const { applyEngineParams } = await import("../../../src/services/automatic/engineParams.js");
    const { getEffectiveParameters } =
      await import("../../../src/services/automatic/parameters.js");

    const variables = unitVariables(unitCode);
    const settings = { unit: unitCode, host: "", port: 502, unitId: 1 };
    const scale = powerScaleFor(variables, null);
    if (!scale) throw new Error(`${unitCode} has no power scale`);
    const params = getEffectiveParameters();

    let now = new Date(2026, 10, 26, 6, 0, 0);
    const startPower = params.hruMinPower;

    // The simulator's side: the engine over exact values.
    const engineRooms = ROOMS.map(
      (room) => new EngineRoom(String(room.id), [new Sensor(room.sensor)]),
    );
    const simValves = ROOMS.map(
      (room, index) => new Valve(room.valve, 0, engineRooms[index]!, ValveType.Supply),
    );
    const simHru = new ExactHru(startPower);
    const simulator = new AutomaticModeEngine(
      new Building(engineRooms, [new Box(simValves)]),
      simHru,
      { info: () => undefined },
    );
    applyEngineParams(simulator, params);

    // The app's side: the runner over a fake Home Assistant and unit.
    const positions = new Map(ROOMS.map((room) => [room.valve, 0]));
    const unit = { power: scale.toUnit(startPower) };
    const rooms: Room[] = ROOMS.map((room) => ({
      id: room.id,
      name: room.name,
      sortOrder: room.id,
      valves: [room.valve],
      sensors: [{ entityId: room.sensor, attribute: null }],
      setUp: true,
    }));
    const runner = new AutomaticRunner({
      valves: {
        getSnapshot: async () =>
          [...positions].map(([entity_id, value]) => ({
            entity_id,
            state: String(value),
            attributes: {},
          })),
        setValue: async (entityId: string, value: number) => {
          positions.set(entityId, value);
          return { entity_id: entityId, state: String(value), attributes: {} };
        },
      },
      hru: {
        getCachedRead: () => ({
          result: { values: { [scale.variable]: unit.power }, displayValues: {}, variables: [] },
          fetchedAt: now.getTime(),
        }),
        getResolvedConfiguration: () => ({ settings, unit: { variables } }),
        writeValues: async (data: Record<string, number>) => {
          unit.power = data[scale.variable] ?? unit.power;
        },
      },
      sensors: {
        get(entityId: string): HassState | undefined {
          const room = ROOMS.find((candidate) => candidate.sensor === entityId);
          if (!room) return undefined;
          const value = reported(room, now);
          return {
            entity_id: entityId,
            state: value === null ? "unavailable" : String(value),
            attributes: { unit_of_measurement: "ppm" },
          };
        },
      },
      logger: silentLogger() as never,
      now: () => now,
      journal: () => undefined,
      samples: () => undefined,
      rooms: () => rooms,
    });

    const mismatches: Mismatch[] = [];
    // What the day exercised, so a scenario that stops reaching a branch fails rather than passes empty.
    const branches = new Set<string>();
    const simPowers = new Set<number>();
    const appUnitValues = new Set<number>();
    let valveMoves = 0;
    let lastValves = "";
    let ticks = 0;
    let powerDiffs = 0;
    let appHigher = 0;
    let maxPowerDiff = 0;
    /** Runs in which the unit was above the day or night maximum the engine allowed. */
    let aboveMax = 0;
    for (let elapsed = 0; elapsed < DAY_S; elapsed += PERIOD_S) {
      ticks += 1;
      for (const [index, room] of ROOMS.entries()) {
        engineRooms[index]!.sensors[0]!.co2 = reported(room, now);
      }
      const report = simulator.run(
        new Timestamp(Math.floor(now.getTime() / 1000), secondOfDay(now)),
      );
      const reason = await runner.tick();
      if (reason) throw new Error(`The runner could not run at ${now.toTimeString()}: ${reason}`);

      const sim: Decision = {
        branch: report.branch,
        power: simHru.power,
        valves: Object.fromEntries(simValves.map((valve) => [valve.id, valve.value])),
      };
      const app: Decision = {
        branch: runner.status().branch,
        power: scale.fromUnit(unit.power),
        valves: Object.fromEntries(positions),
      };
      const at = now.toTimeString().slice(0, 8);
      branches.add(String(sim.branch));
      simPowers.add(sim.power);
      appUnitValues.add(unit.power);
      if (JSON.stringify(sim.valves) !== lastValves) valveMoves += 1;
      lastValves = JSON.stringify(sim.valves);

      if (sim.branch !== app.branch) {
        mismatches.push({ at, field: "branch", simulator: sim.branch, app: app.branch });
      }
      if (JSON.stringify(sim.valves) !== JSON.stringify(app.valves)) {
        mismatches.push({ at, field: "valves", simulator: sim.valves, app: app.valves });
      }
      if (app.power > report.maxPower + 1e-6) aboveMax += 1;
      const powerDiff = Math.abs(sim.power - app.power);
      if (powerDiff > 1e-6) {
        powerDiffs += 1;
        if (app.power > sim.power) appHigher += 1;
        maxPowerDiff = Math.max(maxPowerDiff, powerDiff);
        mismatches.push({ at, field: "power", simulator: sim.power, app: app.power });
      }
      now = new Date(now.getTime() + PERIOD_S * 1000);
    }

    return {
      ticks,
      branches: [...branches].sort(),
      simPowers: [...simPowers].sort((a, b) => a - b),
      appUnitValues: [...appUnitValues].sort((a, b) => a - b),
      valveMoves,
      /** The first few differences of rooms' decisions (branch, valves); power ones are counted below. */
      decisionMismatches: mismatches.filter((mismatch) => mismatch.field !== "power").slice(0, 5),
      powerMismatches: mismatches.filter((mismatch) => mismatch.field === "power").slice(0, 5),
      powerDiffs,
      appHigher,
      maxPowerDiff,
      aboveMax,
    };
  }

  it("matches the simulator exactly on a unit with a fine power scale (Meltem, 1 %)", async () => {
    const result = await compareDay("meltem");
    // The day reaches every branch, the whole power range and moves the valves.
    expect(result.branches).toEqual(["allBelow", "fluctuation", "none", "th1", "th2"]);
    expect(result.simPowers).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result.valveMoves).toBeGreaterThan(10);
    expect(result.ticks).toBe(DAY_S / PERIOD_S);

    expect(result.decisionMismatches).toEqual([]);
    expect(result.powerMismatches).toEqual([]);
    expect(result.aboveMax).toBe(0);
  });

  it("matches the simulator exactly on a unit in 5 % steps (Atrea)", async () => {
    const result = await compareDay("atrea-am");
    expect(result.decisionMismatches).toEqual([]);
    expect(result.powerMismatches).toEqual([]);
    expect(result.aboveMax).toBe(0);
  });

  /**
   * Zehnder has three levels: one level is 3.33 on the engine's scale, so the engine steps a whole level (the
   * runner's effective step) and reads the level back. The rooms decide as in the simulator; the power does not.
   * Measured on this day: it differs in 6192 of 8640 runs, higher in 3570, by up to 6 (the simulator at 4, the
   * app already at 10). It never runs above the day or night maximum: the night maximum 5 rounds down to level 1.
   */
  it("decides the rooms as the simulator does on a unit with three levels (Zehnder), not the power", async () => {
    const result = await compareDay("zehnder");
    expect(result.decisionMismatches).toEqual([]);
    expect(result.aboveMax).toBe(0);
    expect(result.appUnitValues).toEqual([1, 2, 3]);
    expect(result.powerDiffs).toBeGreaterThan(0);
    expect(result.appHigher).toBeGreaterThan(result.powerDiffs / 2);
  });
});
