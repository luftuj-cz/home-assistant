import type { Logger } from "pino";
import { getAppSetting, resolveActiveSeason } from "./database.js";
import { HRU_SETTINGS_KEY, type HruSettings } from "../types/index.js";
import type { MqttService } from "./mqttService.js";
import type { HruReadResult, HruService } from "../features/hru/hru.service.js";
import type { TimelineScheduler } from "./timelineScheduler.js";

const POLLING_INTERVAL_MS = 10_000; // 10 seconds
/**
 * Without a read this recent the unit counts as offline: the state goes out without unit values and with
 * `unit_online: false`, rather than presenting values that may be hours old as current. A single failed poll stays
 * well within it, so a Modbus hiccup does not flap Home Assistant. The same limit automatic control uses.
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

      const readTarget = readTargetKey(this.hruService.getResolvedConfiguration());
      let result: HruReadResult;
      try {
        result = await this.hruService.readValues();
      } catch (err) {
        if (this.readTargetChanged(readTarget)) return;
        this.hruService.setReadFailure(err);
        this.logger.error({ err }, "HRU Monitor: Failed to read from HRU");
        // The unit has not answered for a while: the mode still goes out, marked as without the unit.
        if (!this.hasRecentRead()) await this.publishOfflineState();
        return;
      }
      try {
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
        this.logger.error({ err }, "HRU Monitor: Failed to publish to MQTT");
      }
    } finally {
      this.hruService.setRefreshing(false);
      if (this.cycleRequested && this.isRunning) {
        this.cycleRequested = false;
        void this.runCycle(false);
      }
    }
  }

  private hasRecentRead(): boolean {
    const cached = this.hruService.getCachedRead();
    return cached !== null && Date.now() - cached.fetchedAt <= CACHED_READ_MAX_AGE_MS;
  }

  /**
   * The mode changed: publish it with the last read, or as offline when the unit has not answered for a while or at
   * all. Before the first read has finished, that read publishes it.
   */
  private async publishFromCache(): Promise<void> {
    const cached = this.hruService.getCachedRead();
    try {
      if (cached && this.hasRecentRead()) {
        await this.publishCurrentState(cached.result.displayValues);
        this.logger.debug("HRU Monitor: published the new mode from the last read");
      } else if (cached || this.hruService.getReadFailure()) {
        await this.publishOfflineState();
      } else {
        // The first read is still on its way (add-on start, new settings) and publishes the mode itself.
        this.logger.debug("HRU Monitor: mode changed before the first read, it publishes the mode");
      }
    } catch (err) {
      this.logger.error({ err }, "HRU Monitor: could not publish the new mode");
    }
  }

  /** The mode without unit values, for while the unit does not answer. Never throws. */
  private async publishOfflineState(): Promise<void> {
    try {
      await this.publishCurrentState(null);
      this.logger.debug("HRU Monitor: published the mode without the unit");
    } catch (err) {
      this.logger.error({ err }, "HRU Monitor: could not publish the mode without the unit");
    }
  }

  /**
   * Publishes the unit values (or, with `null`, none and `unit_online: false`) with the mode as it is when the
   * publish goes out. Queued, so a poll that read the unit before a mode change cannot overwrite the newer mode,
   * and no publish overtakes a later one.
   */
  private publishCurrentState(displayValues: HruReadResult["displayValues"] | null): Promise<void> {
    const task = this.publishQueue.then(() =>
      this.mqttService.publishState({
        ...displayValues,
        unit_online: displayValues !== null,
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
