import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildDatabaseAt, makeTempDir, openApplicationDatabase } from "../../helpers/legacyDb.js";
import { setupTempDatabase } from "../../helpers/testDb.js";

type DefaultsModule = typeof import("../../../src/services/db/valveDefaults.js");

describe("migration 022_automatic_valve_defaults", () => {
  it("only creates a table", async () => {
    const { migrations } = await import("../../../src/services/db/migrations.js");
    const migration = migrations.find(
      (candidate) => candidate.id === "022_automatic_valve_defaults",
    );
    expect(migration).toBeDefined();
    for (const statement of migration!.statements) {
      expect(statement.trim().toUpperCase()).toMatch(/^CREATE TABLE IF NOT EXISTS\b/);
    }
  });

  it("adds the table to a database from the previous version and keeps its rooms", async () => {
    const temp = makeTempDir("luftator-valve-defaults-");
    try {
      const legacy = buildDatabaseAt(temp.dbPath, "021_automatic_runs");
      legacy.prepare("INSERT INTO rooms (name) VALUES ('Obývák')").run();
      legacy.close();

      const app = await openApplicationDatabase(temp.dbPath);
      try {
        const tables = app.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => (row as { name: string }).name);
        expect(tables).toContain("automatic_valve_defaults");
        expect(app.db.prepare("SELECT COUNT(*) AS n FROM rooms").get()).toEqual({ n: 1 });
      } finally {
        app.cleanup();
      }
    } finally {
      temp.remove();
    }
  });
});

describe("valve defaults store", () => {
  let cleanup: () => void;
  let defaults: DefaultsModule;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    defaults = await import("../../../src/services/db/valveDefaults.js");
  });

  afterEach(() => cleanup());

  it("starts empty: no valve has a default until one is set", () => {
    expect(defaults.listValveDefaults()).toEqual([]);
  });

  it("stores, replaces and lists defaults by entity", () => {
    defaults.setValveDefault("number.luftator_kuchyne_odtah", 0);
    defaults.setValveDefault("number.luftator_pokoj_2np", 60);
    defaults.setValveDefault("number.luftator_pokoj_2np", 75);
    expect(defaults.listValveDefaults()).toEqual([
      { entityId: "number.luftator_kuchyne_odtah", position: 0 },
      { entityId: "number.luftator_pokoj_2np", position: 75 },
    ]);
  });

  it("clears a default, and reports a missing one", () => {
    defaults.setValveDefault("number.luftator_satna", 45);
    expect(defaults.clearValveDefault("number.luftator_satna")).toBe(true);
    expect(defaults.clearValveDefault("number.luftator_satna")).toBe(false);
    expect(defaults.listValveDefaults()).toEqual([]);
  });

  it("refuses a position outside 0–90° at the database", () => {
    expect(() => defaults.setValveDefault("number.luftator_satna", 120)).toThrow();
    expect(() => defaults.setValveDefault("number.luftator_satna", -1)).toThrow();
    expect(defaults.listValveDefaults()).toEqual([]);
  });
});
