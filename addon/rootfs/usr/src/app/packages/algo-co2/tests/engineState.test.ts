import { describe, expect, test } from "vitest";

import {
  AutomaticModeEngine,
  Box,
  Building,
  Room,
  Sensor,
  Timestamp,
  Valve,
  ValveType,
  type EngineState,
  type HRU,
  type Logger,
  type RunReport,
} from "../src/index.js";

/** Seconds a written power takes to show in what the unit reports, as with the app's polled unit. */
const READ_BACK_LAG_S = 30;

/** A unit that reports a written power only after `READ_BACK_LAG_S`, so the engine has writes pending. */
class LaggingHRU implements HRU {
  constructor(
    public reported: number,
    public written: { power: number; at: number } | null = null,
    public now = 0,
  ) {}

  getPower(): number {
    return this.reported;
  }

  setPower(power: number): void {
    this.written = { power, at: this.now };
  }

  /** The clock before a run; a write old enough now shows. */
  advance(time: number): void {
    this.now = time;
    if (this.written && time - this.written.at >= READ_BACK_LAG_S) {
      this.reported = this.written.power;
      this.written = null;
    }
  }
}

const logger: Logger = {
  info() {
    // The reports are what these tests compare; log lines would only add noise.
  },
};

const ROOM_IDS = ["a", "b", "c", "d"];
const PERIOD_S = 10;
const START_HOUR = 20;

interface House {
  engine: AutomaticModeEngine;
  hru: LaggingHRU;
  sensors: Sensor[];
  valves: Valve[];
}

function createHouse(hru: LaggingHRU, positions: number[] = []): House {
  const sensors = ROOM_IDS.map((id) => new Sensor(`sensor_${id}`));
  const rooms = ROOM_IDS.map((id, i) => new Room(id, [sensors[i]!]));
  const valves = rooms.map((room, i) => {
    const valve = new Valve(`valve_${room.id}`, 0, room, ValveType.Supply);
    valve.value = positions[i] ?? 0;
    return valve;
  });
  const engine = new AutomaticModeEngine(new Building(rooms, [new Box(valves)]), hru, logger);
  return { engine, hru, sensors, valves };
}

function bump(time: number, base: number, peak: number, from: number, to: number): number {
  if (time < from || time > to) return base;
  return base + (peak - base) * Math.sin((Math.PI * (time - from)) / (to - from));
}

/**
 * Four rooms over four hours from 20:00: one passes TH2, one swings across TH1 for two and a half hours, two
 * rise slightly together (fluctuation), one loses its sensor for a while, and all are below TH1 at the end; the
 * night maximum starts at 22:00.
 */
function readings(time: number): (number | null)[] {
  return [
    Math.round(bump(time, 620, 1450, 600, 4200)),
    time < 9000 ? Math.round(790 + 60 * Math.sin(time / 300)) : 550,
    time >= 3000 && time < 3900 ? null : Math.round(bump(time, 600, 760, 300, 9000)),
    // Held above TH1 for an hour at night, at low power, neither falling nor rising: the slow lane raises the
    // power and counts its asks.
    time >= 10000 && time < 13600 ? 860 : Math.round(bump(time, 600, 770, 400, 9500)),
  ];
}

function run(house: House, time: number): RunReport {
  house.hru.advance(time);
  readings(time).forEach((co2, i) => {
    house.sensors[i]!.co2 = co2;
  });
  return house.engine.run(Timestamp.simulate(time, START_HOUR));
}

function decisions(house: House, report: RunReport) {
  return {
    report,
    power: house.hru.getPower(),
    valves: house.valves.map((valve) => valve.value),
  };
}

/**
 * The run log of the app saves the engine's state now and then, so a log whose start was pruned still replays:
 * an engine given that state must continue exactly as the one it came from.
 */
describe("engine state", () => {
  test("an engine continued from any saved state decides and carries on as the original", () => {
    // A checkpoint every 50 s of the scenario, each followed for half an hour: whichever clock, window or
    // pending write is set at that moment, the continued engine must hold it too.
    const CHECKPOINT_EVERY_S = 50;
    const FOLLOW_S = 1800;
    const END_S = 4 * 3600;
    let compared = 0;
    for (let checkpoint = 0; checkpoint < END_S; checkpoint += CHECKPOINT_EVERY_S) {
      const original = createHouse(new LaggingHRU(2));
      for (let time = 0; time <= checkpoint; time += PERIOD_S) run(original, time);

      // Through JSON, as the app stores it.
      const state = JSON.parse(JSON.stringify(original.engine.exportState())) as EngineState;
      // The unit itself carries on as it was: its reported power and a write still on its way.
      const { reported, written, now } = original.hru;
      const continued = createHouse(
        new LaggingHRU(reported, written ? { ...written } : null, now),
        original.valves.map((valve) => valve.value),
      );
      continued.engine.importState(state);

      const last = Math.min(checkpoint + FOLLOW_S, END_S);
      for (let time = checkpoint + PERIOD_S; time <= last; time += PERIOD_S) {
        const expected = decisions(original, run(original, time));
        const actual = decisions(continued, run(continued, time));
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          expect({ checkpoint, time, ...actual }).toEqual({ checkpoint, time, ...expected });
        }
        const expectedState = JSON.stringify(original.engine.exportState());
        const actualState = JSON.stringify(continued.engine.exportState());
        if (actualState !== expectedState) {
          expect({ checkpoint, time, state: JSON.parse(actualState) }).toEqual({
            checkpoint,
            time,
            state: JSON.parse(expectedState),
          });
        }
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(40_000);
  });

  test("the scenario reaches every branch, pending writes and a counted slow-lane ask", () => {
    const house = createHouse(new LaggingHRU(2));
    const branches = new Set<string>();
    let pending = false;
    let streak = 0;
    for (let time = 0; time <= 4 * 3600; time += PERIOD_S) {
      branches.add(run(house, time).branch);
      const state = house.engine.exportState();
      pending ||= state.pendingPowerWrites.length > 0;
      for (const room of Object.values(state.rooms)) streak = Math.max(streak, room.slowAskStreak);
    }
    expect([...branches].sort()).toEqual(["allBelow", "fluctuation", "none", "th1", "th2"]);
    expect(pending).toBe(true);
    expect(streak).toBeGreaterThan(1);
  });

  test("a fresh engine differs from one that has run, and its state is a copy", () => {
    const house = createHouse(new LaggingHRU(2));
    const fresh = house.engine.exportState();
    for (let time = 0; time <= 1800; time += PERIOD_S) run(house, time);
    expect(house.engine.exportState()).not.toEqual(fresh);
    expect(fresh.rooms["a"]?.filteredCO2).toBeNull();
  });

  test("refuses a state of an unknown version", () => {
    const house = createHouse(new LaggingHRU(2));
    const state = { ...house.engine.exportState(), version: 2 } as unknown as EngineState;
    expect(() => house.engine.importState(state)).toThrow("Unknown engine state version 2");
  });
});
