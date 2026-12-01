import { getDatabase, setupDatabase } from "../database.js";
import { cachedStatement } from "./statementCache.js";

/**
 * Default positions for automatic control: the position a valve outside the set-up rooms (an exhaust, a room
 * without a sensor) gets when automatic control takes over or enters the safe state. A valve without one is left
 * alone. Stored for any valve; the runner decides which apply, so a valve that joins a set-up room keeps its
 * default for when it leaves again.
 */
export interface ValveDefault {
  entityId: string;
  /** Degrees, 0 (open) to 90 (closed). */
  position: number;
}

export const VALVE_DEFAULT_MIN = 0;
export const VALVE_DEFAULT_MAX = 90;

function db() {
  if (!getDatabase()) setupDatabase();
  const database = getDatabase();
  if (!database) throw new Error("Database not initialised");
  return database;
}

export function listValveDefaults(): ValveDefault[] {
  const rows = cachedStatement(
    db(),
    "SELECT entity_id, position FROM automatic_valve_defaults ORDER BY entity_id",
  ).all() as { entity_id: string; position: number }[];
  return rows.map((row) => ({ entityId: row.entity_id, position: row.position }));
}

export function setValveDefault(entityId: string, position: number): ValveDefault {
  cachedStatement(
    db(),
    `INSERT INTO automatic_valve_defaults (entity_id, position) VALUES (?, ?)
     ON CONFLICT (entity_id) DO UPDATE SET position = excluded.position`,
  ).run(entityId, position);
  return { entityId, position };
}

/** False when the valve had no default. */
export function clearValveDefault(entityId: string): boolean {
  const result = cachedStatement(
    db(),
    "DELETE FROM automatic_valve_defaults WHERE entity_id = ?",
  ).run(entityId);
  return result.changes > 0;
}
