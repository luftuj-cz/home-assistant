import type { EngineParams } from "./engineParams.js";

/**
 * The run log: everything the engine was given and decided, so the Algo CO2 simulator can rebuild the engine and
 * run it again on the same inputs (tools/algo-co2-simulator, src/core/replay.ts reads this format).
 *
 * A `build` record starts a fresh engine (activation, a rebuild after a gap, changed rooms). Each run after it
 * records only what changed since the run before: the inputs (sensor readings, the power read from the unit, the
 * parameters, the time zone) and the decisions (branch, power, valve positions). A run where nothing changed is
 * still recorded, as `{}`, because the engine's filters and timers depend on when it ran.
 */
export interface RunBuild {
  rooms: {
    id: number;
    name: string;
    valves: string[];
    sensors: { entityId: string; attribute: string | null }[];
  }[];
  /** Each valve's position the engine starts from. */
  valves: Record<string, number>;
  params: EngineParams;
}

export interface RunInputs {
  /** Sensor readings by entity id, in ppm; null without a usable reading. */
  s?: Record<string, number | null>;
  /** The unit's power on the engine's 0–10 scale, as read back before the run. */
  p?: number;
  /** The parameters the engine runs with, the effective power step included. */
  params?: EngineParams;
  /** `Date.getTimezoneOffset()`: the engine's time of day is local time. */
  tz?: number;
}

export interface RunOutputs {
  /** The branch of the run. */
  b?: string;
  /** The power after the run, engine scale. */
  p?: number;
  /** Valve positions the engine set. */
  v?: Record<string, number>;
}

export interface RunRecord {
  build?: RunBuild;
  i?: RunInputs;
  o?: RunOutputs;
}

/** What one run saw and decided, in full; the recorder turns it into a change record. */
export interface RunState {
  sensors: Map<string, number | null>;
  power: number;
  params: EngineParams;
  tz: number;
  branch: string;
  powerAfter: number;
  valves: Map<string, number>;
}

/** Keeps the previous run, so each record holds only changes. */
export class RunRecorder {
  private sensors = new Map<string, number | null>();
  private power: number | null = null;
  private params = "";
  private tz: number | null = null;
  private branch: string | null = null;
  private powerAfter: number | null = null;
  private valves = new Map<string, number>();

  constructor(private readonly write: (at: number, record: RunRecord) => void) {}

  /** A fresh engine: every later change is measured against what it starts from. */
  build(at: number, build: RunBuild): void {
    this.sensors = new Map();
    this.power = null;
    this.params = JSON.stringify(build.params);
    this.tz = null;
    this.branch = null;
    this.powerAfter = null;
    this.valves = new Map(Object.entries(build.valves));
    this.write(at, { build });
  }

  run(at: number, state: RunState): void {
    const inputs: RunInputs = {};
    const outputs: RunOutputs = {};

    const sensors: Record<string, number | null> = {};
    for (const [entityId, value] of state.sensors) {
      if (!this.sensors.has(entityId) || this.sensors.get(entityId) !== value) {
        sensors[entityId] = value;
        this.sensors.set(entityId, value);
      }
    }
    if (Object.keys(sensors).length > 0) inputs.s = sensors;
    if (state.power !== this.power) inputs.p = this.power = state.power;
    const params = JSON.stringify(state.params);
    if (params !== this.params) {
      inputs.params = state.params;
      this.params = params;
    }
    if (state.tz !== this.tz) inputs.tz = this.tz = state.tz;

    if (state.branch !== this.branch) outputs.b = this.branch = state.branch;
    if (state.powerAfter !== this.powerAfter) outputs.p = this.powerAfter = state.powerAfter;
    const valves: Record<string, number> = {};
    for (const [entityId, value] of state.valves) {
      if (this.valves.get(entityId) !== value) {
        valves[entityId] = value;
        this.valves.set(entityId, value);
      }
    }
    if (Object.keys(valves).length > 0) outputs.v = valves;

    const record: RunRecord = {};
    if (Object.keys(inputs).length > 0) record.i = inputs;
    if (Object.keys(outputs).length > 0) record.o = outputs;
    this.write(at, record);
  }
}
