import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { HruService } from "../../src/features/hru/hru.service.js";
import type { HruRepository } from "../../src/features/hru/hru.repository.js";
import type { SettingsRepository } from "../../src/features/settings/settings.repository.js";
import { HruMonitor } from "../../src/services/hruMonitor.js";
import type { MqttService } from "../../src/services/mqttService.js";
import type { TimelineScheduler } from "../../src/services/timelineScheduler.js";
import type { HruSettings } from "../../src/types/index.js";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

/**
 * A mode change reaches MQTT at once with the last read, not after the next Modbus read; publishes keep their
 * order and the newest mode; a refresh asked for during a read is not lost.
 */
describe("HruMonitor mode publishing", () => {
  const settings: HruSettings = { unit: "atrea-am", host: "192.168.1.10", port: 502, unitId: 1 };
  let reads: ((raw: Record<string, number>) => void)[];
  let executeScript: ReturnType<typeof vi.fn>;
  let publishState: ReturnType<typeof vi.fn>;
  let hruService: HruService;
  let monitor: HruMonitor;
  let mode: string;
  let modeChanged: () => void;
  const mqttListeners = new Map<string, () => void>();

  beforeEach(() => {
    reads = [];
    mode = "Automatika";
    executeScript = vi.fn(
      () =>
        new Promise<Record<string, number>>((resolve) => {
          reads.push(resolve);
        }),
    );
    publishState = vi.fn(async () => undefined);
    hruService = new HruService(
      { executeScript } as unknown as HruRepository,
      { getHruSettings: () => settings } as unknown as SettingsRepository,
      logger,
    );
    const mqtt = {
      on: vi.fn((event: string, handler: () => void) => mqttListeners.set(event, handler)),
      publishDiscovery: vi.fn(async () => true),
      setLastDiscoveryTime: vi.fn(),
      publishState,
    };
    const scheduler = {
      getFormattedActiveMode: () => mode,
      getBoostRemainingMinutes: () => 0,
      getActiveBoostName: () => null,
      onActiveStateChange: (listener: () => void) => {
        modeChanged = listener;
        return () => {};
      },
    };
    monitor = new HruMonitor(
      hruService,
      mqtt as unknown as MqttService,
      scheduler as unknown as TimelineScheduler,
      logger,
    );
  });

  afterEach(() => monitor.stop());

  async function finishRead(index: number, raw: Record<string, number>) {
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(index));
    reads[index]!(raw);
  }

  async function idle() {
    await vi.waitFor(() => expect(hruService.isRefreshing()).toBe(false));
  }

  function publishedModes(): unknown[] {
    return publishState.mock.calls.map(
      ([state]) => (state as { mode_formatted: unknown }).mode_formatted,
    );
  }

  it("publishes a new mode from the last read, without reading the unit again", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();
    const readsBefore = executeScript.mock.calls.length;

    mode = "Manuální režim: Nárazové větrání";
    modeChanged();

    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(2));
    expect(executeScript.mock.calls.length).toBe(readsBefore);
    expect(publishState.mock.calls[1]![0]).toMatchObject({
      mode_formatted: "Manuální režim: Nárazové větrání",
      power: 40,
    });
  });

  it("publishes nothing before the first read", async () => {
    monitor.start();
    mode = "Automatika";
    modeChanged();
    await Promise.resolve();
    expect(publishState).not.toHaveBeenCalled();

    await finishRead(0, { $power: 40 });
    await idle();
    expect(publishedModes()).toEqual(["Automatika"]);
  });

  it("publishes nothing while stopped", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();
    monitor.stop();
    modeChanged();
    await Promise.resolve();
    expect(publishState).toHaveBeenCalledTimes(1);
  });

  it("lets no publish prepared before a mode change overwrite the newer mode", async () => {
    // The first publish hangs on the broker while the mode changes.
    let releaseFirst!: () => void;
    publishState.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    monitor.start();
    await finishRead(0, { $power: 40 });
    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(1));

    mode = "Manuální režim: Nárazové větrání";
    modeChanged();
    // Queued behind the first one, not sent alongside it.
    await Promise.resolve();
    expect(publishState).toHaveBeenCalledTimes(1);

    releaseFirst();
    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(2));
    expect(publishedModes().at(-1)).toBe("Manuální režim: Nárazové větrání");
  });

  it("runs one more cycle after the read in progress when a command asks for one", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();

    // The 10 s poll is reading when two boost buttons are pressed.
    mqttListeners.get("connect")!();
    await vi.waitFor(() => expect(hruService.isRefreshing()).toBe(true));
    mqttListeners.get("command-received")!();
    mqttListeners.get("command-received")!();

    await finishRead(1, { $power: 40 });
    await finishRead(2, { $power: 60 });
    await idle();
    expect(executeScript).toHaveBeenCalledTimes(3);
    expect(publishState.mock.calls.at(-1)![0]).toMatchObject({ power: 60 });
  });

  it("skips a poll tick or reconnect that lands in a read, as before", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();

    mqttListeners.get("connect")!();
    await vi.waitFor(() => expect(hruService.isRefreshing()).toBe(true));
    // A second reconnect during the read: not kept for later.
    mqttListeners.get("connect")!();
    await finishRead(1, { $power: 40 });
    await idle();
    await Promise.resolve();
    expect(executeScript).toHaveBeenCalledTimes(2);
  });

  it("forgets a requested cycle when stopped", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();

    mqttListeners.get("connect")!();
    await vi.waitFor(() => expect(hruService.isRefreshing()).toBe(true));
    mqttListeners.get("command-received")!();
    monitor.stop();
    await finishRead(1, { $power: 40 });
    await idle();

    // Started again (e.g. after a database import): its first cycle runs alone.
    monitor.start();
    await finishRead(2, { $power: 50 });
    await idle();
    await Promise.resolve();
    expect(executeScript).toHaveBeenCalledTimes(3);
  });

  it("publishes a new mode without unit values when the last read is older than a minute", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();

    // The unit stopped answering a while ago; the cache still holds its last values.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      mode = "Manuální režim: Nárazové větrání";
      modeChanged();
      await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(2));
    } finally {
      clock.mockRestore();
    }
    const state = publishState.mock.calls[1]![0] as Record<string, unknown>;
    expect(state).toMatchObject({
      mode_formatted: "Manuální režim: Nárazové větrání",
      unit_online: false,
    });
    expect(state).not.toHaveProperty("power");
  });

  it("publishes the mode as offline when the first read fails", async () => {
    executeScript.mockImplementationOnce(async () => {
      throw new Error("ECONNREFUSED");
    });
    monitor.start();
    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(1));
    const state = publishState.mock.calls[0]![0] as Record<string, unknown>;
    expect(state).toMatchObject({ mode_formatted: "Automatika", unit_online: false });
    expect(state).not.toHaveProperty("power");

    // A mode change during the outage goes out the same way.
    mode = "Manuální režim: Nárazové větrání";
    modeChanged();
    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(2));
    expect(publishState.mock.calls[1]![0]).toMatchObject({
      mode_formatted: "Manuální režim: Nárazové větrání",
      unit_online: false,
    });
  });

  it("publishes nothing for a single failed poll after a good read", async () => {
    monitor.start();
    await finishRead(0, { $power: 40 });
    await idle();
    executeScript.mockImplementationOnce(async () => {
      throw new Error("timeout");
    });
    mqttListeners.get("connect")!();
    await idle();
    await Promise.resolve();
    expect(publishState).toHaveBeenCalledTimes(1);
    expect(publishState.mock.calls[0]![0]).toMatchObject({ power: 40, unit_online: true });
  });

  it("publishes the unit values and unit_online again once the unit answers", async () => {
    executeScript.mockImplementationOnce(async () => {
      throw new Error("ECONNREFUSED");
    });
    monitor.start();
    await vi.waitFor(() => expect(publishState).toHaveBeenCalledTimes(1));
    await idle();

    mqttListeners.get("connect")!();
    await finishRead(0, { $power: 55 });
    await idle();
    expect(publishState.mock.calls.at(-1)![0]).toMatchObject({ power: 55, unit_online: true });
  });
});
