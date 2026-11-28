import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { HruVariable } from "../../../src/features/hru/hru.definitions.js";
import type { Room } from "../../../src/services/db/rooms.js";
import type { HassState } from "../../../src/services/homeAssistantClient.js";
import { silentLogger } from "../../helpers/httpRouter.js";
import { setupTempDatabase } from "../../helpers/testDb.js";

/**
 * The log the Algo CO2 simulator's replay test reads (tools/algo-co2-simulator/src/core/replay.test.ts) is made
 * here, by the real AutomaticRunner and the real log export, so the simulator always replays what the app writes.
 * If the app's log changes, this test fails until the fixture is made again:
 *
 *   UPDATE_FIXTURES=1 npx vitest run tests/services/automatic/runLogFixture.test.ts
 *
 * Two hours of a Zehnder (three levels) from 20:30, Prague time: a room passes TH2, one swings across TH1, a
 * sensor drops out for a quarter of an hour, a fourth room rises at 21:45, and the night maximum starts at 22:00.
 */

const FIXTURE = path.resolve(
  "../../../../../tools/algo-co2-simulator/src/core/fixtures/app-log.jsonl",
);
const UNIT = "zehnder";
const PERIOD_S = 10;
const DURATION_S = 2 * 3600;
const SENSOR_PERIOD_S = 60;

function unitVariables(code: string): HruVariable[] {
  const file = path.resolve(`src/features/hru/definitions/units/${code}.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { variables: HruVariable[] }).variables;
}

function minutes(hour: number, minute: number): number {
  return (hour * 60 + minute) * 60;
}

function bump(second: number, base: number, peak: number, from: number, to: number): number {
  if (second < from || second > to) return base;
  return base + (peak - base) * Math.sin((Math.PI * (second - from)) / (to - from));
}

const ROOMS = [
  {
    id: 1,
    name: "Obývák",
    valve: "number.luftator_obyvak",
    sensor: "sensor.obyvak_co2",
    co2: (s: number): number | null => bump(s, 620, 1450, minutes(20, 40), minutes(21, 40)),
  },
  {
    id: 2,
    name: "Pracovna",
    valve: "number.luftator_pracovna",
    sensor: "sensor.pracovna_co2",
    co2: (s: number): number | null => 790 + 60 * Math.sin(s / 300),
  },
  {
    id: 3,
    name: "Dětský pokoj",
    valve: "number.luftator_detsky",
    sensor: "sensor.detsky_co2",
    co2: (s: number): number | null =>
      s >= minutes(21, 0) && s < minutes(21, 15)
        ? null
        : bump(s, 600, 960, minutes(20, 35), minutes(21, 50)),
  },
  {
    id: 4,
    name: "Ložnice",
    valve: "number.luftator_loznice",
    sensor: "sensor.loznice_co2",
    co2: (s: number): number | null => bump(s, 560, 1100, minutes(21, 45), minutes(23, 45)),
  },
];

function secondOfDay(date: Date): number {
  return date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds();
}

describe("the log the simulator replays", () => {
  let cleanup: () => void;
  let previousTz: string | undefined;

  beforeAll(() => {
    // The engine runs on local time; the fixture is made in one zone wherever the test runs.
    previousTz = process.env.TZ;
    process.env.TZ = "Europe/Prague";
  });

  afterAll(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
  });

  afterEach(() => cleanup());

  it("is what the app writes today", async () => {
    const { AutomaticRunner } = await import("../../../src/services/automatic/runner.js");
    const { powerScaleFor } = await import("../../../src/services/automatic/powerScale.js");
    const { automaticLogAsJsonLines } =
      await import("../../../src/services/automatic/logExport.js");

    const variables = unitVariables(UNIT);
    const settings = { unit: UNIT, host: "", port: 502, unitId: 1 };
    const scale = powerScaleFor(variables, null)!;
    let now = new Date(2026, 10, 26, 20, 30, 0);
    const positions = new Map(ROOMS.map((room) => [room.valve, 0]));
    const unit = { power: 1 };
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
          const second = secondOfDay(now);
          const value = room.co2(second - (second % SENSOR_PERIOD_S));
          return {
            entity_id: entityId,
            state: value === null ? "unavailable" : String(Math.round(value)),
            attributes: { unit_of_measurement: "ppm" },
          };
        },
      },
      logger: silentLogger() as never,
      now: () => now,
      rooms: () => rooms,
    });

    for (let elapsed = 0; elapsed < DURATION_S; elapsed += PERIOD_S) {
      expect(await runner.tick()).toBeNull();
      now = new Date(now.getTime() + PERIOD_S * 1000);
    }
    const log = `${automaticLogAsJsonLines()}\n`;

    if (process.env.UPDATE_FIXTURES) writeFileSync(FIXTURE, log);
    expect(existsSync(FIXTURE), `${FIXTURE} is missing: run with UPDATE_FIXTURES=1`).toBe(true);
    expect(log).toBe(readFileSync(FIXTURE, "utf8"));
    // The scenario reaches what the replay has to reproduce.
    for (const kind of [
      '"kind":"build"',
      '"kind":"checkpoint"',
      '"b":"th2"',
      '"b":"th1"',
      '"sensor.detsky_co2":null',
    ]) {
      expect(log).toContain(kind);
    }
  });
});
