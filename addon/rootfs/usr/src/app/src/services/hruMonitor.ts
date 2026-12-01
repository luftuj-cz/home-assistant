import type { Logger } from "pino";
import { getAppSetting, resolveActiveSeason } from "./database.js";
import { HRU_SETTINGS_KEY, type HruSettings } from "../types/index.js";
import type { MqttService } from "./mqttService.js";
import type { HruReadResult, HruService } from "../features/hru/hru.service.js";
import type { TimelineScheduler } from "./timelineScheduler.js";

const POLLING_INTERVAL_MS = 10_000; // 10 seconds
/**
 * A read older than this is not published with a new mode: during a unit outage the last values may be hours old,
 * and the state would present them as current. The same limit automatic control uses for the cached read.
 */
const CACHED_READ_MAX_AGE_MS = 60_000;

/** What a read depends on: the unit's script and the address it runs against. */
function readTargetKey(config: ReturnType<HruService["getResolvedConfiguration"]>): string {
  if (!config) return "";
  const { unit, settings } = config;
  return JSON.stringify([unit.code, settings.host, settings.port, settings.unitId]);
}

export class HruMonitor {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  /** A cycle asked for while one was reading; it runs right after, instead of waiting for the next poll. */
  private cycleRequested = false;
  /** State publishes, one at a time in the order asked for. */
  private publishQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly hruService: HruService,
    private readonly mqttService: MqttService,
    private readonly timelineScheduler: TimelineScheduler,
    private readonly logger: Logger,
  ) {
    // Register listeners once here, not in start(): stop() can't remove anonymous
    // listeners, so per-start() registration leaks a pair on every restart. They
    // gate on isRunning, so they no-op while stopped.
    this.mqttService.on("command-received", () => {
      if (this.isRunning) {
        this.logger.debug("HRU Monitor: Command received, triggering immediate cycle");
        void this.runCycle(false, true);
      }
    });

    this.mqttService.on("connect", () => {
      if (this.isRunning) {
        this.logger.info("HRU Monitor: MQTT connected, triggering state refresh");
        void this.runCycle(false);
      }
    });

    // A new mode goes out at once with the last unit values, not after the next read: on an Atrea the read alone
    // waits up to 5 s for the Modbus gap, and a wall-button automation waits for the mode.
    this.timelineScheduler.onActiveStateChange(() => {
      if (this.isRunning) void this.publishFromCache();
    });
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.logger.info("Starting HRU Monitor");

    // Run initial cycle WITH discovery to ensure cache is populated
    void this.runCycle(true);

    this.timer = setInterval(() => {
      // Periodic update - state only, no discovery to prevent flooding
      void this.runCycle(false);
    }, POLLING_INTERVAL_MS);
  }

  stop(): void {
    this.isRunning = false;
    this.cycleRequested = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.logger.info("Stopped HRU Monitor");
  }

  /** `requested`: asked for by a command, so it runs after a read in progress rather than being skipped. */
  private async runCycle(sendDiscovery: boolean, requested = false): Promise<void> {
    this.logger.info(
      { sendDiscovery, isRefreshing: this.hruService.isRefreshing() },
      "HRU Monitor: runCycle called",
    );

    if (this.hruService.isRefreshing()) {
      // Run once more after the read in progress, so a command's refresh is not lost until the next poll.
      // Only a command's refresh is kept: a poll tick or a reconnect during a slow read waits for the next poll.
      if (requested) this.cycleRequested = true;
      if (sendDiscovery) {
        this.logger.debug(
          "HRU Monitor: Cycle skipped (already running), but discovery was requested. Will retry next cycle.",
        );
      }
      return;
    }
    this.hruService.setRefreshing(true);

    try {
      const config = this.hruService.getResolvedConfiguration();
      if (!config) {
        this.logger.warn("HRU Monitor: HRU unit not configured, skipping cycle");
        return;
      }

      if (sendDiscovery) {
        this.logger.info("HRU Monitor: Attempting MQTT discovery refresh...");
        const success = await this.mqttService.publishDiscovery(config.unit);
        if (success) {
          this.mqttService.setLastDiscoveryTime(new Date().toISOString());
          this.logger.info("HRU Monitor: MQTT discovery refresh successful");
        } else {
          this.logger.error("HRU Monitor: MQTT discovery refresh failed");
        }
      }

      try {
        const readTarget = readTargetKey(this.hruService.getResolvedConfiguration());
        const result = await this.hruService.readValues().catch((err: unknown) => {
          if (!this.readTargetChanged(readTarget)) this.hruService.setReadFailure(err);
          throw err;
        });
        if (this.readTargetChanged(readTarget)) {
          this.logger.info("HRU Monitor: HRU settings changed during the read, discarding it");
          return;
        }
        this.hruService.setCachedResult(result);
        this.logger.info(
          { ...result.displayValues },
          "HRU Monitor: Read successful, publishing to MQTT",
        );
        await this.publishCurrentState(result.displayValues);
        this.logger.info("HRU Monitor: Successfully published state update to MQTT");
      } catch (err) {
        this.logger.error({ err }, "HRU Monitor: Failed to read from HRU or publish to MQTT");
      }
    } finally {
      this.hruService.setRefreshing(false);
      if (this.cycleRequested && this.isRunning) {
        this.cycleRequested = false;
        void this.runCycle(false);
      }
    }
  }

  /** The mode changed: publish it with the last read, or wait for the next read when there is no recent one. */
  private async publishFromCache(): Promise<void> {
    const cached = this.hruService.getCachedRead();
    if (!cached || Date.now() - cached.fetchedAt > CACHED_READ_MAX_AGE_MS) {
      this.logger.debug(
        "HRU Monitor: mode changed without a recent unit read, the next read publishes it",
      );
      return;
    }
    try {
      await this.publishCurrentState(cached.result.displayValues);
      this.logger.debug("HRU Monitor: published the new mode from the last read");
    } catch (err) {
      this.logger.error({ err }, "HRU Monitor: could not publish the new mode");
    }
  }

  /**
   * Publishes the unit values with the mode as it is when the publish goes out. Queued, so a poll that read the
   * unit before a mode change cannot overwrite the newer mode, and no publish overtakes a later one.
   */
  private publishCurrentState(displayValues: HruReadResult["displayValues"]): Promise<void> {
    const task = this.publishQueue.then(() =>
      this.mqttService.publishState({
        ...displayValues,
        mode_formatted: this.timelineScheduler.getFormattedActiveMode(),
        boost_remaining: this.timelineScheduler.getBoostRemainingMinutes(),
        boost_name: this.timelineScheduler.getActiveBoostName() || "-",
        // Stable key, never the localised name: automations comparing this
        // must not break when the interface language changes.
        active_season: this.resolveActiveSeasonKey(),
      }),
    );
    // One failed publish must not stop the ones after it; the caller still sees its own failure.
    this.publishQueue = task.catch(() => {});
    return task;
  }

  /**
   * Settings saved while a read was on the wire make it a read of the previous
   * unit or address: neither its values nor its failure apply to the new one.
   */
  private readTargetChanged(readTarget: string): boolean {
    return readTargetKey(this.hruService.getResolvedConfiguration()) !== readTarget;
  }

  /**
   * Season key for the MQTT state, or "-" when seasons are not in play. Never
   * throws: a monitoring read must not fail because a season could not be
   * resolved.
   */
  private resolveActiveSeasonKey(): string {
    try {
      const raw = getAppSetting(HRU_SETTINGS_KEY);
      const settings = raw ? (JSON.parse(raw) as HruSettings) : null;
      return resolveActiveSeason(settings?.unit ?? null)?.seasonKey ?? "-";
    } catch {
      return "-";
    }
  }
}
