import { describe, expect, it, vi } from "vitest";
import { engineDefaults } from "../../../src/services/automatic/engineParams.js";
import {
  type RunRecord,
  RunRecorder,
  type RunState,
} from "../../../src/services/automatic/runLog.js";

const BUILD = {
  rooms: [
    {
      id: 1,
      name: "Obývák",
      valves: ["number.obyvak"],
      sensors: [{ entityId: "sensor.obyvak", attribute: null }],
    },
  ],
  valves: { "number.obyvak": 0 },
  params: engineDefaults(),
};

function state(overrides: Partial<RunState> = {}): RunState {
  return {
    sensors: new Map([["sensor.obyvak", 800]]),
    power: 2,
    params: engineDefaults(),
    tz: -60,
    branch: "none",
    powerAfter: 2,
    valves: new Map([["number.obyvak", 0]]),
    ...overrides,
  };
}

/** The run log keeps a build in full and every run as the changes since the run before. */
describe("RunRecorder", () => {
  it("records a build, the first run in full and later runs as changes only", () => {
    const write = vi.fn<(at: number, record: RunRecord) => void>();
    const recorder = new RunRecorder(write);
    recorder.build(100, BUILD);
    recorder.run(100, state());
    recorder.run(110, state());
    recorder.run(120, state({ sensors: new Map([["sensor.obyvak", 820]]), branch: "th1" }));
    recorder.run(
      130,
      state({
        sensors: new Map([["sensor.obyvak", 820]]),
        branch: "th1",
        valves: new Map([["number.obyvak", 45]]),
        powerAfter: 3,
      }),
    );

    expect(write.mock.calls).toEqual([
      [100, { build: BUILD }],
      // Valves and parameters as built are not repeated.
      [100, { i: { s: { "sensor.obyvak": 800 }, p: 2, tz: -60 }, o: { b: "none", p: 2 } }],
      [110, {}],
      [120, { i: { s: { "sensor.obyvak": 820 } }, o: { b: "th1" } }],
      [130, { o: { p: 3, v: { "number.obyvak": 45 } } }],
    ]);
  });

  it("records changed parameters and a reading that drops out", () => {
    const write = vi.fn<(at: number, record: RunRecord) => void>();
    const recorder = new RunRecorder(write);
    recorder.build(100, BUILD);
    recorder.run(100, state());
    const params = { ...engineDefaults(), th1: 900 };
    recorder.run(110, state({ params, sensors: new Map([["sensor.obyvak", null]]) }));
    expect(write.mock.calls[2]).toEqual([110, { i: { s: { "sensor.obyvak": null }, params } }]);
  });

  it("starts over at a new build", () => {
    const write = vi.fn<(at: number, record: RunRecord) => void>();
    const recorder = new RunRecorder(write);
    recorder.build(100, BUILD);
    recorder.run(100, state());
    recorder.build(200, BUILD);
    recorder.run(200, state());
    expect(write.mock.calls[3]).toEqual(
      write.mock.calls[1]?.map((part, index) => (index === 0 ? 200 : part)),
    );
  });
});
