import { JOURNAL_MAX_ROWS, readJournal } from "../db/automaticJournal.js";
import { readSamples } from "../db/automaticSamples.js";

/**
 * Everything automatic control kept, as one JSON Lines file a tester downloads and sends: the decisions of the
 * journal and the minute samples (`kind: "sample"`, data `{power, unit, rooms: {id: [co2, filtered]}}`),
 * oldest first. At most a week; a few MB.
 */
export function automaticLogAsJsonLines(): string {
  const lines = [
    ...readJournal(JOURNAL_MAX_ROWS).map((entry) => ({
      at: entry.at,
      line: JSON.stringify(entry),
    })),
    ...readSamples(0).map((sample) => {
      const at = new Date(sample.at * 1000).toISOString();
      const data = { power: sample.power, unit: sample.unit, rooms: sample.rooms };
      return { at, line: JSON.stringify({ at, kind: "sample", data }) };
    }),
  ];
  // ISO times of one format sort as text.
  lines.sort((a, b) => a.at.localeCompare(b.at));
  return lines.map((entry) => entry.line).join("\n");
}
