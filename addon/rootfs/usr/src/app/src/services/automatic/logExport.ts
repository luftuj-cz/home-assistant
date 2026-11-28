import { JOURNAL_MAX_ROWS, readJournal } from "../db/automaticJournal.js";
import { readRuns } from "../db/automaticRuns.js";
import { readSamples } from "../db/automaticSamples.js";

/**
 * Everything automatic control kept, as one JSON Lines file a tester downloads and sends, oldest first: the
 * decisions of the journal, the minute samples (`kind: "sample"`, data `{power, unit, rooms: {id: [co2,
 * filtered]}}`) and the run log the simulator replays (`kind: "build"`, `"run"` and `"checkpoint"`, see runLog.ts). At most
 * a week; a few MB.
 */
export function automaticLogAsJsonLines(): string {
  const lines = [
    // Oldest first, so entries of one moment keep the order they were made in (the sort below is stable).
    ...readJournal(JOURNAL_MAX_ROWS)
      .reverse()
      .map((entry) => ({
        at: entry.at,
        line: JSON.stringify(entry),
      })),
    ...readSamples(0).map((sample) => {
      const at = new Date(sample.at * 1000).toISOString();
      const data = { power: sample.power, unit: sample.unit, rooms: sample.rooms };
      return { at, line: JSON.stringify({ at, kind: "sample", data }) };
    }),
    ...readRuns().map(({ at: epochSecond, record }) => {
      const at = new Date(epochSecond * 1000).toISOString();
      if (record.build) {
        return { at, line: JSON.stringify({ at, kind: "build", data: record.build }) };
      }
      if (record.checkpoint) {
        return { at, line: JSON.stringify({ at, kind: "checkpoint", data: record.checkpoint }) };
      }
      return { at, line: JSON.stringify({ at, kind: "run", data: record }) };
    }),
  ];
  // ISO times of one format sort as text.
  lines.sort((a, b) => a.at.localeCompare(b.at));
  return lines.map((entry) => entry.line).join("\n");
}
