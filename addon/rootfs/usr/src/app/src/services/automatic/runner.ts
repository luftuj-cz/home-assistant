import {
  AutomaticModeEngine,
  Box,
  Building,
  type HRU,
  Room as EngineRoom,
  type RunReport,
  Sensor,
  Timestamp,
  Valve,
  ValveType,
} from "@luftator/algo-co2";
import type { Logger } from "pino";
import type { ValveSnapshot } from "../../core/valveManager.js";
import type { HruVariable } from "../../features/hru/hru.definitions.js";
import type { CachedHruRead } from "../../features/hru/hru.service.js";
import type { HruSettings } from "../../types/index.js";
import { appendJournal, type JournalKind } from "../db/automaticJournal.js";
import {
  type AutomaticSample,
  appendSample,
  type RoomSample,
  SAMPLE_INTERVAL_SECONDS,
} from "../db/automaticSamples.js";
import { appendRun } from "../db/automaticRuns.js";
import { listRooms, type Room } from "../db/rooms.js";
import { listValveDefaults, type ValveDefault } from "../db/valveDefaults.js";
import { UnknownValveError } from "../../shared/errors/apiErrors.js";
import { applyEngineParams, type EngineParams, readEngineParams } from "./engineParams.js";
import { getEffectiveParameters, getMaxReadingAgeSeconds } from "./parameters.js";
import { type PowerScale, powerScaleFor } from "./powerScale.js";
import { type ReadingProblem, readingFrom } from "./readings.js";
import { type RunRecord, RunRecorder } from "./runLog.js";
import type { HassState } from "../homeAssistantClient.js";

/**
 * Why the runner writes default positions: a stretch started, automatic control entered the safe state, or the
 * user set a default while it was active.
 */
export type DefaultsCause = "takeover" | "safeState" | "changed";

/** Why automatic control is the active source but cannot run. */
export type CannotRunReason = "noRooms" | "noReadings" | "noPowerMax" | "hruUnavailable";

/**
 * A cached HRU read older than this counts as no read. The monitor polls every 10 s and the cache keeps the last
 * successful read, so a single failed poll does not stop automatic control: only a minute without one does.
 */
const HRU_READ_MAX_AGE_MS = 60_000;

/**
 * After writing a valve, how long Home Assistant may keep reporting the old position before the runner writes it
 * again. Devices report a new position late (about 14 s seen on a LUFTaTOR Control); twice that, and a device that
 * never gets there is still written again.
 */
const VALVE_REPORT_GRACE_MS = 30_000;

/**
 * Writes of the same position to a valve that keeps reporting the same other position, before the runner stops: a
 * valve controller that is off while Home Assistant keeps its last state would otherwise be written (and journalled)
 * every minute for ever. A valve that moves again, or a new engine position, starts over.
 */
const VALVE_MAX_UNREPORTED_WRITES = 3;

/** How often the run log saves the engine's state, so a replay can start there once older records are pruned. */
const CHECKPOINT_INTERVAL_S = 3600;

export interface RunnerValves {
  getSnapshot(): Promise<ValveSnapshot[]>;
  setValue(entityId: string, value: number): Promise<ValveSnapshot>;
}

export interface RunnerHru {
  getCachedRead(): CachedHruRead | null;
  getResolvedConfiguration(): { settings: HruSettings; unit: { variables: HruVariable[] } } | null;
  writeValues(data: Record<string, number>): Promise<void>;
}

export interface RunnerSensors {
  get(entityId: string): HassState | null | undefined;
  /** When the value last changed, in ms, when the store tracks it. */
  changedAt?(entityId: string, attribute: string | null): number | undefined;
}

export interface RunnerDeps {
  valves: RunnerValves;
  hru: RunnerHru;
  sensors: RunnerSensors;
  logger: Logger;
  now?: () => Date;
  journal?: (kind: JournalKind, data: unknown, at: Date) => void;
  /** Where the minute samples for the charts go; replaceable in tests. */
  samples?: (sample: AutomaticSample) => void;
  /** Where the run log for the simulator's replay goes (epoch seconds); replaceable in tests. */
  runs?: (at: number, record: RunRecord) => void;
  /** The set-up rooms come from here; replaceable in tests. */
  rooms?: () => Room[];
  /** The default positions of valves outside the set-up rooms come from here; replaceable in tests. */
  valveDefaults?: () => ValveDefault[];
}

export interface SensorStatus {
  entityId: string;
  attribute: string | null;
  ppm: number | null;
  problem: ReadingProblem | null;
  ageSeconds: number | null;
}

export type RoomCondition = "belowTh1" | "aboveTh1" | "aboveTh2" | "noReading";

export interface RoomStatus {
  id: number;
  name: string;
  setUp: boolean;
  co2: number | null;
  filteredCo2: number | null;
  condition: RoomCondition | null;
  inCooldown: boolean;
  valves: { entityId: string; position: number | null }[];
  sensors: SensorStatus[];
}

export interface PowerStatus {
  before: number;
  after: number;
  max: number;
  unit: { before: number; after: number; max: number } | null;
}

export interface AutomaticStatus {
  active: boolean;
  reason: CannotRunReason | null;
  startedAt: string | null;
  lastRunAt: string | null;
  /** Local time of day the engine used, HH:MM:SS. */
  engineTime: string | null;
  branch: RunReport["branch"] | null;
  fluctuationActive: boolean;
  powerReview: RunReport["powerReview"];
  power: PowerStatus | null;
  rooms: RoomStatus[];
  lockedValves: { entityId: string; roomId: number; roomName: string }[];
}

interface EngineSetup {
  engine: AutomaticModeEngine;
  hru: RunnerHruAdapter;
  rooms: Room[];
  engineRooms: Map<number, EngineRoom>;
  sensors: Map<string, Sensor>;
  valves: Map<string, Valve>;
}

/** The engine's synchronous HRU over the latest read; writes are made by the runner after `run()`. */
class RunnerHruAdapter implements HRU {
  power = 0;
  requested: number | null = null;

  getPower(): number {
    return this.power;
  }

  setPower(power: number): void {
    this.requested = power;
    this.power = power;
  }
}

function sensorKey(entityId: string): string {
  return entityId;
}

function engineRoomId(room: Room): string {
  return String(room.id);
}

function timeOfDay(date: Date): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

/**
 * The unit value for an engine power: rounded to the unit's step, but never above the day or night maximum. With
 * levels, the night maximum 5 lies between level 1 (3.33) and level 2 (6.67); rounding to the nearest would run
 * the unit above it all night. Written, shown and sampled the same way.
 */
function unitPower(scale: PowerScale, power: number, maxPower: number): number {
  return Math.min(scale.toUnit(power), scale.atMost(maxPower));
}

function position(snapshot: ValveSnapshot | undefined): number | null {
  if (!snapshot) return null;
  const value = Number(snapshot.state);
  return Number.isFinite(value) ? value : null;
}

function numericAttribute(snapshot: ValveSnapshot, name: string): number | undefined {
  const value = Number(snapshot.attributes?.[name]);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Whether a reported position is where a write of `target` puts the valve. A valve rounds to its step (5° on a
 * LUFTaTOR Control), so a 33° parameter reads back as 35°; comparing exactly would write it again for ever.
 */
function reportedAt(snapshot: ValveSnapshot, reported: number, target: number): boolean {
  const step = numericAttribute(snapshot, "step") ?? 0;
  return Math.abs(reported - target) < Math.max(step, Number.EPSILON);
}

/**
 * Runs LUFTaTOR Algo CO2 against the set-up rooms. It has no timer: the scheduler activates it when automatic
 * control becomes the active source, ticks it every 10 s, and deactivates it when another source wins. Each
 * activation starts a fresh engine from the real valve positions, as the engine's README requires after a pause.
 */
export class AutomaticRunner {
  private setup: EngineSetup | null = null;
  private needsRebuild = false;
  private startedAt: Date | null = null;
  private lastRunAt: Date | null = null;
  private lastReport: RunReport | null = null;
  private reason: CannotRunReason | null = null;
  /** Valve positions read when the engine was built or written since; a valve missing here is written next run. */
  private readonly lastKnownPositions = new Map<string, number>();
  /** Valves whose last write failed: logged once until a write succeeds, not on every tick. */
  private readonly failingValves = new Set<string>();
  /**
   * The runner's last successful write per valve, for the grace before Home Assistant reports it: the position,
   * when, how many writes of it in a row, and the position the valve reported before the last one.
   */
  private readonly writtenAt = new Map<
    string,
    { value: number; at: number; attempts: number; seen: number | null }
  >();
  /** The engine's position per valve on the previous run: unchanged means a write puts back a moved valve. */
  private readonly engineWanted = new Map<string, number>();
  /** Valves given up on after `VALVE_MAX_UNREPORTED_WRITES`, warned about once. */
  private readonly unreportedValves = new Set<string>();
  /** A pass over every default is due for this cause: set on takeover and on entering the safe state. */
  private defaultsDue: DefaultsCause | null = null;
  /** Single defaults still to write, a changed one or a failed write, with the cause they were due for. */
  private readonly pendingDefaults = new Map<string, DefaultsCause>();
  /** Defaults whose last write failed: logged once, as `failingValves`. */
  private readonly failingDefaults = new Set<string>();
  /** Every build and run, as changes, for replaying in the simulator. */
  private readonly runLog = new RunRecorder((at, record) => {
    try {
      (this.deps.runs ?? appendRun)(at, record);
    } catch (error) {
      this.deps.logger.warn({ error }, "Automatic control: could not store a run for the log");
    }
  });
  /** When the last build or checkpoint of the run log was, epoch seconds. */
  private lastCheckpointAt = 0;
  /** The minute of the last chart sample, so a minute gets one. */
  private lastSampleMinute: number | null = null;
  /** Bumped by `deactivate()`, so a tick still writing when another source took over stops writing. */
  private generation = 0;
  private readonly sensorStatus = new Map<string, SensorStatus>();
  private writtenPower: { unitValue: number; at: number } | null = null;
  private scale: PowerScale | null = null;
  /** Read from the settings when an engine is built, not at construction (the database may not be up yet). */
  private params: EngineParams | null = null;

  constructor(private readonly deps: RunnerDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private journal(kind: JournalKind, data: unknown): void {
    try {
      (this.deps.journal ?? appendJournal)(kind, data, this.now());
    } catch (error) {
      this.deps.logger.warn({ error, kind }, "Automatic control: could not write the journal");
    }
  }

  private rooms(): Room[] {
    return (this.deps.rooms ?? listRooms)();
  }

  /** True when at least one room has a sensor and a valve: only then does time without a schedule event run it. */
  hasSetUpRooms(): boolean {
    return this.rooms().some((room) => room.setUp);
  }

  isActive(): boolean {
    return this.startedAt !== null;
  }

  getReason(): CannotRunReason | null {
    return this.isActive() ? this.reason : null;
  }

  /** Starts a stretch of automatic control. No-op while active. */
  async activate(): Promise<void> {
    if (this.isActive()) return;
    this.startedAt = this.now();
    this.reason = null;
    this.lastReport = null;
    // Whatever the previous source left on the valves outside the rooms goes back to their defaults.
    this.defaultsDue = "takeover";
    await this.build();
    this.journal("start", { rooms: this.setup?.rooms.map((room) => room.name) ?? [] });
    this.deps.logger.info("Automatic control: started");
  }

  /** Ends the stretch; `source` names what took over, for the journal. */
  deactivate(source?: string): void {
    if (!this.isActive()) return;
    this.generation += 1;
    this.setup = null;
    this.startedAt = null;
    this.reason = null;
    this.lastReport = null;
    this.writtenPower = null;
    // Another source moves the valves now; the next stretch reads them again.
    this.lastKnownPositions.clear();
    this.failingValves.clear();
    this.writtenAt.clear();
    this.engineWanted.clear();
    this.unreportedValves.clear();
    this.defaultsDue = null;
    this.pendingDefaults.clear();
    this.failingDefaults.clear();
    this.journal("stop", { source: source ?? null });
    this.deps.logger.info({ source }, "Automatic control: stopped");
  }

  /** The rooms changed: the next tick builds a fresh engine. */
  roomsChanged(): void {
    this.needsRebuild = true;
  }

  /** The user set or cleared a valve's default: a running stretch writes it on the next tick. */
  valveDefaultChanged(entityId: string): void {
    if (!this.isActive()) return;
    this.pendingDefaults.set(entityId, "changed");
  }

  /** The parameters changed: the running engine takes them at once, keeping its timers. */
  parametersChanged(): void {
    this.params = getEffectiveParameters();
    if (this.setup) applyEngineParams(this.setup.engine, this.params);
  }

  private async build(): Promise<void> {
    this.needsRebuild = false;
    this.params = getEffectiveParameters();
    const rooms = this.rooms().filter((room) => room.setUp);
    const engineRooms = new Map<number, EngineRoom>();
    const sensors = new Map<string, Sensor>();
    const valves = new Map<string, Valve>();
    // Positions from an earlier engine may be out of date; a valve without a fresh one is written on the first run.
    this.lastKnownPositions.clear();
    this.writtenAt.clear();
    this.engineWanted.clear();
    this.unreportedValves.clear();

    let snapshot: ValveSnapshot[] = [];
    try {
      snapshot = await this.deps.valves.getSnapshot();
    } catch (error) {
      this.deps.logger.warn({ error }, "Automatic control: no valve snapshot to start from");
    }
    const byId = new Map(snapshot.map((valve) => [valve.entity_id, valve]));

    for (const room of rooms) {
      const roomSensors = room.sensors.map((source) => {
        const sensor = new Sensor(sensorKey(source.entityId));
        sensors.set(source.entityId, sensor);
        return sensor;
      });
      const engineRoom = new EngineRoom(engineRoomId(room), roomSensors);
      engineRooms.set(room.id, engineRoom);
      for (const entityId of room.valves) {
        const valve = new Valve(entityId, 0, engineRoom, ValveType.Supply);
        const real = position(byId.get(entityId));
        if (real !== null) {
          valve.value = real;
          this.lastKnownPositions.set(entityId, real);
        }
        valves.set(entityId, valve);
        this.engineWanted.set(entityId, valve.value);
      }
    }

    const hru = new RunnerHruAdapter();
    const engine = new AutomaticModeEngine(
      new Building([...engineRooms.values()], [new Box([...valves.values()])]),
      hru,
      { info: (message: string) => this.deps.logger.debug({ message }, "Algo CO2") },
    );
    applyEngineParams(engine, this.params);
    this.setup = { engine, hru, rooms, engineRooms, sensors, valves };
    this.lastCheckpointAt = Math.floor(this.now().getTime() / 1000);
    this.runLog.build(this.lastCheckpointAt, {
      rooms: this.logRooms(rooms),
      valves: Object.fromEntries([...valves].map(([entityId, valve]) => [entityId, valve.value])),
      params: readEngineParams(engine),
    });
  }

  /** The rooms as the run log keeps them. */
  private logRooms(rooms: Room[]) {
    return rooms.map((room) => ({
      id: room.id,
      name: room.name,
      valves: room.valves,
      sensors: room.sensors.map(({ entityId, attribute }) => ({ entityId, attribute })),
    }));
  }

  private updateReadings(setup: EngineSetup, now: Date): boolean {
    const maxAge = getMaxReadingAgeSeconds();
    let any = false;
    this.sensorStatus.clear();
    for (const room of setup.rooms) {
      for (const source of room.sensors) {
        const reading = readingFrom(
          this.deps.sensors.get(source.entityId),
          source.attribute,
          now.getTime(),
          maxAge,
          this.deps.sensors.changedAt?.(source.entityId, source.attribute),
        );
        const sensor = setup.sensors.get(source.entityId);
        if (sensor) sensor.co2 = reading.ppm;
        if (reading.ppm !== null) any = true;
        this.sensorStatus.set(source.entityId, {
          entityId: source.entityId,
          attribute: source.attribute,
          ppm: reading.ppm,
          problem: reading.problem ?? null,
          ageSeconds: reading.ageSeconds === undefined ? null : Math.round(reading.ageSeconds),
        });
      }
    }
    return any;
  }

  /** The unit's current power on the engine's scale, or null without a usable read. */
  private currentPower(
    scale: PowerScale,
    nowMs: number,
  ): { power: number; unitValue: number } | null {
    const cached = this.deps.hru.getCachedRead();
    if (!cached || nowMs - cached.fetchedAt > HRU_READ_MAX_AGE_MS) return null;
    let unitValue = cached.result.values[scale.variable];
    if (unitValue === undefined || !Number.isFinite(unitValue)) return null;
    // A write the monitor has not read back yet: the unit has it, the cache does not.
    if (this.writtenPower && this.writtenPower.at > cached.fetchedAt) {
      unitValue = this.writtenPower.unitValue;
    }
    return { power: scale.fromUnit(unitValue), unitValue };
  }

  private setReason(reason: CannotRunReason | null): void {
    if (reason === this.reason) return;
    this.journal("cannotRun", { reason, previous: this.reason });
    if (reason) this.deps.logger.warn({ reason }, "Automatic control cannot run");
    // Entering the safe state puts the valves outside the rooms back, e.g. after an automation closed them. A
    // takeover pass still due keeps its cause.
    if (reason !== null && this.reason === null) this.defaultsDue ??= "safeState";
    else this.deps.logger.info({ previous: this.reason }, "Automatic control can run again");
    // A stretch that could not run starts again from a fresh engine.
    if (reason === null && this.reason !== null) this.needsRebuild = true;
    this.reason = reason;
  }

  /**
   * One run. Returns the reason automatic control cannot run, or null when it ran. The caller applies the safe
   * state while a reason is returned.
   */
  async tick(): Promise<CannotRunReason | null> {
    if (!this.isActive()) await this.activate();
    if (this.needsRebuild || !this.setup) await this.build();
    const generation = this.generation;
    const setup = this.setup!;
    const now = this.now();

    const config = this.deps.hru.getResolvedConfiguration();
    this.scale = config ? powerScaleFor(config.unit.variables, config.settings) : null;
    const hasReading = this.updateReadings(setup, now);
    const current = this.scale ? this.currentPower(this.scale, now.getTime()) : null;

    let reason: CannotRunReason | null = null;
    if (setup.rooms.length === 0) reason = "noRooms";
    else if (!this.scale) reason = "noPowerMax";
    else if (!current) reason = "hruUnavailable";
    else if (!hasReading) reason = "noReadings";
    this.setReason(reason);
    // Before the early return: the defaults apply in the safe state too.
    await this.writeDefaults(setup, generation);
    if (generation !== this.generation) return null;
    // Clearing a reason marks a rebuild (setReason): the engine did not run meanwhile, and its timers would
    // describe the house before the gap.
    if (reason) return reason;
    if (this.needsRebuild) {
      await this.build();
      return this.tick();
    }

    const scale = this.scale!;
    const { engine, hru } = setup;
    hru.power = current!.power;
    hru.requested = null;
    this.params ??= getEffectiveParameters();
    engine.hruPowerStep = scale.effectiveStep(this.params.hruPowerStep);

    const secondOfDay = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const previousBranch = this.lastReport?.branch ?? null;
    const epochSecond = Math.floor(now.getTime() / 1000);
    const runParams = readEngineParams(engine);
    const report = engine.run(new Timestamp(epochSecond, secondOfDay));
    this.lastReport = report;
    this.lastRunAt = now;
    const runState = {
      sensors: new Map([...setup.sensors].map(([entityId, sensor]) => [entityId, sensor.co2])),
      power: current!.power,
      params: runParams,
      tz: now.getTimezoneOffset(),
      branch: report.branch,
      powerAfter: report.powerAfter,
      valves: new Map([...setup.valves].map(([entityId, valve]) => [entityId, valve.value])),
    };
    this.runLog.run(epochSecond, runState);
    if (epochSecond - this.lastCheckpointAt >= CHECKPOINT_INTERVAL_S) {
      this.lastCheckpointAt = epochSecond;
      this.runLog.checkpoint(epochSecond, {
        rooms: this.logRooms(setup.rooms),
        valves: Object.fromEntries(runState.valves),
        params: runParams,
        sensors: Object.fromEntries(runState.sensors),
        power: runState.power,
        tz: runState.tz,
        branch: runState.branch,
        powerAfter: runState.powerAfter,
        state: engine.exportState(),
      });
    }

    const moved = await this.writeValves(setup, generation);
    if (generation !== this.generation) return null;
    const power = await this.writePower(scale, hru, current!.unitValue, report.maxPower);

    const rooms = this.roomSummary(setup);
    if (report.branch !== previousBranch) {
      this.journal("branch", { from: previousBranch, to: report.branch, rooms });
    }
    if (moved.length > 0) this.journal("valves", { valves: moved, rooms });
    if (report.powerAfter !== report.powerBefore || power) {
      this.journal("power", {
        before: report.powerBefore,
        after: report.powerAfter,
        unit: power,
        review: report.powerReview,
        rooms,
      });
    }
    this.recordSample(setup, report, scale, now);
    return null;
  }

  /** The first run of each minute stores what the charts draw; runs that cannot happen leave a gap. */
  private recordSample(setup: EngineSetup, report: RunReport, scale: PowerScale, now: Date): void {
    const minute = Math.floor(now.getTime() / 1000 / SAMPLE_INTERVAL_SECONDS);
    if (minute === this.lastSampleMinute) return;
    this.lastSampleMinute = minute;
    const rooms: Record<string, RoomSample> = {};
    for (const room of setup.rooms) {
      const co2 = setup.engineRooms.get(room.id)?.getCO2() ?? null;
      const filtered = setup.engine.getFilteredCO2(engineRoomId(room));
      rooms[String(room.id)] = [
        co2 === null ? null : Math.round(co2),
        filtered === null ? null : Math.round(filtered),
      ];
    }
    try {
      (this.deps.samples ?? appendSample)({
        at: minute * SAMPLE_INTERVAL_SECONDS,
        power: Math.round(report.powerAfter * 100) / 100,
        unit: unitPower(scale, report.powerAfter, report.maxPower),
        rooms,
      });
    } catch (error) {
      this.deps.logger.warn({ error }, "Automatic control: could not store a chart sample");
    }
  }

  /**
   * Puts every valve of the set-up rooms where the engine wants it: a new engine position, or a valve someone moved in
   * Home Assistant (by hand, an automation). The position found is not given to the engine. A valve just written gets
   * `VALVE_REPORT_GRACE_MS` to report it before the same position is written again.
   */
  private async writeValves(setup: EngineSetup, generation: number) {
    const moved: { entityId: string; from: number | null; to: number; corrected?: true }[] = [];
    let reported = new Map<string, ValveSnapshot>();
    try {
      reported = new Map((await this.deps.valves.getSnapshot()).map((v) => [v.entity_id, v]));
    } catch (error) {
      // Without the snapshot the run goes by the positions it knows, as before.
      this.deps.logger.debug({ error }, "Automatic control: no valve snapshot for this run");
    }
    const nowMs = this.now().getTime();
    for (const [entityId, valve] of setup.valves) {
      // Another source took over while this run was writing: its values stay.
      if (generation !== this.generation) break;
      const target = valve.value;
      // The engine did not change its mind since the last run: a write puts back a valve moved outside it.
      const corrected = this.engineWanted.get(entityId) === target;
      this.engineWanted.set(entityId, target);
      const believed = this.lastKnownPositions.get(entityId) ?? null;
      const snapshot = reported.get(entityId);
      const found = position(snapshot);
      const known = found ?? believed;
      if (known === target || (snapshot && found !== null && reportedAt(snapshot, found, target))) {
        if (known !== null) this.lastKnownPositions.set(entityId, known);
        this.unreportedValves.delete(entityId);
        continue;
      }
      if (known !== null) this.lastKnownPositions.set(entityId, known);
      const written = this.writtenAt.get(entityId);
      const sameWrite = written?.value === target;
      // Written moments ago; Home Assistant has not reported it yet. A clock set back does not stretch the wait.
      if (sameWrite && nowMs >= written.at && nowMs - written.at < VALVE_REPORT_GRACE_MS) continue;
      // Written several times and the valve still reports the same other position: it is not listening.
      if (sameWrite && written.attempts >= VALVE_MAX_UNREPORTED_WRITES && known === written.seen) {
        if (!this.unreportedValves.has(entityId)) {
          this.unreportedValves.add(entityId);
          this.deps.logger.warn(
            { entityId, target, reported: known, attempts: written.attempts },
            "Automatic control: a valve does not report the position written to it, writing it stops until it moves",
          );
        }
        continue;
      }
      try {
        await this.deps.valves.setValue(entityId, target);
        this.lastKnownPositions.set(entityId, target);
        this.writtenAt.set(entityId, {
          value: target,
          at: nowMs,
          attempts: sameWrite && known === written.seen ? written.attempts + 1 : 1,
          seen: known,
        });
        this.unreportedValves.delete(entityId);
        this.failingValves.delete(entityId);
        moved.push({
          entityId,
          from: known,
          to: target,
          ...(corrected && known !== null ? { corrected: true } : {}),
        });
      } catch (error) {
        // Left as it is, so the next tick tries again; logged once, an unavailable valve fails every tick.
        if (this.failingValves.has(entityId)) {
          this.deps.logger.debug(
            { error, entityId },
            "Automatic control: still cannot move a valve",
          );
        } else {
          this.failingValves.add(entityId);
          this.deps.logger.error({ error, entityId }, "Automatic control: could not move a valve");
        }
      }
    }
    return moved;
  }

  /**
   * Writes the default positions that are due: all of them after a takeover or on entering the safe state, single
   * ones after a change or a failed write. Only valves outside the set-up rooms with a default, and only where Home
   * Assistant reports another position. A failed write stays due for the next tick; a valve Home Assistant does
   * not know is dropped.
   */
  private async writeDefaults(setup: EngineSetup, generation: number): Promise<void> {
    const cause = this.defaultsDue;
    if (cause === null && this.pendingDefaults.size === 0) return;
    this.defaultsDue = null;

    let defaults: ValveDefault[];
    let snapshot: ValveSnapshot[];
    try {
      defaults = (this.deps.valveDefaults ?? listValveDefaults)();
      snapshot = await this.deps.valves.getSnapshot();
    } catch (error) {
      this.deps.logger.warn({ error }, "Automatic control: cannot write the default positions now");
      if (cause) this.defaultsDue = cause;
      return;
    }

    const due = new Map<string, DefaultsCause>();
    for (const { entityId } of defaults) {
      const pending = this.pendingDefaults.get(entityId);
      if (cause || pending) due.set(entityId, cause ?? pending!);
    }
    // A pending default that was cleared since has nothing to write.
    this.pendingDefaults.clear();

    const byId = new Map(snapshot.map((valve) => [valve.entity_id, valve]));
    const written: { entityId: string; from: number | null; to: number }[] = [];
    let writtenCause: DefaultsCause | null = null;
    for (const { entityId, position: target } of defaults) {
      const dueFor = due.get(entityId);
      // The engine holds the valves of set-up rooms; their defaults wait until they leave.
      if (!dueFor || setup.valves.has(entityId)) continue;
      if (generation !== this.generation) return;
      const current = position(byId.get(entityId));
      if (current === target) continue;
      try {
        await this.deps.valves.setValue(entityId, target);
        this.failingDefaults.delete(entityId);
        written.push({ entityId, from: current, to: target });
        writtenCause ??= dueFor;
      } catch (error) {
        const known = !(error instanceof UnknownValveError);
        if (known) this.pendingDefaults.set(entityId, dueFor);
        if (this.failingDefaults.has(entityId)) continue;
        this.failingDefaults.add(entityId);
        this.deps.logger.error(
          { error, entityId, retry: known },
          "Automatic control: could not write a valve's default position",
        );
      }
    }

    if (written.length > 0) {
      this.deps.logger.info(
        { cause: writtenCause, valves: written },
        "Automatic control: default positions written",
      );
      this.journal("defaults", { cause: writtenCause, valves: written });
    }
  }

  /** Writes the power the engine asked for, as `unitPower` converts it. */
  private async writePower(
    scale: PowerScale,
    hru: RunnerHruAdapter,
    currentUnit: number,
    maxPower: number,
  ) {
    if (hru.requested === null) return null;
    const unitValue = unitPower(scale, hru.requested, maxPower);
    if (unitValue === currentUnit) return null;
    try {
      await this.deps.hru.writeValues({ [scale.variable]: unitValue });
      this.writtenPower = { unitValue, at: this.now().getTime() };
      return { from: currentUnit, to: unitValue };
    } catch (error) {
      // The engine reads the old power back and asks again on its own.
      this.deps.logger.error({ error, unitValue }, "Automatic control: could not write the power");
      return null;
    }
  }

  private roomSummary(setup: EngineSetup) {
    return setup.rooms.map((room) => {
      const id = engineRoomId(room);
      return {
        id: room.id,
        name: room.name,
        co2: setup.engineRooms.get(room.id)?.getCO2() ?? null,
        filtered: setup.engine.getFilteredCO2(id),
        aboveTh1: this.lastReport?.roomsAboveTh1.includes(id) ?? false,
        aboveTh2: this.lastReport?.roomsAboveTh2.includes(id) ?? false,
      };
    });
  }

  /**
   * Every valve of a set-up room, while automatic control runs. None while it cannot run: the safe state leaves the
   * valves alone, so the user may move them.
   */
  lockedValves(): AutomaticStatus["lockedValves"] {
    if (!this.isActive() || this.reason !== null) return [];
    return this.rooms()
      .filter((room) => room.setUp)
      .flatMap((room) =>
        room.valves.map((entityId) => ({ entityId, roomId: room.id, roomName: room.name })),
      );
  }

  status(): AutomaticStatus {
    const report = this.isActive() ? this.lastReport : null;
    const setup = this.isActive() ? this.setup : null;
    const scale = this.scale;
    const rooms: RoomStatus[] = this.rooms().map((room) => {
      const id = engineRoomId(room);
      const engineRoom = setup?.engineRooms.get(room.id);
      const co2 = engineRoom?.getCO2() ?? null;
      let condition: RoomCondition | null = null;
      if (report && engineRoom) {
        if (!report.roomsWithReading.includes(id)) condition = "noReading";
        else if (report.roomsAboveTh2.includes(id)) condition = "aboveTh2";
        else if (report.roomsAboveTh1.includes(id)) condition = "aboveTh1";
        else condition = "belowTh1";
      }
      return {
        id: room.id,
        name: room.name,
        setUp: room.setUp,
        co2,
        filteredCo2: setup && engineRoom ? setup.engine.getFilteredCO2(id) : null,
        condition,
        inCooldown: report?.roomsInCooldown.includes(id) ?? false,
        valves: room.valves.map((entityId) => ({
          entityId,
          position: this.lastKnownPositions.get(entityId) ?? null,
        })),
        sensors: room.sensors.map(
          (source) =>
            this.sensorStatus.get(source.entityId) ?? {
              entityId: source.entityId,
              attribute: source.attribute,
              ppm: null,
              problem: null,
              ageSeconds: null,
            },
        ),
      };
    });

    return {
      active: this.isActive(),
      reason: this.getReason(),
      startedAt: this.startedAt?.toISOString() ?? null,
      lastRunAt: report ? (this.lastRunAt?.toISOString() ?? null) : null,
      engineTime: report && this.lastRunAt ? timeOfDay(this.lastRunAt) : null,
      branch: report?.branch ?? null,
      fluctuationActive: report?.fluctuationActive ?? false,
      powerReview: report?.powerReview ?? null,
      power: report
        ? {
            before: report.powerBefore,
            after: report.powerAfter,
            max: report.maxPower,
            unit: scale
              ? {
                  before: unitPower(scale, report.powerBefore, report.maxPower),
                  after: unitPower(scale, report.powerAfter, report.maxPower),
                  max: scale.atMost(report.maxPower),
                }
              : null,
          }
        : null,
      rooms,
      lockedValves: this.lockedValves(),
    };
  }

  /** The power conversion of the configured unit, for the parameters page. */
  currentScale(): PowerScale | null {
    const config = this.deps.hru.getResolvedConfiguration();
    return config ? powerScaleFor(config.unit.variables, config.settings) : null;
  }
}
