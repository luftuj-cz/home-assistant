import { getDatabase, setupDatabase } from "../database.js";
import type { RunRecord } from "../automatic/runLog.js";
import { cachedStatement } from "./statementCache.js";

export const RUN_RETENTION_SECONDS = 7 * 24 * 60 * 60;
const PRUNE_EVERY_SECONDS = 60;

let lastPrunedAt = 0;

function db() {
  if (!getDatabase()) setupDatabase();
  const database = getDatabase();
  if (!database) throw new Error("Database not initialised");
  return database;
}

/** Stores one run (or an engine build) at `at`, epoch seconds; drops runs past 7 days once a minute. */
export function appendRun(at: number, record: RunRecord): void {
  const database = db();
  cachedStatement(database, "INSERT INTO automatic_runs (at, data) VALUES (?, ?)").run(
    at,
    JSON.stringify(record),
  );
  if (at - lastPrunedAt >= PRUNE_EVERY_SECONDS || at < lastPrunedAt) {
    lastPrunedAt = at;
    // Ids follow time: everything before the first run inside the retention goes.
    cachedStatement(
      database,
      `DELETE FROM automatic_runs WHERE id < (
         SELECT id FROM automatic_runs WHERE at >= ? ORDER BY id LIMIT 1
       )`,
    ).run(at - RUN_RETENTION_SECONDS);
  }
}

/** Every kept run, oldest first. */
export function readRuns(): { at: number; record: RunRecord }[] {
  const rows = cachedStatement(db(), "SELECT at, data FROM automatic_runs ORDER BY id").all() as {
    at: number;
    data: string;
  }[];
  return rows.flatMap((row) => {
    try {
      return [{ at: row.at, record: JSON.parse(row.data) as RunRecord }];
    } catch {
      return [];
    }
  });
}

/** For tests: forget when the runs were last pruned. */
export function resetRunPruneClock(): void {
  lastPrunedAt = 0;
}
