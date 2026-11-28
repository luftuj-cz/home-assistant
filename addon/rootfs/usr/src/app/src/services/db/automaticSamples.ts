import { getDatabase, setupDatabase } from "../database.js";
import { cachedStatement } from "./statementCache.js";

/** One sample a minute: the engine's timers count minutes, and finer samples would cost 6× the space. */
export const SAMPLE_INTERVAL_SECONDS = 60;
export const SAMPLE_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/** A room's CO2 and the filtered CO2 the engine decides by, in whole ppm; null without a reading. */
export type RoomSample = [co2: number | null, filtered: number | null];

/** What automatic control saw and did in one minute. */
export interface AutomaticSample {
  /** Start of the minute, epoch seconds. */
  at: number;
  /** The power on the engine's 0–10 scale. */
  power: number;
  /** The same power in the unit's own variable, when its scale is known. */
  unit: number | null;
  /** By room id. */
  rooms: Record<string, RoomSample>;
}

function db() {
  if (!getDatabase()) setupDatabase();
  const database = getDatabase();
  if (!database) throw new Error("Database not initialised");
  return database;
}

/** Stores a sample (one per minute: a second one in the same minute replaces it) and drops samples past 7 days. */
export function appendSample(sample: AutomaticSample): void {
  const database = db();
  cachedStatement(
    database,
    "INSERT OR REPLACE INTO automatic_samples (at, power, unit, rooms) VALUES (?, ?, ?, ?)",
  ).run(sample.at, sample.power, sample.unit, JSON.stringify(sample.rooms));
  cachedStatement(database, "DELETE FROM automatic_samples WHERE at < ?").run(
    sample.at - SAMPLE_RETENTION_SECONDS,
  );
}

function parseRooms(raw: string): Record<string, RoomSample> {
  try {
    return JSON.parse(raw) as Record<string, RoomSample>;
  } catch {
    return {};
  }
}

/**
 * The samples from `fromEpoch` on, oldest first. With `bucketSeconds` above a minute, only the first sample of
 * each bucket is kept, so a long window stays a few hundred points; buckets follow the clock, so the same samples
 * stay chosen as the window slides.
 */
export function readSamples(
  fromEpoch: number,
  bucketSeconds = SAMPLE_INTERVAL_SECONDS,
): AutomaticSample[] {
  const rows = cachedStatement(
    db(),
    "SELECT at, power, unit, rooms FROM automatic_samples WHERE at >= ? ORDER BY at",
  ).all(fromEpoch) as { at: number; power: number; unit: number | null; rooms: string }[];
  const samples: AutomaticSample[] = [];
  let lastBucket: number | null = null;
  for (const row of rows) {
    const bucket = Math.floor(row.at / bucketSeconds);
    if (bucket === lastBucket) continue;
    lastBucket = bucket;
    samples.push({ at: row.at, power: row.power, unit: row.unit, rooms: parseRooms(row.rooms) });
  }
  return samples;
}
