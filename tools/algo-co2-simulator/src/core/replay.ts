import {
  AutomaticModeEngine,
  Box,
  Building,
  Room,
  Sensor,
  Timestamp,
  Valve,
  ValveType,
} from "./engine.ts";
import type { EngineState, HRU } from "./engine.ts";
import { applyEngineParams } from "./engineParams.ts";
import type { EngineParams } from "./engineParams.ts";

/**
 * Replays a log downloaded from the app (Automatika → Deník → Stáhnout) through the engine and compares every
 * decision with the app's. The app writes the run log in
 * addon/rootfs/usr/src/app/src/services/automatic/runLog.ts: a `build` line starts a fresh engine (rooms, valves,
 * parameters), each `run` line holds what changed since the run before, in its inputs (`i`: sensor readings, the
 * power read from the unit, parameters, time zone) and in its decisions (`o`: branch, power, valve positions).
 * The engine is rebuilt the way the app builds it and given the same inputs at the same seconds; a difference
 * means the app does not run the engine as the simulator does.
 *
 * Once an hour the app adds a `checkpoint`: the engine's whole state after a run. The app prunes its records by
 * age, so the build of a long stretch may be gone; the replay then starts at the first checkpoint. A replay that
 * is already running compares its engine's state with each checkpoint it passes.
 */

interface LogBuild {
  rooms: {
    id: number;
    name: string;
    valves: string[];
    sensors: { entityId: string; attribute: string | null }[];
  }[];
  valves: Record<string, number>;
  params: EngineParams;
}

interface LogRun {
  i?: {
    s?: Record<string, number | null>;
    p?: number;
    params?: EngineParams;
    tz?: number;
  };
  o?: { b?: string; p?: number; v?: Record<string, number> };
}

interface LogCheckpoint extends LogBuild {
  sensors: Record<string, number | null>;
  power: number;
  tz: number;
  branch: string;
  powerAfter: number;
  state: EngineState;
}

type LogLine =
  | { at: string; kind: "build"; data: LogBuild }
  | { at: string; kind: "checkpoint"; data: LogCheckpoint }
  | { at: string; kind: "run"; data: LogRun }
  | { at: string; kind: string; data: unknown };

/**
 * One stretch of runs in which a decision differed. The app logs only changes, so a value it reported differently
 * stays different until either side changes it: one stretch, not a row per run.
 */
export interface ReplayMismatch {
  /** The first run of the stretch, epoch seconds. */
  at: number;
  /** The last run of the stretch. */
  until: number;
  /** Runs in the stretch. */
  runs: number;
  /** `state`: at a checkpoint, the engine's state differs from the app's. */
  field: "branch" | "power" | "valve" | "state";
  /** The valve's entity id for a valve, else null. */
  subject: string | null;
  /** The values in the first run of the stretch. */
  app: string | number | null;
  simulator: string | number | null;
}

export interface ReplayRoom {
  id: string;
  name: string;
}

/** One run as the chart draws it: each room's CO2 as the engine took it (the highest of its sensors). */
export interface ReplayPoint {
  at: number;
  co2: Record<string, number | null>;
}

export interface ReplayResult {
  /** Runs replayed and compared. */
  runs: number;
  /** Runs that matched in every decision. */
  matchingRuns: number;
  /** Engine builds (activation, a rebuild after a gap, changed rooms). */
  builds: number;
  /** Checkpoints the replay started from, because their stretch's build was already pruned. */
  checkpointStarts: number;
  /** Checkpoints whose engine state the running replay compared. */
  checkpointsChecked: number;
  /** Runs before the first build or checkpoint of the file: nothing to start them from. */
  skippedRuns: number;
  /** Lines that are not valid JSON or not a log line. */
  badLines: number;
  from: number | null;
  to: number | null;
  /** The stretches with a difference, up to `MAX_MISMATCHES`; `mismatchCount` counts them all. */
  mismatches: ReplayMismatch[];
  mismatchCount: number;
  rooms: ReplayRoom[];
  points: ReplayPoint[];
  /** The parameters of the last build, for the TH1 and TH2 lines. */
  params: EngineParams | null;
}

export const MAX_MISMATCHES = 1000;
const SECONDS_PER_DAY = 86400;

/** The engine's HRU as the app gives it: the power read from the unit, and what the engine asked for. */
class ReplayHru implements HRU {
  power = 0;

  getPower(): number {
    return this.power;
  }

  setPower(power: number): void {
    this.power = power;
  }
}

interface Segment {
  engine: AutomaticModeEngine;
  hru: ReplayHru;
  sensors: Map<string, Sensor>;
  valves: Map<string, Valve>;
  rooms: { id: string; room: Room }[];
  /** The power read from the unit before the last run; the app sets it again before every run. */
  readBack: number;
  tz: number;
  app: { branch: string | null; power: number | null; valves: Map<string, number> };
}

/** The local second of the day the app ran at: it takes the time of day from the add-on's clock. */
export function localSecondOfDay(epochSecond: number, timezoneOffsetMinutes: number): number {
  const local = epochSecond - timezoneOffsetMinutes * 60;
  return ((local % SECONDS_PER_DAY) + SECONDS_PER_DAY) % SECONDS_PER_DAY;
}

function parseLines(text: string): { lines: LogLine[]; badLines: number } {
  const lines: LogLine[] = [];
  let badLines = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const line = JSON.parse(raw) as LogLine;
      if (typeof line?.at === "string" && typeof line.kind === "string") lines.push(line);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { lines, badLines };
}

/** A fresh engine as the app's AutomaticRunner builds it: one box, supply valves, the logged start positions. */
function buildSegment(build: LogBuild): Segment {
  const sensors = new Map<string, Sensor>();
  const valves = new Map<string, Valve>();
  const rooms = build.rooms.map((logRoom) => {
    const roomSensors = logRoom.sensors.map(({ entityId }) => {
      const sensor = new Sensor(entityId);
      sensors.set(entityId, sensor);
      return sensor;
    });
    const room = new Room(String(logRoom.id), roomSensors);
    for (const entityId of logRoom.valves) {
      const valve = new Valve(entityId, 0, room, ValveType.Supply);
      valve.value = build.valves[entityId] ?? 0;
      valves.set(entityId, valve);
    }
    return { id: String(logRoom.id), room };
  });
  const hru = new ReplayHru();
  const engine = new AutomaticModeEngine(
    new Building(
      rooms.map(({ room }) => room),
      [new Box([...valves.values()])],
    ),
    hru,
    { info: () => undefined },
  );
  applyEngineParams(engine, build.params);
  return {
    engine,
    hru,
    sensors,
    valves,
    rooms,
    readBack: 0,
    tz: 0,
    app: { branch: null, power: null, valves: new Map(Object.entries(build.valves)) },
  };
}

/** An engine continued from a checkpoint, as if the replay had run up to it. */
function checkpointSegment(checkpoint: LogCheckpoint): Segment {
  const segment = buildSegment(checkpoint);
  for (const [entityId, value] of Object.entries(checkpoint.sensors)) {
    const sensor = segment.sensors.get(entityId);
    if (sensor) sensor.co2 = value;
  }
  segment.readBack = checkpoint.power;
  segment.tz = checkpoint.tz;
  segment.app.branch = checkpoint.branch;
  segment.app.power = checkpoint.powerAfter;
  segment.engine.importState(checkpoint.state);
  return segment;
}

export function replayAppLog(text: string): ReplayResult {
  const { lines, badLines } = parseLines(text);
  const result: ReplayResult = {
    runs: 0,
    matchingRuns: 0,
    builds: 0,
    checkpointStarts: 0,
    checkpointsChecked: 0,
    skippedRuns: 0,
    badLines,
    from: null,
    to: null,
    mismatches: [],
    mismatchCount: 0,
    rooms: [],
    points: [],
    params: null,
  };
  const roomNames = new Map<string, string>();
  let segment: Segment | null = null;

  /** The stretches still going on, by field and valve. */
  let open = new Map<string, ReplayMismatch>();
  let seen = new Map<string, ReplayMismatch>();

  /** A difference in this run: it starts a stretch, or extends the one the run before had. */
  function mismatch(
    at: number,
    field: ReplayMismatch["field"],
    subject: string | null,
    app: ReplayMismatch["app"],
    simulator: ReplayMismatch["simulator"],
  ): void {
    const key = `${field}|${subject ?? ""}`;
    const running = open.get(key);
    if (running) {
      running.until = at;
      running.runs += 1;
      seen.set(key, running);
      return;
    }
    const entry: ReplayMismatch = { at, until: at, runs: 1, field, subject, app, simulator };
    result.mismatchCount += 1;
    if (result.mismatches.length < MAX_MISMATCHES) result.mismatches.push(entry);
    seen.set(key, entry);
  }

  for (const line of lines) {
    const at = Math.floor(Date.parse(line.at) / 1000);
    if (!Number.isFinite(at)) continue;

    if (line.kind === "build") {
      const build = line.data as LogBuild;
      segment = buildSegment(build);
      open = new Map();
      result.builds += 1;
      result.params = build.params;
      for (const room of build.rooms) roomNames.set(String(room.id), room.name);
      continue;
    }
    if (line.kind === "checkpoint") {
      const checkpoint = line.data as LogCheckpoint;
      if (segment) {
        // Already running: the replay's engine must have reached the very state the app saved.
        result.checkpointsChecked += 1;
        if (JSON.stringify(segment.engine.exportState()) !== JSON.stringify(checkpoint.state)) {
          result.mismatchCount += 1;
          if (result.mismatches.length < MAX_MISMATCHES) {
            result.mismatches.push({
              at,
              until: at,
              runs: 1,
              field: "state",
              subject: null,
              app: "uložený stav",
              simulator: "jiný stav",
            });
          }
        }
        continue;
      }
      segment = checkpointSegment(checkpoint);
      open = new Map();
      result.checkpointStarts += 1;
      result.params = checkpoint.params;
      for (const room of checkpoint.rooms) roomNames.set(String(room.id), room.name);
      continue;
    }
    if (line.kind !== "run") continue;
    if (!segment) {
      result.skippedRuns += 1;
      continue;
    }

    const run = line.data as LogRun;
    const inputs = run.i ?? {};
    for (const [entityId, value] of Object.entries(inputs.s ?? {})) {
      const sensor = segment.sensors.get(entityId);
      if (sensor) sensor.co2 = value;
    }
    if (inputs.p !== undefined) segment.readBack = inputs.p;
    if (inputs.params) applyEngineParams(segment.engine, inputs.params);
    if (inputs.tz !== undefined) segment.tz = inputs.tz;

    const outputs = run.o ?? {};
    if (outputs.b !== undefined) segment.app.branch = outputs.b;
    if (outputs.p !== undefined) segment.app.power = outputs.p;
    for (const [entityId, value] of Object.entries(outputs.v ?? {})) {
      segment.app.valves.set(entityId, value);
    }

    // The app reads the unit's power before every run; the engine's own request does not carry over.
    segment.hru.power = segment.readBack;
    const report = segment.engine.run(new Timestamp(at, localSecondOfDay(at, segment.tz)));

    seen = new Map();
    if (report.branch !== segment.app.branch) {
      mismatch(at, "branch", null, segment.app.branch, report.branch);
    }
    if (report.powerAfter !== segment.app.power) {
      mismatch(at, "power", null, segment.app.power, report.powerAfter);
    }
    for (const [entityId, valve] of segment.valves) {
      const app = segment.app.valves.get(entityId) ?? null;
      if (valve.value !== app) mismatch(at, "valve", entityId, app, valve.value);
    }
    // A stretch ends at the first run that agrees again.
    open = seen;
    result.runs += 1;
    if (seen.size === 0) result.matchingRuns += 1;
    result.from ??= at;
    result.to = at;
    result.points.push({
      at,
      co2: Object.fromEntries(segment.rooms.map(({ id, room }) => [id, room.getCO2()])),
    });
  }

  result.rooms = [...roomNames].map(([id, name]) => ({ id, name }));
  return result;
}
