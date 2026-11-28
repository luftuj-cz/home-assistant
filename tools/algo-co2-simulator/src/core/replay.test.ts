import { describe, expect, test } from "vitest";

import appLog from "./fixtures/app-log.jsonl?raw";
import { localSecondOfDay, replayAppLog } from "./replay.ts";

/**
 * The fixture is two hours of the app's AutomaticRunner on a Zehnder, written by the app's own log export
 * (addon/rootfs/usr/src/app/tests/services/automatic/runLogFixture.test.ts makes it). Replayed here, every run
 * must decide as the app did.
 */
describe("replaying a log from the app", () => {
  test("decides every run as the app did", () => {
    const result = replayAppLog(appLog);
    expect(result.badLines).toBe(0);
    expect(result.builds).toBe(1);
    expect(result.skippedRuns).toBe(0);
    expect(result.runs).toBe(720);
    expect(result.mismatches).toEqual([]);
    expect(result.matchingRuns).toBe(720);
    expect(result.rooms.map((room) => room.name)).toEqual([
      "Obývák",
      "Pracovna",
      "Dětský pokoj",
      "Ložnice",
    ]);
    expect(result.points).toHaveLength(720);
  });

  test("finds a decision the app made differently", () => {
    const lines = appLog.trimEnd().split("\n");
    // The first run that moves a valve: the app is made to report another position.
    const index = lines.findIndex(
      (line) => line.includes('"kind":"run"') && line.includes('"v":{'),
    );
    const run = JSON.parse(lines[index]!) as {
      at: string;
      data: { o: { v: Record<string, number> } };
    };
    const [valve, position] = Object.entries(run.data.o.v)[0]!;
    run.data.o.v[valve] = position === 0 ? 45 : 0;
    lines[index] = JSON.stringify(run);

    const result = replayAppLog(lines.join("\n"));
    expect(result.mismatches[0]).toMatchObject({
      at: Date.parse(run.at) / 1000,
      field: "valve",
      subject: valve,
      simulator: position,
    });
    expect(result.matchingRuns).toBeLessThan(result.runs);
    // The app logs changes only, so the wrong position stays until the valve moves again: one stretch.
    expect(result.mismatches.filter((entry) => entry.subject === valve)[0]?.runs).toBeGreaterThan(
      1,
    );
    expect(
      result.mismatches.filter(
        (entry) => entry.subject === valve && entry.at === Date.parse(run.at) / 1000,
      ),
    ).toHaveLength(1);
  });

  test("skips runs whose build the app already pruned, and lines that are not log lines", () => {
    const lines = appLog.trimEnd().split("\n");
    const withoutBuild = lines.filter((line) => !line.includes('"kind":"build"'));
    const result = replayAppLog(`${withoutBuild.join("\n")}\nnot json\n`);
    expect(result.runs).toBe(0);
    expect(result.skippedRuns).toBe(720);
    expect(result.badLines).toBe(1);
  });

  test("takes the time of day in the add-on's zone", () => {
    // 2026-11-26 19:30 UTC is 20:30 in Prague (offset -60).
    expect(localSecondOfDay(Date.UTC(2026, 10, 26, 19, 30) / 1000, -60)).toBe(20 * 3600 + 30 * 60);
    expect(localSecondOfDay(Date.UTC(2026, 10, 26, 23, 30) / 1000, -60)).toBe(30 * 60);
  });
});
