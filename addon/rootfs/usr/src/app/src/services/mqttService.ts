import mqtt from "mqtt";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type { Logger } from "pino";
import type { AppConfig } from "../config/options.js";
import { getActiveSeasonId, getAppSetting, getSeasons } from "./database.js";
import { seasonDisplayName } from "./db/seasons.js";
import { getCustomTimeline, getCustomTimelines } from "./db/customTimelines.js";
import {
  activateCustomOverride,
  CustomOverrideRejectedError,
  endCustomOverride,
  overridePhase,
  readCustomOverride,
} from "./timeline/customOverride.js";
import type { HeatRecoveryUnit, LocalizedText } from "../features/hru/hru.definitions.js";
import type { MqttSettings, TimelineMode, TimelineOverride } from "../types/index.js";
import { LANGUAGE_SETTING_KEY } from "../types/index.js";
import { INFINITE_BOOST_DURATION_MINUTES } from "../constants.js";
import type { SettingsRepository } from "../features/settings/settings.repository.js";
import type { HruService } from "../features/hru/hru.service.js";
import { resolveCurrentUnitId } from "./unitResolution.js";
import type { TimelineScheduler } from "./timelineScheduler.js";
import { BoostModeNotConfiguredError, buildBoostOverride } from "./timeline/boostOverride.js";
import { classifyConnectionError, type ConnectionErrorState } from "../shared/errorCodes.js";
import { getResource, resolveLocaleKey } from "../utils/localize.js";

const DISCOVERY_PREFIX = "homeassistant";
const BASE_TOPIC = "luftuj/hru";
const STATIC_CLIENT_ID_PREFIX = "luftuj-addon-client";
const PUBLISH_DELAY_MS = 30;

/**
 * Total: this runs inside the mqtt "error" listener, where a throw would
 * escape emit() and take the process down. JSON.stringify both throws (cyclic
 * payloads, BigInt fields) and returns undefined (functions, symbols), so
 * neither result can be trusted on its own.
 */
function stringifyMqttError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? inspectError(err);
  } catch {
    return inspectError(err);
  }
}

// lastErrorMessage is surfaced in the status API and rendered as a one-line
// banner, so the fallback must not wrap.
function inspectError(err: unknown): string {
  return inspect(err, { breakLength: Infinity, compact: true, depth: 2 });
}

/**
 * mqtt.js's ErrorWithReasonCode carries a numeric MQTT reason code in `.code`
 * (not a Node errno string), so the shared classifyConnectionError must not
 * see it first - it would return e.g. `134` and never match these patterns.
 * Match on message text instead (stable across mqtt.js versions), falling
 * back to the shared Node-errno classifier for socket-level errors.
 */
function classifyMqttError(err: unknown): string {
  const message = stringifyMqttError(err);
  if (
    message.includes("Bad username or password") ||
    message.includes("Bad User Name or Password")
  ) {
    return "MQTT_BAD_CREDENTIALS";
  }
  if (message.includes("Not authorized")) {
    return "MQTT_NOT_AUTHORIZED";
  }
  return classifyConnectionError(err);
}

type LocalizedStrings = {
  power: string;
  temperature: string;
  mode: string;
  native_mode: string;
  boost_duration: string;
  cancel_boost: string;
  boost_label: string;
  boost_remaining: string;
  active_season: string;
  boost_mode: string;
  level_unit: string;
};

const FALLBACK_STRINGS: LocalizedStrings = {
  power: "Requested Power",
  temperature: "Requested Temperature",
  mode: "Mode",
  native_mode: "Native Mode",
  boost_duration: "Boost Duration",
  cancel_boost: "Cancel Boost",
  boost_label: "Boost: {{name}}",
  boost_remaining: "Boost Time Remaining",
  active_season: "Active Season",
  boost_mode: "Active Boost",
  level_unit: "level",
};

const FALLBACK_MODE_LABELS: Record<string, string> = {
  "hru.modes.off": "Off",
  "hru.modes.ventilation": "Ventilation",
  "hru.modes.circulationWithVentilation": "Circulation with ventilation",
  "hru.modes.circulation": "Circulation",
  "hru.modes.bypass": "Bypass",
  "hru.modes.disbalance": "Disbalance",
  "hru.modes.overpressure": "Overpressure",
};

function getDiscoveryStrings(lang: string): LocalizedStrings {
  const res = getResource(lang) ?? getResource("en");

  return {
    power: res?.hru?.power ?? FALLBACK_STRINGS.power,
    temperature: res?.hru?.temperature ?? FALLBACK_STRINGS.temperature,
    mode: res?.hru?.mode ?? FALLBACK_STRINGS.mode,
    native_mode: res?.hru?.nativeMode ?? FALLBACK_STRINGS.native_mode,
    boost_duration: res?.dashboard?.boostDuration ?? FALLBACK_STRINGS.boost_duration,
    cancel_boost: res?.dashboard?.boostCancel ?? FALLBACK_STRINGS.cancel_boost,
    boost_label: res?.dashboard?.activeMode?.boost ?? FALLBACK_STRINGS.boost_label,
    boost_remaining: res?.dashboard?.boostTimeRemaining ?? FALLBACK_STRINGS.boost_remaining,
    active_season: res?.settings?.seasons?.mqttActiveSeason ?? FALLBACK_STRINGS.active_season,
    boost_mode: res?.dashboard?.boostActiveMode ?? FALLBACK_STRINGS.boost_mode,
    level_unit: res?.app?.units?.level ?? FALLBACK_STRINGS.level_unit,
  };
}

function getModeLabels(lang: string): Record<string, string> {
  const res = getResource(lang) ?? getResource("en");
  const modes = res?.hru?.modes ?? {};
  return {
    ...FALLBACK_MODE_LABELS,
    ...Object.fromEntries(
      Object.entries(modes).map(([key, value]) => [
        `hru.modes.${key}`,
        // Entity names must stay plain strings - a nested LocalizedText object
        // carries its label under `.text`, exactly like getLocalizedText.
        typeof value === "string" ? value : ((value as { text?: string }).text ?? String(value)),
      ]),
    ),
  };
}

export interface MqttConnectionStatus extends ConnectionErrorState {
  connected: boolean;
}

export class MqttService extends EventEmitter {
  private client: mqtt.MqttClient | null = null;
  private connected = false;
  private isProcessingSequence = false;
  private isProcessingDiscovery = false;
  private reloadInProgress = false;
  private lastSuccessAt = 0;
  private lastErrorMessage: string | null = null;
  private lastErrorCode: string | null = null;
  private lastErrorAt: number | null = null;
  private intentionalDisconnect = false;
  private publishQueue: Promise<void> = Promise.resolve();

  private cachedDiscoveryUnit: HeatRecoveryUnit | null = null;
  /** Last state sent per custom timeline switch, so each tick only sends changes. */
  private readonly customSwitchStates = new Map<number, "ON" | "OFF">();
  private messageQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly envConfig: AppConfig["mqtt"],
    private readonly settingsRepo: SettingsRepository,
    private readonly timelineScheduler: TimelineScheduler,
    private readonly logger: Logger,
    /** Supplies the fallback unit when none is selected in Settings. */
    private readonly hruService: Pick<HruService, "getAllUnits"> = { getAllUnits: () => [] },
  ) {
    super();
  }

  public static async testConnection(
    settings: MqttSettings,
    logger: Logger,
  ): Promise<{ success: boolean; message?: string }> {
    const clientId = `luftuj-test-${randomUUID()}`;

    logger.info(
      { host: settings.host, port: settings.port, clientId },
      "MQTT: Testing connection (v5)",
    );

    return new Promise((resolve) => {
      const client = mqtt.connect({
        host: settings.host,
        port: settings.port,
        protocol: "mqtt",
        username: settings.user ?? undefined,
        password: settings.password ?? undefined,
        clientId,
        clean: true,
        protocolVersion: 5,
        connectTimeout: 5000,
        reconnectPeriod: 0,
        family: 4,
      } as mqtt.IClientOptions & { family?: 4 | 6 });

      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let errorMessage: string | undefined;

      function finish(ok: boolean, msg?: string) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        client.end(true);
        resolve({ success: ok, message: msg });
      }

      client.on("connect", () => finish(true));

      client.on("error", (e) => {
        errorMessage = e.message;
      });

      client.on("close", () => {
        if (!finished) {
          finish(false, errorMessage || "Connection closed");
        }
      });

      timer = setTimeout(() => {
        if (!finished) {
          finish(false, errorMessage || "Connection timeout");
        }
      }, 6000);
    });
  }

  public isConnected(): boolean {
    return !!this.client && this.connected;
  }

  public getStatus(): MqttConnectionStatus {
    return {
      connected: this.isConnected(),
      lastErrorMessage: this.lastErrorMessage,
      lastErrorCode: this.lastErrorCode,
      lastErrorAt: this.lastErrorAt,
    };
  }

  public async connect(): Promise<void> {
    this.intentionalDisconnect = false;

    if (this.client) {
      this.logger.warn("MQTT: Connect called but client already exists. Ignoring.");
      return;
    }

    const config = this.resolveConfig();
    if (!config.host) {
      this.logger.info("MQTT: Host not configured, skipping start");
      return;
    }

    const brokerUrl = `mqtt://${config.host}:${config.port}`;
    const savedUnitIdForId = this.settingsRepo.getLastUnitId();
    const instanceId = savedUnitIdForId ? String(savedUnitIdForId) : randomUUID();
    const clientId = `${STATIC_CLIENT_ID_PREFIX}-${instanceId}`;

    this.logger.info(
      {
        brokerUrl,
        clientId,
        user: config.user,
      },
      "MQTT: Initializing service (v5)",
    );

    try {
      // Use explicit host/port instead of URL to ensure family option is applied
      // URL-based connections may not properly forward socket options
      // Attempt to provide a more stable session with LWT and shorter keepalive
      const lastUnitId = savedUnitIdForId;
      const will = lastUnitId
        ? {
            topic: `${BASE_TOPIC}/${lastUnitId}/status`,
            payload: "offline",
            qos: 1,
            retain: true,
          }
        : undefined;

      this.client = mqtt.connect({
        host: config.host,
        port: config.port,
        protocol: "mqtt",
        username: config.user ?? undefined,
        password: config.password ?? undefined,
        clientId,
        clean: false,
        keepalive: 60,
        protocolVersion: 5,
        reconnectPeriod: 5000,
        connectTimeout: 10000,
        will,
        family: 4,
      } as mqtt.IClientOptions & { family?: 4 | 6 });

      this.setupEventListeners();
      this.logger.info("MQTT: Client initialized successfully");
    } catch (err) {
      this.logger.error({ err }, "MQTT: Failed to initialize client");
      this.client = null;
    }
  }

  public async disconnect(): Promise<void> {
    if (this.client) {
      this.logger.info("MQTT: Disconnecting...");
      this.intentionalDisconnect = true;
      try {
        await this.client.endAsync(true);
        this.logger.info("MQTT: Disconnected successfully");
      } catch (err) {
        this.logger.error({ err }, "MQTT: Error during disconnect");
      }
      this.client = null;
      this.connected = false;
    }
  }

  public async publishDiscovery(unit: HeatRecoveryUnit): Promise<boolean> {
    this.logger.info(
      { unitCode: unit.code, unitName: unit.name, connected: this.connected },
      "MQTT: publishDiscovery called",
    );

    const previousUnit = this.cachedDiscoveryUnit;
    const oldUnitId = previousUnit ? this.slugify(previousUnit.code || previousUnit.name) : null;

    // runDiscoveryCycle() below reads this.cachedDiscoveryUnit internally, so it
    // must be set before calling it - but roll back on failure (see catch below)
    // so a failed swap doesn't leave publishState()/future discovery calls
    // treating an unconfirmed unit as if it were already active.
    this.cachedDiscoveryUnit = unit;

    if (this.connected) {
      try {
        const newUnitId = this.slugify(unit.code || unit.name);

        if (oldUnitId && oldUnitId !== newUnitId) {
          this.logger.info(
            { oldUnitId, newUnitId },
            "MQTT: Unit changed, updating command subscriptions",
          );
          await this.unsubscribeFromCommands(oldUnitId);
          await this.subscribeToCommands(newUnitId);
        }

        await this.runDiscoveryCycle();
        this.logger.info({ unitId: newUnitId }, "MQTT: Discovery published successfully");
      } catch (err) {
        this.cachedDiscoveryUnit = previousUnit;
        this.logger.error({ err }, "MQTT: publishDiscovery failed, rolled back cached unit");
        throw err;
      }
    } else {
      this.logger.info("MQTT: Not connected, discovery cached for later");
    }

    return true;
  }

  /**
   * Manually trigger a discovery refresh (e.g. after mode changes)
   */
  public async refreshDiscovery() {
    this.logger.info("MQTT: Manual discovery refresh triggered");
    try {
      await this.runDiscoveryCycle();
      this.logger.info("MQTT: Manual discovery refresh successful");
    } catch (err) {
      this.logger.error({ err }, "MQTT: Manual discovery refresh failed");
    }
  }

  public async publishState(state: {
    power?: number;
    temperature?: number;
    mode?: string | number;
    mode_formatted?: string;
    native_mode_formatted?: string;
    boost_remaining?: number;
    boost_name?: string;
    /** Stable season key. Published as an attribute so automations can match it. */
    active_season?: string;
    /** False while the unit does not answer: the unit's sensors are then unavailable in Home Assistant. */
    unit_online?: boolean;
  }): Promise<void> {
    if (!this.client) {
      this.logger.warn("MQTT: Cannot publish state - client not initialized");
      return;
    }
    if (!this.connected) {
      this.logger.warn("MQTT: Cannot publish state - not connected, waiting for reconnect...");
      return;
    }
    if (!this.cachedDiscoveryUnit) {
      this.logger.warn("MQTT: Cannot publish state - no discovery unit cached");
      return;
    }

    const unit = this.cachedDiscoveryUnit;
    const unitId = this.slugify(unit.code || unit.name);
    const topic = `${BASE_TOPIC}/${unitId}/state`;

    const modeVar = unit.variables.find((v) => v.class === "mode" || v.name === "mode");
    const modeOptions = modeVar?.options ?? [];

    const langRaw = getAppSetting(LANGUAGE_SETTING_KEY);
    const lang = typeof langRaw === "string" && langRaw ? (langRaw.split("-")[0] ?? "en") : "en";
    const modeStrings = getModeLabels(lang);

    function translateModeKey(raw?: string | number) {
      if (raw === undefined || raw === null) return undefined;
      const key = String(raw).trim();
      if (!key) return undefined;
      // Definitions point anywhere in the bundle, not just at `hru.modes.*`.
      return resolveLocaleKey(lang, key) ?? modeStrings[key];
    }

    function resolveModeLabel(val?: string | number) {
      if (val === undefined || val === null) return undefined;
      const numeric = typeof val === "number" ? val : Number(val);
      const match = modeOptions.find((o) => o.value === numeric);
      if (match) {
        const label = match.label;
        const key = typeof label === "string" ? label : label?.text;
        // `translate: false` marks free text, shown as written.
        const translatable = typeof label === "string" || label?.translate;
        const translated = translatable ? translateModeKey(key) : undefined;
        if (translated) return translated;
        if (key) return key;
      }
      if (typeof val === "string") return translateModeKey(val) ?? val;
      return String(val);
    }

    const resolvedModeFormatted = resolveModeLabel(state.mode_formatted) ?? state.mode_formatted;
    const resolvedNativeMode =
      resolveModeLabel(state.native_mode_formatted) ?? state.native_mode_formatted;
    const resolvedRawMode = resolveModeLabel(state.mode) ?? state.mode;

    // Select variables arrive as locale keys - `toDisplayValue` leaves them that
    // way for the web UI to translate in the browser. Home Assistant has no such
    // step, so every variable is resolved here, not just the mode.
    const localizedVariables: Record<string, string> = {};
    // One entry per variable name, which the typed signature cannot spell out.
    const stateValues = state as Record<string, unknown>;
    for (const variable of unit.variables) {
      const raw = stateValues[variable.name];
      if (typeof raw !== "string") continue;

      const option = variable.options?.find((candidate) => {
        const text = typeof candidate.label === "string" ? candidate.label : candidate.label?.text;
        return text === raw;
      });
      // Only actual option labels are looked up; translating any string that
      // happens to match a key would rewrite readings it has no business to.
      if (!option) continue;
      if (typeof option.label !== "string" && !option.label?.translate) continue;

      const translated = resolveLocaleKey(lang, raw);
      if (translated) localizedVariables[variable.name] = translated;
    }

    // The sensor shows the name; the key stays in `active_season_key`, which the
    // entity exposes as an attribute so automations keep something stable.
    const seasonKey = state.active_season;
    const seasonName =
      seasonKey && seasonKey !== "-" ? this.resolveSeasonName(seasonKey, lang) : seasonKey;

    // While the unit does not answer its values go out as null: the sensors' templates then find the key (an
    // unknown value) instead of logging a missing attribute on every publish.
    const offline = state.unit_online === false;
    const unitNulls = offline
      ? Object.fromEntries(unit.variables.map((variable) => [variable.name, null]))
      : {};

    const payload = JSON.stringify({
      ...unitNulls,
      ...state,
      ...localizedVariables,
      ...this.customOverrideStateFields(),
      active_season: seasonName,
      active_season_key: seasonKey,
      mode: resolvedRawMode ?? (offline ? null : undefined),
      mode_formatted: resolvedModeFormatted,
      native_mode_formatted: resolvedNativeMode,
      mode_display: resolvedModeFormatted ?? resolvedNativeMode ?? resolvedRawMode,
    });

    try {
      await this.client.publishAsync(topic, payload, { qos: 2, retain: true });
      this.lastSuccessAt = Date.now();
      this.logger.debug({ topic, state }, "MQTT: State published successfully");
    } catch (err) {
      this.logger.error({ err }, "MQTT: Failed to publish state");
    }

    // Catches an override that expired on its own since the last publish.
    await this.publishCustomOverrideState();
  }

  /**
   * Unit id custom timelines and modes are stored under - the Settings one,
   * not the topic slug. The same resolution the routes and the scheduler use:
   * with a different fallback here, an install that never selected a unit had
   * its timelines created under one unit and its switches published for
   * another.
   */
  private settingsUnitId(): string | null {
    try {
      return resolveCurrentUnitId(this.hruService);
    } catch {
      return null;
    }
  }

  /** The season's own name when the user gave it one, else the translated default. */
  private resolveSeasonName(seasonKey: string, lang: string): string {
    try {
      const season = getSeasons(this.settingsUnitId()).find(
        (candidate) => candidate.seasonKey === seasonKey,
      );
      if (season) return seasonDisplayName(season, lang);
    } catch {
      // A state publish must not fail over a display name.
    }
    return resolveLocaleKey(lang, `settings.seasons.names.${seasonKey}`) ?? seasonKey;
  }

  /** Override fields of the state payload. Empty when no override is pending or running. */
  private customOverrideStateFields(): Record<string, string | number | null> {
    try {
      const override = readCustomOverride();
      if (!override) return { custom_timeline_id: null, custom_timeline_name: "-" };
      const phase = overridePhase(override);
      if (phase === "expired") return { custom_timeline_id: null, custom_timeline_name: "-" };
      return {
        custom_timeline_id: override.customTimelineId,
        custom_timeline_name: getCustomTimeline(override.customTimelineId)?.name ?? "-",
        custom_timeline_until: override.endsAt,
        ...(phase === "scheduled" ? { custom_timeline_starts: override.startsAt } : {}),
      };
    } catch {
      return {};
    }
  }

  /** Id of the custom timeline the override is applying right now on this unit, if any. */
  private applyingCustomTimelineId(): number | null {
    const override = readCustomOverride();
    if (!override || overridePhase(override) !== "active") return null;
    const timeline = getCustomTimeline(override.customTimelineId);
    if (!timeline) return null;
    return timeline.hruId === this.settingsUnitId() ? timeline.id : null;
  }

  /**
   * One retained ON/OFF per published custom timeline switch: ON only for the
   * timeline the override is applying now. Sends only what changed, unless
   * `force` - after discovery, when Home Assistant may have lost the states.
   */
  public async publishCustomOverrideState(force = false): Promise<void> {
    if (!this.client || !this.connected || !this.cachedDiscoveryUnit) return;
    let ids: number[];
    let applying: number | null;
    try {
      ids = this.settingsRepo.getDiscoveredCustomTimelines();
      applying = this.applyingCustomTimelineId();
    } catch (err) {
      this.logger.warn({ err }, "MQTT: Could not resolve custom override state");
      return;
    }

    const unitId = this.slugify(this.cachedDiscoveryUnit.code || this.cachedDiscoveryUnit.name);
    for (const id of ids) {
      const next = id === applying ? "ON" : "OFF";
      if (!force && this.customSwitchStates.get(id) === next) continue;
      try {
        await this.client.publishAsync(
          `${BASE_TOPIC}/${unitId}/custom_timeline/${id}/state`,
          next,
          {
            qos: 1,
            retain: true,
          },
        );
        this.customSwitchStates.set(id, next);
      } catch (err) {
        this.logger.error({ err, id }, "MQTT: Failed to publish custom timeline switch state");
      }
    }
  }

  public async reloadConfig(): Promise<void> {
    if (this.reloadInProgress) {
      this.logger.debug("MQTT: reloadConfig() already in progress, ignoring");
      return;
    }
    this.reloadInProgress = true;
    this.logger.info("MQTT: reloadConfig() called, reconnecting...");
    try {
      await this.disconnect();
      await this.connect();
    } finally {
      this.reloadInProgress = false;
    }
  }

  public getLastDiscoveryTime(): string | null {
    return this.settingsRepo.getLastDiscoveryTime();
  }

  public setLastDiscoveryTime(time: string): void {
    this.settingsRepo.setLastDiscoveryTime(time);
  }

  public getLastSuccessAt(): number | null {
    return this.lastSuccessAt > 0 ? this.lastSuccessAt : null;
  }

  private async unsubscribeFromCommands(unitId: string) {
    if (!this.client) return;
    const unitBaseTopic = `${BASE_TOPIC}/${unitId}`;
    try {
      await this.client.unsubscribeAsync(`${unitBaseTopic}/boost_duration/set`);
      await this.client.unsubscribeAsync(`${unitBaseTopic}/boost/cancel`);
      await this.client.unsubscribeAsync(`${unitBaseTopic}/boost/+/start`);
      await this.client.unsubscribeAsync(`${unitBaseTopic}/boost/+/start_infinite`);
      await this.client.unsubscribeAsync(`${unitBaseTopic}/custom_timeline/+/set`);
      this.logger.info({ unitId }, "MQTT: Unsubscribed from old unit commands successfully");
    } catch (err) {
      this.logger.error({ err, unitId }, "MQTT: Failed to unsubscribe from commands");
    }
  }

  private async throttledPublish(
    topic: string,
    payload: string | Buffer,
    options?: mqtt.IClientPublishOptions,
  ): Promise<void> {
    if (!this.client || !this.connected) {
      this.logger.warn({ topic }, "MQTT: Skipping publish - not connected");
      return;
    }

    const task = this.publishQueue.then(async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, PUBLISH_DELAY_MS));
        if (!this.client || !this.connected) {
          this.logger.warn({ topic }, "MQTT: Publish cancelled - connection lost mid-queue");
          return;
        }
        await this.client.publishAsync(topic, payload, options);
        this.lastSuccessAt = Date.now();
      } catch (err) {
        this.logger.error({ err, topic }, "MQTT: Failed to publish (throttled)");
        throw err;
      }
    });

    // Recover the chain so one failed publish doesn't poison the rest; the error
    // still reaches this caller via `await task`.
    this.publishQueue = task.catch(() => {});

    await task;
  }

  private resolveConfig(): AppConfig["mqtt"] {
    const dbSettings = this.settingsRepo.getMqttSettings();
    if (dbSettings) {
      if (dbSettings.enabled) {
        return {
          host: dbSettings.host,
          port: dbSettings.port,
          user: dbSettings.user ?? null,
          password: dbSettings.password ?? null,
        };
      }
      return { host: null, port: 1883, user: null, password: null };
    }
    return this.envConfig;
  }

  private setupEventListeners() {
    if (!this.client) return;

    this.client.on("connect", (connack) => {
      this.logger.info({ connack, clientId: this.client?.options?.clientId }, "MQTT: Connected");
      this.connected = true;
      this.lastSuccessAt = Date.now();
      this.lastErrorMessage = null;
      this.lastErrorCode = null;
      this.lastErrorAt = null;

      // Sequence all operations to prevent flooding the broker
      // The broker has receiveMaximum limit (e.g., 20) that can be exceeded
      // if we fire all operations in parallel
      void this.handleConnectSequence();
    });

    this.setupEventListenersContinued();
  }

  private async handleConnectSequence(): Promise<void> {
    if (this.isProcessingSequence) {
      this.logger.debug("MQTT: Connect sequence already in progress, skipping");
      return;
    }
    this.isProcessingSequence = true;

    this.logger.info(
      { cachedUnit: !!this.cachedDiscoveryUnit, connected: this.connected },
      "MQTT: handleConnectSequence starting",
    );

    try {
      if (!this.cachedDiscoveryUnit) {
        this.logger.info("MQTT: No cached unit, emitting connect for HruMonitor to populate");
        this.emit("connect");
        return;
      }

      const unitId = this.slugify(this.cachedDiscoveryUnit.code || this.cachedDiscoveryUnit.name);

      try {
        this.logger.info({ unitId }, "MQTT: Step 1 - Subscribing to commands");
        await this.subscribeToCommands(unitId);

        this.logger.info({ unitId }, "MQTT: Step 2 - Publishing availability");
        await this.publishAvailability(unitId, "online");

        this.logger.info({ unitId }, "MQTT: Step 3 - Waiting 100ms");
        await new Promise((resolve) => setTimeout(resolve, 100));

        this.logger.info({ unitId }, "MQTT: Step 4 - Running discovery cycle");
        await this.runDiscoveryCycle();

        this.logger.info({ unitId }, "MQTT: Step 5 - Emitting connect event");
        this.emit("connect");
        this.logger.info({ unitId }, "MQTT: Connect sequence completed successfully");
      } catch (err) {
        this.logger.error({ err }, "MQTT: Connect sequence failed");
        this.emit("connect");
      }
    } finally {
      this.isProcessingSequence = false;
    }
  }

  private setupEventListenersContinued() {
    if (!this.client) return;

    this.client.on("reconnect", () => {
      this.logger.info("MQTT: Attempting reconnect...");
    });

    this.client.on("error", (err) => {
      this.logger.error(
        { err, code: err?.name, message: err?.message },
        "MQTT: Error event received",
      );
      this.connected = false;
      if (!this.intentionalDisconnect) {
        this.lastErrorMessage = stringifyMqttError(err);
        this.lastErrorCode = classifyMqttError(err);
        this.lastErrorAt = Date.now();
      }
      this.emit("disconnect");
    });

    this.client.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      // "error" almost always fires before "close" for a real failure - only
      // stamp a generic code here if nothing more specific was already
      // captured AND this wasn't our own intentional disconnect()/reloadConfig()
      // call, i.e. a genuine broker-initiated disconnect with no error event.
      if (this.lastErrorCode === null && !this.intentionalDisconnect) {
        this.lastErrorMessage = "Connection closed";
        this.lastErrorCode = "CONNECTION_CLOSED";
        this.lastErrorAt = Date.now();
      }
      if (wasConnected) {
        this.logger.warn(
          {
            lastSuccessAt: this.lastSuccessAt,
            secondsSinceSuccess: Math.round((Date.now() - this.lastSuccessAt) / 1000),
          },
          "MQTT: Connection closed unexpectedly",
        );
      }
      this.emit("disconnect");
    });

    this.client.on("offline", () => {
      this.logger.warn("MQTT: Client offline event received");
    });

    this.client.on("disconnect", (packet) => {
      this.logger.warn(
        { reasonCode: packet?.reasonCode, properties: packet?.properties },
        "MQTT: Disconnect packet received from broker",
      );
    });

    this.client.on("message", (topic, message) => {
      // Sequence message processing to prevent race conditions
      this.messageQueue = this.messageQueue
        .then(async () => {
          await this.handleIncomingMessage(topic, message.toString());
        })
        .catch((err) => {
          this.logger.error({ err }, "MQTT: Message processing error");
        });
    });
  }

  private async subscribeToCommands(unitId: string) {
    if (!this.client) return;
    const unitBaseTopic = `${BASE_TOPIC}/${unitId}`;
    try {
      await this.client.subscribeAsync(`${unitBaseTopic}/boost_duration/set`);
      await this.client.subscribeAsync(`${unitBaseTopic}/boost/cancel`);
      await this.client.subscribeAsync(`${unitBaseTopic}/boost/+/start`);
      await this.client.subscribeAsync(`${unitBaseTopic}/boost/+/start_infinite`);
      await this.client.subscribeAsync(`${unitBaseTopic}/custom_timeline/+/set`);
      this.logger.info({ unitId }, "MQTT: Subscribed to unit commands successfully");
    } catch (err) {
      this.logger.error({ err, unitId }, "MQTT: Failed to subscribe to commands");
    }
  }

  private async handleIncomingMessage(topic: string, rawPayload: string) {
    try {
      if (!this.cachedDiscoveryUnit) {
        this.logger.warn({ topic }, "MQTT: Received message but no discovery unit cached");
        return;
      }

      const payload = rawPayload.trim();
      const unitId = this.slugify(this.cachedDiscoveryUnit.code || this.cachedDiscoveryUnit.name);
      const unitBaseTopic = `${BASE_TOPIC}/${unitId}`;

      this.logger.info({ topic, payload, unitBaseTopic }, "MQTT: Incoming message processing");

      if (topic === `${unitBaseTopic}/boost_duration/set`) {
        const duration = Number.parseInt(payload, 10);
        if (!Number.isNaN(duration) && duration >= 5 && duration <= 480) {
          this.logger.info({ duration }, "MQTT: Execute Boost Duration Set");
          this.settingsRepo.setBoostDuration(duration);
          await this.client?.publishAsync(
            `${unitBaseTopic}/boost_duration/state`,
            String(duration),
            {
              qos: 1,
              retain: true,
            },
          );
          this.logger.info({ duration }, "MQTT: Boost duration updated successfully");
        } else {
          this.logger.warn({ payload }, "MQTT: Invalid duration received (must be 5-480)");
        }
      }

      if (topic === `${unitBaseTopic}/boost/cancel` && payload === "CANCEL") {
        this.logger.info("MQTT: Execute Boost Cancel");
        this.settingsRepo.setTimelineOverride(null);
        await this.timelineScheduler.executeScheduledEvent();
        this.emit("command-received");
        this.logger.info("MQTT: Boost cancelled successfully");
      }

      const startBoostMatch = new RegExp(
        String.raw`^${this.escapeRegExp(unitBaseTopic)}/boost/(\d+)/start$`,
      ).exec(topic);
      if (startBoostMatch && payload === "START") {
        const modeIdStr = startBoostMatch[1];
        if (!modeIdStr) {
          this.logger.warn("MQTT: Boost start matched but no ID found");
          return;
        }

        const modeId = Number.parseInt(modeIdStr, 10);
        const duration = this.settingsRepo.getBoostDuration();
        const endTime = new Date(Date.now() + duration * 60 * 1000).toISOString();

        const override = this.buildBoostOverrideFor(modeId, duration, endTime);
        if (!override) return;

        this.logger.info({ modeId, duration, override }, "MQTT: Execute Boost Start");
        await this.applyBoostOverride(override);
        this.logger.info("MQTT: Boost activated successfully");
      }

      const startInfiniteBoostMatch = new RegExp(
        String.raw`^${this.escapeRegExp(unitBaseTopic)}/boost/(\d+)/start_infinite$`,
      ).exec(topic);
      if (startInfiniteBoostMatch && payload === "START") {
        const modeIdStr = startInfiniteBoostMatch[1];
        if (!modeIdStr) {
          this.logger.warn("MQTT: Infinite Boost start matched but no ID found");
          return;
        }

        const modeId = Number.parseInt(modeIdStr, 10);
        const endTime = new Date("9999-12-31T23:59:59.999Z").toISOString();

        const override = this.buildBoostOverrideFor(
          modeId,
          INFINITE_BOOST_DURATION_MINUTES,
          endTime,
        );
        if (!override) return;

        this.logger.info({ modeId, override }, "MQTT: Execute Infinite Boost Start");
        await this.applyBoostOverride(override);
        this.logger.info("MQTT: Infinite Boost activated successfully");
      }

      const customSwitchMatch = new RegExp(
        String.raw`^${this.escapeRegExp(unitBaseTopic)}/custom_timeline/(\d+)/set$`,
      ).exec(topic);
      if (customSwitchMatch?.[1] && (payload === "ON" || payload === "OFF")) {
        await this.handleCustomTimelineSwitch(Number.parseInt(customSwitchMatch[1], 10), payload);
      }
    } catch (err) {
      this.logger.error({ err, topic }, "MQTT: Error handling incoming message");
    }
  }

  /**
   * ON makes the timeline the override from now on, without an end - the shape
   * an automation needs ("alarm armed" on, "disarmed" off). OFF ends the
   * override only when it names this timeline, so switching off "Chata" cannot
   * end "Dovolená". A switch has no reply channel: a rejection is logged and
   * the switch state is republished, so Home Assistant shows it off again.
   */
  private async handleCustomTimelineSwitch(customTimelineId: number, payload: "ON" | "OFF") {
    try {
      if (payload === "ON") {
        this.logger.info({ customTimelineId }, "MQTT: Execute custom timeline switch ON");
        await activateCustomOverride(
          { customTimelineId, endsAt: null },
          this.settingsUnitId(),
          this.timelineScheduler,
          this.logger,
        );
      } else {
        const override = readCustomOverride();
        if (
          override?.customTimelineId === customTimelineId &&
          overridePhase(override) !== "expired"
        ) {
          this.logger.info({ customTimelineId }, "MQTT: Execute custom timeline switch OFF");
          await endCustomOverride(this.timelineScheduler, this.logger);
        }
      }
    } catch (err) {
      if (err instanceof CustomOverrideRejectedError) {
        this.logger.error(
          { customTimelineId, code: err.code, missing: err.missing },
          `MQTT: custom timeline switch rejected: ${err.message}`,
        );
      } else {
        this.logger.error({ err, customTimelineId }, "MQTT: custom timeline switch failed");
      }
    } finally {
      // Forced: a rejected ON must flip Home Assistant's optimistic state back.
      await this.publishCustomOverrideState(true);
      this.emit("command-received");
    }
  }

  /**
   * The override an MQTT boost button stores - built the same way as the HTTP
   * boost, with the mode's values frozen at start. The two paths used to differ:
   * the button wrote a bare `{ modeId }`, so an infinite boost that crossed a
   * season boundary silently switched to the new season's values, or was
   * cancelled by the scheduler where the mode had none. A button press has no
   * response channel, so an unconfigured mode is reported in the log and the
   * override is left untouched instead of being replaced by one that would do
   * nothing.
   */
  private buildBoostOverrideFor(
    modeId: number,
    durationMinutes: number,
    endTime: string,
  ): NonNullable<TimelineOverride> | null {
    // Modes are stored under the unit id from HRU settings, not the MQTT topic
    // slug - the same lookup discovery uses to publish the buttons.
    const settingsUnitId =
      this.settingsRepo.getHruSettings()?.unit || this.cachedDiscoveryUnit?.code;
    const modes = this.settingsRepo.getTimelineModes(
      settingsUnitId,
      getActiveSeasonId(settingsUnitId ?? null),
    );
    const mode = modes.find((candidate) => candidate.id === modeId);
    if (!mode) {
      this.logger.warn(
        { settingsUnitId, modeId },
        "MQTT: boost requested for an unknown mode, ignoring",
      );
      return null;
    }
    try {
      return buildBoostOverride(mode, durationMinutes, endTime);
    } catch (err) {
      if (err instanceof BoostModeNotConfiguredError) {
        this.logger.error(
          { settingsUnitId, modeId, mode: mode.name },
          "MQTT: boost mode has no values for the active season, ignoring button press",
        );
        return null;
      }
      throw err;
    }
  }

  /**
   * Stores the override and applies it at once, the way the HTTP boost does:
   * if the apply fails - a configured valve missing from Home Assistant, the
   * HRU rejecting the values - the previous override is restored and
   * re-applied, so a button press cannot leave the dashboard showing a boost
   * that never reached the hardware. A unit that does not answer is not a
   * failure: the boost runs on the valves and the scheduler keeps writing the
   * unit. The failure is logged; a button has no other reply channel.
   */
  private async applyBoostOverride(override: NonNullable<TimelineOverride>): Promise<void> {
    const previous = this.settingsRepo.getTimelineOverride();
    this.settingsRepo.setTimelineOverride(override);
    try {
      await this.timelineScheduler.executeScheduledEventOrThrow();
    } catch (err) {
      this.logger.error(
        { err, modeId: override.modeId },
        "MQTT: boost could not be applied, restoring the previous state",
      );
      this.settingsRepo.setTimelineOverride(previous);
      await this.timelineScheduler.executeScheduledEvent();
      return;
    } finally {
      this.emit("command-received");
    }
  }

  private slugify(text: string): string {
    return text
      .normalize("NFD") // Split accented chars
      .replaceAll(/[\u0300-\u036f]/g, "") // Remove accents
      .toLowerCase()
      .trim()
      .replaceAll("luftator", "") // Avoid valve-like prefixes in MQTT entities
      .replaceAll(/[^a-z0-9]+/g, "_")
      .replaceAll(/(^_|_$)/g, ""); // Remove leading/trailing underscores
  }

  private escapeRegExp(str: string): string {
    return str.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  }

  private async runDiscoveryCycle() {
    this.logger.info(
      { connected: this.connected, hasClient: !!this.client, hasUnit: !!this.cachedDiscoveryUnit },
      "MQTT: runDiscoveryCycle called",
    );

    if (!this.connected) {
      this.logger.warn("MQTT: runDiscoveryCycle skipped - not connected");
      return;
    }
    if (!this.client) {
      this.logger.warn("MQTT: runDiscoveryCycle skipped - no client");
      return;
    }
    if (!this.cachedDiscoveryUnit) {
      this.logger.warn("MQTT: runDiscoveryCycle skipped - no cached unit");
      return;
    }

    if (this.isProcessingDiscovery) {
      this.logger.debug("MQTT: Discovery already in progress, skipping");
      return;
    }
    this.isProcessingDiscovery = true;

    this.logger.info("MQTT: Starting discovery cycle...");

    try {
      await this.internalSendDiscovery(this.cachedDiscoveryUnit);
      this.lastSuccessAt = Date.now();
      this.logger.info("MQTT: Discovery cycle completed successfully");
    } catch (err) {
      this.logger.error({ err }, "MQTT: Discovery cycle failed");
    } finally {
      this.isProcessingDiscovery = false;
    }
  }

  private async internalSendDiscovery(unit: HeatRecoveryUnit) {
    if (!this.client || !this.connected) {
      this.logger.warn("MQTT: internalSendDiscovery called but not connected, skipping");
      return;
    }

    this.logger.info(
      { unitCode: unit.code, unitName: unit.name },
      "MQTT: internalSendDiscovery starting",
    );

    const stableId = this.slugify(unit.code || "default_hru");
    const unitId = this.slugify(unit.code || unit.name);

    const device = {
      identifiers: [`luftuj_hru_device_${stableId}`],
      name: "LUFTaTOR",
      manufacturer: "Luftuj s.r.o.",
      model: unit.name || unit.code || "HRU",
    };

    const unitBaseTopic = `${BASE_TOPIC}/${unitId}`;
    const availability = [
      {
        topic: `${unitBaseTopic}/status`,
        payload_available: "online",
        payload_not_available: "offline",
      },
    ];

    // The unit's own values are unavailable while the unit does not answer, on top of the add-on's availability.
    // A retained state from an older version has no `unit_online` and counts as online.
    const unitAvailability = [
      ...availability,
      {
        topic: `${unitBaseTopic}/state`,
        value_template:
          "{{ 'offline' if value_json.unit_online is defined and not value_json.unit_online else 'online' }}",
      },
    ];

    const lang = this.settingsRepo.getLanguage();
    const strings: LocalizedStrings = getDiscoveryStrings(lang);

    let entityCount = 0;
    this.logger.info({ unitId }, "MQTT: Starting discovery publishing...");

    // Dynamic variables - only those explicitly marked for dashboard (default false)
    for (const variable of unit.variables.filter((v) => v.onDashboard === true)) {
      const label = this.getLocalizedText(variable.label, lang);
      const unitOfMeasure = variable.unit ? this.getLocalizedText(variable.unit, lang) : undefined;

      let deviceClass = undefined;
      let icon = "mdi:eye";

      if (variable.class === "temperature") {
        deviceClass = "temperature";
        icon = "mdi:thermometer";
      } else if (variable.class === "power") {
        if (unitOfMeasure === "%") deviceClass = "power_factor";
        icon = "mdi:fan";
      } else if (variable.class === "mode") {
        icon = "mdi:cog";
      }

      await this.publishSensor(
        unitId,
        variable.name,
        label,
        `{{ value_json.${variable.name} }}`,
        device,
        unitAvailability,
        icon,
        unitOfMeasure,
        deviceClass,
      );
      entityCount++;
      this.logger.debug(
        { unitId, sensor: variable.name },
        "MQTT: Published dynamic sensor discovery",
      );
    }

    // Read-only view of the active season. There is deliberately no command
    // topic: the active season is derived from the calendar, so Home Assistant
    // reacts to it and cannot set it. Retained like every other entity - it was
    // briefly non-retained so that a downgrade would leave no ghost entity, but
    // downgrade is out of scope and the cost was real: after a broker restart
    // the entity would vanish until the add-on happened to republish discovery,
    // silently breaking any automation referencing it.
    await this.publishSensor(
      unitId,
      "active_season",
      strings.active_season,
      "{{ value_json.active_season }}",
      device,
      availability,
      "mdi:sun-snowflake-variant",
      undefined,
      undefined,
      true,
      // Stable key as state_attr(..., 'season_key'); the state is the name.
      '{{ {"season_key": value_json.active_season_key} | tojson }}',
    );
    entityCount++;

    // Standard sensors (computed)
    await this.publishSensor(
      unitId,
      "mode_standard",
      strings.mode,
      "{{ value_json.mode_display }}",
      device,
      availability,
      "mdi:fan",
      undefined,
      undefined,
      true,
      // For automations: whether the unit answers while the mode is shown.
      '{{ {"unit_online": value_json.unit_online | default(true)} | tojson }}',
    );
    entityCount++;

    await this.publishSensor(
      unitId,
      "boost_remaining",
      strings.boost_remaining,
      "{{ value_json.boost_remaining }}",
      device,
      availability,
      "mdi:timer-sand",
      "min",
    );
    entityCount++;

    await this.publishSensor(
      unitId,
      "boost_mode",
      strings.boost_mode,
      "{{ value_json.boost_name }}",
      device,
      availability,
      "mdi:rocket",
    );
    entityCount++;

    await this.publishNumber(
      unitId,
      "boost_duration",
      strings.boost_duration,
      `${unitBaseTopic}/boost_duration/state`,
      `${unitBaseTopic}/boost_duration/set`,
      device,
      availability,
      5,
      480,
      5,
      "min",
      "mdi:clock-fast",
    );
    entityCount++;

    const currentDuration = this.settingsRepo.getBoostDuration();
    await this.throttledPublish(`${unitBaseTopic}/boost_duration/state`, String(currentDuration), {
      qos: 1,
      retain: true,
    });

    await this.publishButton(
      unitId,
      "cancel_boost",
      strings.cancel_boost,
      `${unitBaseTopic}/boost/cancel`,
      "CANCEL",
      device,
      availability,
      "mdi:stop-circle-outline",
    );
    entityCount++;

    const boostCount = await this.updateBoostDiscovery(unitId, unit, device, availability);
    entityCount += boostCount;

    entityCount += await this.updateCustomTimelineDiscovery(unitId, device, availability);

    await this.publishAvailability(unitId, "online");
    this.logger.info({ unitId, stableId, entityCount }, "MQTT: Discovery cycle complete");
  }

  private getLocalizedText(text: LocalizedText, lang: string): string {
    if (typeof text === "string") return text;
    if (text.translate) {
      const translated = resolveLocaleKey(lang, text.text);
      if (translated) return translated;
    }
    return text.text;
  }

  private async publishSensor(
    unitId: string,
    id: string,
    name: string,
    template: string,
    device: object,
    availability: object[],
    icon?: string,
    unit_of_measure?: string,
    device_class?: string,
    retain = true,
    attributesTemplate?: string,
  ) {
    if (!this.client || !this.connected) return;
    const payload = {
      name,
      unique_id: `luftuj_hru_${unitId}_${id}`,
      state_topic: `${BASE_TOPIC}/${unitId}/state`,
      value_template: template,
      device,
      availability,
      // Every entry must say online, the add-on's and (for the unit's values) the unit's.
      ...(availability.length > 1 ? { availability_mode: "all" } : {}),
      ...(icon ? { icon } : {}),
      ...(unit_of_measure ? { unit_of_measurement: unit_of_measure } : {}),
      ...(device_class ? { device_class } : {}),
      ...(attributesTemplate
        ? {
            json_attributes_topic: `${BASE_TOPIC}/${unitId}/state`,
            json_attributes_template: attributesTemplate,
          }
        : {}),
    };
    await this.throttledPublish(
      `${DISCOVERY_PREFIX}/sensor/luftuj_hru_${unitId}/${id}/config`,
      JSON.stringify(payload),
      { qos: 1, retain },
    );
  }

  private async publishNumber(
    unitId: string,
    id: string,
    name: string,
    state_topic: string,
    command_topic: string,
    device: object,
    availability: object[],
    min: number,
    max: number,
    step: number,
    unit_of_measurement: string,
    icon: string,
  ) {
    if (!this.client || !this.connected) return;
    const payload = {
      name,
      unique_id: `luftuj_hru_${unitId}_${id}`,
      state_topic,
      command_topic,
      min,
      max,
      step,
      unit_of_measurement,
      icon,
      device,
      availability,
    };
    await this.throttledPublish(
      `${DISCOVERY_PREFIX}/number/luftuj_hru_${unitId}/${id}/config`,
      JSON.stringify(payload),
      { qos: 1, retain: true },
    );
  }

  private async publishButton(
    unitId: string,
    id: string,
    name: string,
    command_topic: string,
    payload_press: string,
    device: object,
    availability: object[],
    icon: string,
  ) {
    if (!this.client || !this.connected) return;
    const payload = {
      name,
      unique_id: `luftuj_hru_${unitId}_${id}`,
      command_topic,
      payload_press,
      icon,
      device,
      availability,
    };
    await this.throttledPublish(
      `${DISCOVERY_PREFIX}/button/luftuj_hru_${unitId}/${id}/config`,
      JSON.stringify(payload),
      { qos: 1, retain: true },
    );
  }

  private async publishSwitch(
    unitId: string,
    id: string,
    name: string,
    state_topic: string,
    command_topic: string,
    device: object,
    availability: object[],
    icon: string,
  ) {
    if (!this.client || !this.connected) return;
    const payload = {
      name,
      unique_id: `luftuj_hru_${unitId}_${id}`,
      object_id: `luftuj_hru_${unitId}_${id}`,
      state_topic,
      command_topic,
      payload_on: "ON",
      payload_off: "OFF",
      icon,
      device,
      availability,
    };
    await this.throttledPublish(
      `${DISCOVERY_PREFIX}/switch/luftuj_hru_${unitId}/${id}/config`,
      JSON.stringify(payload),
      { qos: 1, retain: true },
    );
  }

  /**
   * One switch per custom timeline of the active unit, identified by the
   * timeline id - a rename changes the entity's name, never the entity. Switches
   * of deleted timelines are removed.
   */
  private async updateCustomTimelineDiscovery(
    unitId: string,
    device: object,
    availability: object[],
  ): Promise<number> {
    const settingsUnitId = this.settingsUnitId();
    const timelines = settingsUnitId ? getCustomTimelines(settingsUnitId) : [];
    const current = new Set(timelines.map((timeline) => timeline.id));

    for (const id of this.settingsRepo.getDiscoveredCustomTimelines()) {
      if (current.has(id)) continue;
      this.logger.info({ id }, "MQTT: Removing custom timeline switch (timeline was deleted)");
      await this.removeDiscoveryEntity(unitId, "switch", `custom_timeline_${id}`);
      await this.throttledPublish(`${BASE_TOPIC}/${unitId}/custom_timeline/${id}/state`, "", {
        qos: 1,
        retain: true,
      });
      this.customSwitchStates.delete(id);
    }

    for (const timeline of timelines) {
      await this.publishSwitch(
        unitId,
        `custom_timeline_${timeline.id}`,
        timeline.name,
        `${BASE_TOPIC}/${unitId}/custom_timeline/${timeline.id}/state`,
        `${BASE_TOPIC}/${unitId}/custom_timeline/${timeline.id}/set`,
        device,
        availability,
        "mdi:calendar-clock",
      );
    }

    this.settingsRepo.setDiscoveredCustomTimelines([...current]);
    await this.publishCustomOverrideState(true);
    this.logger.info({ count: timelines.length }, "MQTT: Custom timeline discovery updated");
    return timelines.length;
  }

  private async removeDiscoveryEntity(unitId: string, outputType: string, id: string) {
    if (!this.client || !this.connected) return;
    await this.throttledPublish(
      `${DISCOVERY_PREFIX}/${outputType}/luftuj_hru_${unitId}/${id}/config`,
      "",
      { qos: 1, retain: true },
    );
  }

  private async cleanupPreviousUnitDiscovery(
    oldUnitId: string,
    prevBoostMap: Record<number, string>,
  ): Promise<void> {
    if (!this.client || !this.connected) return;
    this.logger.info({ oldUnitId }, "MQTT: Cleaning up discovery for previous unit");

    await this.removeDiscoveryEntity(oldUnitId, "number", "boost_duration");
    await this.removeDiscoveryEntity(oldUnitId, "button", "cancel_boost");

    for (const oldSlug of Object.values(prevBoostMap)) {
      await this.removeDiscoveryEntity(oldUnitId, "button", `boost_${oldSlug}`);
      await this.removeDiscoveryEntity(oldUnitId, "button", `boost_${oldSlug}_infinite`);
    }

    for (const id of this.settingsRepo.getDiscoveredCustomTimelines()) {
      await this.removeDiscoveryEntity(oldUnitId, "switch", `custom_timeline_${id}`);
    }
    this.settingsRepo.setDiscoveredCustomTimelines([]);

    for (const sensorId of [
      "active_season",
      "mode_standard",
      "boost_remaining",
      "boost_mode",
      "power",
      "temperature",
      "mode",
      "native_mode",
    ]) {
      await this.removeDiscoveryEntity(oldUnitId, "sensor", sensorId);
    }
  }

  private async updateBoostDiscovery(
    unitId: string,
    unit: HeatRecoveryUnit,
    device: object,
    availability: object[],
  ): Promise<number> {
    const lastUnitId = this.settingsRepo.getLastUnitId();
    // ID-to-Slug mapping for reliable cleanup
    const prevBoostMap = this.settingsRepo.getDiscoveredBoosts();
    if (lastUnitId && lastUnitId !== unitId) {
      this.logger.info(
        { lastUnitId, newUnitId: unitId },
        "MQTT: Unit ID changed, cleaning up old discovery entities",
      );
      await this.cleanupPreviousUnitDiscovery(lastUnitId, prevBoostMap);
    }
    this.settingsRepo.setLastUnitId(unitId);
    const currentBoostMap: Record<number, string> = { ...prevBoostMap };

    // Get unit ID for DB lookup - modes are stored with hruId from HRU settings, not unit.id
    // This aligns with how the API retrieves modes via getCurrentUnitId()
    const hruSettings = this.settingsRepo.getHruSettings();
    const settingsUnitId = hruSettings?.unit || unit.code;
    // Boost buttons are published for every mode regardless of which season is
    // active, so the discovery set never churns on a season change. Values are
    // still resolved against the active season, and a press on a mode that is
    // unconfigured there fails loudly rather than silently doing nothing.
    const modes = this.settingsRepo.getTimelineModes(
      settingsUnitId,
      getActiveSeasonId(settingsUnitId ?? null),
    );
    let activeBoostCount = 0;

    const boostModes = modes.filter((m) => m.isBoost);
    this.logger.info(
      {
        settingsUnitId,
        unitId,
        totalModes: modes.length,
        boostModes: boostModes.length,
        prevBoostCount: Object.keys(prevBoostMap).length,
      },
      "MQTT: Boost discovery starting",
    );

    // Process ALL modes: register boosts, explicitly delete non-boosts OR modes from other units
    for (const m of modes) {
      const slug = this.slugify(m.name);
      // Compare m.hruId with settingsUnitId directly (no slugification needed)
      // Modes are stored with the raw settings unit ID, not slugified
      const isRelevantUnit = !m.hruId || m.hruId === settingsUnitId;

      if (m.isBoost && isRelevantUnit) {
        currentBoostMap[m.id] = slug;
        activeBoostCount++;
        await this.publishBoostButtons(
          unitId,
          m.id,
          m.name,
          slug,
          prevBoostMap,
          device,
          availability,
        );
      } else {
        await this.removeBoostButtons(unitId, m.id, m.name, slug, prevBoostMap, currentBoostMap);
      }
    }

    await this.cleanupDeletedBoostModes(unitId, modes, prevBoostMap, currentBoostMap);

    this.settingsRepo.setDiscoveredBoosts(currentBoostMap);
    this.logger.info({ count: activeBoostCount }, "MQTT: Boost discovery updated");
    return activeBoostCount * 2; // Each boost has 2 buttons (normal + infinite)
  }

  private async publishBoostButtons(
    unitId: string,
    modeId: number,
    modeName: string,
    slug: string,
    prevBoostMap: Record<number, string>,
    device: object,
    availability: object[],
  ) {
    // Delete both old slug topics if renamed. Removing only the plain button
    // left the old "∞" button in Home Assistant forever, still starting the
    // renamed mode.
    if (prevBoostMap[modeId] && prevBoostMap[modeId] !== slug) {
      const oldSlug = prevBoostMap[modeId];
      await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}`);
      await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}_infinite`);
    }

    await this.publishButton(
      unitId,
      `boost_${slug}`,
      modeName,
      `${BASE_TOPIC}/${unitId}/boost/${modeId}/start`,
      "START",
      device,
      availability,
      "mdi:rocket-launch",
    );

    await this.publishButton(
      unitId,
      `boost_${slug}_infinite`,
      `${modeName} ∞`,
      `${BASE_TOPIC}/${unitId}/boost/${modeId}/start_infinite`,
      "START",
      device,
      availability,
      "mdi:all-inclusive",
    );
  }

  private async removeBoostButtons(
    unitId: string,
    modeId: number,
    modeName: string,
    slug: string,
    prevBoostMap: Record<number, string>,
    currentBoostMap: Record<number, string>,
  ) {
    if (prevBoostMap[modeId]) {
      const oldSlug = prevBoostMap[modeId];
      this.logger.info(
        { modeId, modeName, slug: oldSlug },
        "MQTT: Removing boost button (tracked)",
      );
      await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}`);
      await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}_infinite`);
      delete currentBoostMap[modeId];
    }

    // Also remove under the current slug: covers a button that exists although
    // prevBoostMap lost track of it.
    await this.removeDiscoveryEntity(unitId, "button", `boost_${slug}`);
    await this.removeDiscoveryEntity(unitId, "button", `boost_${slug}_infinite`);
  }

  private async cleanupDeletedBoostModes(
    unitId: string,
    modes: TimelineMode[],
    prevBoostMap: Record<number, string>,
    currentBoostMap: Record<number, string>,
  ) {
    // Cleanup modes that were deleted from DB entirely (present in prevBoostMap but not in modes)
    const modeIds = new Set(modes.map((m) => m.id));
    for (const modeIdStr of Object.keys(prevBoostMap)) {
      const modeId = Number.parseInt(modeIdStr, 10);
      if (!modeIds.has(modeId)) {
        const oldSlug = prevBoostMap[modeId];
        this.logger.info(
          { modeId, slug: oldSlug },
          "MQTT: Removing boost button (mode was deleted)",
        );
        await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}`);
        await this.removeDiscoveryEntity(unitId, "button", `boost_${oldSlug}_infinite`);
        delete currentBoostMap[modeId];
      }
    }
  }

  private async publishAvailability(unitId: string, status: "online" | "offline") {
    if (!this.client) return;
    try {
      await this.client.publishAsync(`${BASE_TOPIC}/${unitId}/status`, status, {
        qos: 1,
        retain: true,
      });
      this.logger.info({ unitId, status }, "MQTT: Availability published successfully");
    } catch (err) {
      this.logger.error({ err, unitId }, "MQTT: Failed to publish availability");
    }
  }
}
