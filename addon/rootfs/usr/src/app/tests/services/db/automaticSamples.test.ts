import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupTempDatabase } from "../../helpers/testDb.js";

type SamplesModule = typeof import("../../../src/services/db/automaticSamples.js");

const START = Date.parse("2026-11-26T10:00:00Z") / 1000;

/** The minute samples behind the charts, and the log a tester downloads. */
describe("automatic control samples", () => {
  let cleanup: () => void;
  let samples: SamplesModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    samples = await import("../../../src/services/db/automaticSamples.js");
  });

  afterEach(() => cleanup());

  function add(minute: number, co2: number) {
    samples.appendSample({
      at: START + minute * 60,
      power: 3,
      unit: 30,
      rooms: { "1": [co2, co2 - 10] },
    });
  }

  it("reads samples from a time on, oldest first", () => {
    for (let minute = 0; minute < 5; minute++) add(minute, 800 + minute);
    const read = samples.readSamples(START + 120);
    expect(read.map((sample) => sample.rooms["1"])).toEqual([
      [802, 792],
      [803, 793],
      [804, 794],
    ]);
    expect(read[0]).toMatchObject({ at: START + 120, power: 3, unit: 30 });
  });

  it("keeps one sample a minute", () => {
    add(0, 800);
    add(0, 900);
    expect(samples.readSamples(0)).toHaveLength(1);
    expect(samples.readSamples(0)[0]?.rooms["1"]).toEqual([900, 890]);
  });

  it("thins a long window to the first sample of each bucket", () => {
    for (let minute = 0; minute < 10; minute++) add(minute, 800 + minute);
    const read = samples.readSamples(0, 300);
    expect(read.map((sample) => sample.at)).toEqual([START, START + 300]);
  });

  it("drops samples older than 7 days", () => {
    add(0, 800);
    samples.appendSample({
      at: START + samples.SAMPLE_RETENTION_SECONDS + 60,
      power: 3,
      unit: 30,
      rooms: {},
    });
    expect(samples.readSamples(0).map((sample) => sample.at)).toEqual([
      START + samples.SAMPLE_RETENTION_SECONDS + 60,
    ]);
  });

  it("exports the journal and the samples together, oldest first, one JSON object per line", async () => {
    const { appendJournal } = await import("../../../src/services/db/automaticJournal.js");
    const { automaticLogAsJsonLines } =
      await import("../../../src/services/automatic/logExport.js");
    appendJournal("start", { rooms: ["Obývák"] }, new Date(START * 1000));
    add(1, 812);
    appendJournal("power", { before: 2, after: 3 }, new Date((START + 90) * 1000));
    const lines = automaticLogAsJsonLines()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      { id: 1, at: "2026-11-26T10:00:00.000Z", kind: "start", data: { rooms: ["Obývák"] } },
      {
        at: "2026-11-26T10:01:00.000Z",
        kind: "sample",
        data: { power: 3, unit: 30, rooms: { "1": [812, 802] } },
      },
      { id: 2, at: "2026-11-26T10:01:30.000Z", kind: "power", data: { before: 2, after: 3 } },
    ]);
  });
});
