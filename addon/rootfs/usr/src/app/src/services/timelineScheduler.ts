import type { Logger } from "pino";
import { isNonValveEntity, type ValveController } from "../core/valveManager.js";
import type { HomeAssistantClient } from "./homeAssistantClient.js";
import {
  getActiveSeasonId,
  getAppSetting,
  getSeasons,
  getTimelineEvents,
  getTimelineModes,
  type TimelineEvent,
} from "./database.js";
import { isSeasonsFeatureEnabled } from "./db/seasonsFeature.js";
import {
  mapTodayToTimelineDay,
  pickActiveEventFrom,
  pickActiveEventWithContext,
  timeToMinutes,
} from "./timeline/eventPicker.js";
import { findTimelineModeByReference, isAutomaticModeReference } from "./timeline/modeReference.js";
import type { AutomaticRunner, CannotRunReason } from "./automatic/runner.js";
import {
  getCustomTimeline,
  getCustomTimelineEvents,
  toTimelineEvent,
} from "./db/customTimelines.js";
import {
  overridePhase,
  readCustomOverride,
  writeCustomOverride,
  type CustomTimelineOverride,
} from "./timeline/customOverride.js";
import { resolveCurrentUnitId } from "./unitResolution.js";

import type { HruVariable } from "../features/hru/hru.definitions.js";
import { getEffectiveMin, type HruService } from "../features/hru/hru.service.js";
import { HruConnectionError } from "../shared/errors/apiErrors.js";
import { classifyModbusError } from "../shared/modbus/client.js";
import { LANGUAGE_SETTING_KEY, type TimelineMode, type TimelineOverride } from "../types/index.js";
import type { SettingsRepository } from "../features/settings/settings.repository.js";
import { INFINITE_BOOST_DURATION_MINUTES } from "../constants.js";
import { Mutex } from "../utils/mutex.js";

/**
 * Which apply failures an evaluation rethrows: none (the 10 s tick), all but an unreachable unit (a user's action:
 * the mode runs on the valves and the tick retries the unit), or all (commissioning and a mode's test, which exist to
 * check the unit).
 */
type ApplyFailures = "ignore" | "tolerateUnitOutage" | "throw";

/**
 * A unit write that failed because the unit did not answer (refused connection, timeout, a gateway reporting no
 * answer), not because it answered and rejected the values (a Modbus exception): only the first is worth running
 * the mode on and retrying.
 */
function isUnitUnreachable(error: Error | null): boolean {
  if (!(error instanceof HruConnectionError)) return false;
  const code = classifyModbusError(error.cause);
  // 10 and 11 come from a TCP-to-RTU gateway whose unit behind it did not answer: an outage, not a rejection.
  return !code.startsWith("MODBUS_EXCEPTION_") || GATEWAY_NO_ANSWER.has(code);
}

const GATEWAY_NO_ANSWER = new Set(["MODBUS_EXCEPTION_10", "MODBUS_EXCEPTION_11"]);

/**
 * "fallback" is the automatic safe state: distinct from "manual" so the
 * dashboard and MQTT never present an automatic low state as user control.
 * "custom" is a custom timeline overriding the season schedule.
 * "automatic" is automatic control (LUFTaTOR Algo CO2): the built-in mode
 * "Automatika" in the schedule, or no schedule event at all.
 */
export type TimelineSource = "manual" | "schedule" | "boost" | "fallback" | "custom" | "automatic";

/** Setpoint written by the safe state, clamped into the unit's declared range. */
export const SAFE_STATE_TEMPERATURE_C = 20;

export type HruWritePayload = Record<string, number | string | boolean>;

type ModeValue = string | number | undefined;

export interface ActiveState {
  source: TimelineSource;
  modeName: ModeValue;
  /** Set when the source is "custom": the overriding timeline's name. */
  customTimelineName?: string;
}

type ActivePayload = {
  hruConfig?: {
    mode?: string | number;
    power?: number;
    temperature?: number;
    variables?: HruWritePayload;
  } | null;
  luftatorConfig?: Record<string, number> | null;
  source: TimelineSource;
  id?: number;
  friendlyModeName?: string;
  customTimelineName?: string;
  scriptEntityIds?: string[];
  // Uniquely identifies a single activation instance, so scripts fire once per
  // real activation but re-fire when the user re-triggers the same mode.
  activationToken?: string;
};

/** The active payload of automatic control: the runner writes valves and power, not the scheduler. */
const AUTOMATIC_PAYLOAD: ActivePayload = {
  hruConfig: null,
  luftatorConfig: null,
  source: "automatic",
  scriptEntityIds: [],
  activationToken: "automatic",
};

export class TimelineScheduler {
  private static readonly TRANSLATIONS = {
    cs: {
      manual: "Manuální",
      boost: "Manuální režim",
      schedule: "Plán",
      fallback: "Bezpečný režim",
      automatic: "Automatika",
    },
    en: {
      manual: "Manual",
      boost: "Boost",
      schedule: "Schedule",
      fallback: "Safe state",
      automatic: "Automatic",
    },
  };
  /**
   * Whether the safe state has been written - successfully - for the current
   * no-event condition. Set only once the HRU confirmed the write, so a failed
   * attempt (Modbus briefly unreachable) is retried on the next tick instead of
   * being remembered as done. Cleared as soon as anything else applies, so
   * leaving and re-entering the condition writes it again.
   */
  private safeStateApplied = false;
  /**
   * One evaluation at a time. The 10 s tick, the routes, MQTT commands and commissioning all evaluate; without this
   * an automatic run still writing valves could overwrite a boost that applied meanwhile.
   */
  private readonly evaluation = new Mutex();
  /**
   * Set while a stored custom override cannot apply and the season schedule
   * runs in its place. Reported once per occurrence, and exposed so the
   * dashboard can say the override is not in effect.
   */
  private customOverrideDegraded = false;
  /** Custom override last skipped for belonging to another unit, logged once. */
  private customOverrideSkippedFor: string | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastActiveState: ActiveState | null = null;
  /** Told when the active state changes, so MQTT can publish the mode without waiting for a unit read. */
  private readonly activeStateListeners = new Set<() => void>();
  /** What the listeners were last told about: the displayed mode, the boost name and the boost's end. */
  private lastNotifiedStateKey: string | null = null;
  // In-memory (deliberately NOT persisted): resets on process restart so the
  // active mode's scripts re-fire after an add-on restart, re-syncing the
  // external hardware to the current scene.
  private lastScriptActivationKey: string | null = null;

  constructor(
    private readonly valveManager: ValveController,
    private readonly hruService: HruService,
    private readonly settingsRepo: SettingsRepository,
    private readonly logger: Logger,
    private readonly haClient: HomeAssistantClient | null = null,
    /** Automatic control; without it, time without a schedule event behaves as before automatic control. */
    private readonly automatic: AutomaticRunner | null = null,
  ) {}

  /** Why automatic control is the active source but cannot run, or null. */
  public getAutomaticReason(): CannotRunReason | null {
    return this.automatic?.getReason() ?? null;
  }

  public start(): void {
    if (this.schedulerTimer) return;
    this.logger.info("TimelineScheduler: Starting scheduler service");
    void this.executeScheduledEvent().finally(() => this.scheduleNextTick());
    this.runKeepAliveLoop();
  }

  public stop(): void {
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  public restart(): void {
    this.logger.info("TimelineScheduler: Restarting scheduler service");
    this.stop();
    this.start();
    this.logger.info("TimelineScheduler: Scheduler service successfully restarted");
  }

  // noinspection JSUnusedGlobalSymbols
  public getActiveState(): ActiveState | null {
    return this.lastActiveState;
  }

  /** Calls `listener` whenever the displayed mode, the boost name or the boost's end changes. */
  public onActiveStateChange(listener: () => void): () => void {
    this.activeStateListeners.add(listener);
    return () => this.activeStateListeners.delete(listener);
  }

  /**
   * Records the active state and tells the listeners when what MQTT shows of it changed. The boost's end is part of
   * the key, so a new boost of the same mode is published too; the remaining minutes are not, so the countdown does
   * not publish every minute.
   */
  private setActiveState(state: ActiveState): void {
    this.lastActiveState = state;
    if (this.activeStateListeners.size === 0) return;
    let key: string;
    try {
      key = JSON.stringify([
        this.getFormattedActiveMode(),
        this.getActiveBoostName(),
        this.settingsRepo.getTimelineOverride()?.endTime ?? null,
      ]);
    } catch (err) {
      // Telling MQTT is a courtesy: the evaluation that recorded the state must not fail over it.
      this.logger.error({ err }, "TimelineScheduler: could not describe the active state");
      return;
    }
    if (key === this.lastNotifiedStateKey) return;
    this.lastNotifiedStateKey = key;
    for (const listener of this.activeStateListeners) {
      try {
        listener();
      } catch (err) {
        this.logger.error({ err }, "TimelineScheduler: an active state listener failed");
      }
    }
  }

  public getFormattedActiveMode(): string {
    const state = this.lastActiveState;
    if (!state) return "?";

    const lang = getAppSetting(LANGUAGE_SETTING_KEY) || "en";
    const translations =
      TimelineScheduler.TRANSLATIONS[lang as keyof typeof TimelineScheduler.TRANSLATIONS] ||
      TimelineScheduler.TRANSLATIONS.en;

    if (state.source === "manual") {
      return translations.manual;
    }
    // Never render the automatic safe state as user control.
    if (state.source === "fallback") {
      return translations.fallback;
    }
    if (state.source === "automatic") {
      return translations.automatic;
    }
    // The timeline's name is user data and is shown as typed.
    if (state.source === "custom") {
      return `${state.customTimelineName ?? "?"}: ${state.modeName || "?"}`;
    }

    const prefix = state.source === "boost" ? translations.boost : translations.schedule;
    return `${prefix}: ${state.modeName || "?"}`;
  }

  public getBoostRemainingMinutes(): number {
    const override = this.settingsRepo.getTimelineOverride();
    if (!override?.endTime) return 0;
    if (override.durationMinutes === INFINITE_BOOST_DURATION_MINUTES) {
      return INFINITE_BOOST_DURATION_MINUTES;
    }
    const diff = new Date(override.endTime).getTime() - Date.now();
    return Math.max(0, Math.ceil(diff / 60000));
  }

  /** True while a stored custom override cannot apply and the season schedule runs instead. */
  public isCustomOverrideDegraded(): boolean {
    return this.customOverrideDegraded;
  }

  public getActiveBoostName(): string | null {
    const state = this.lastActiveState;
    if (state?.source === "boost" && state.modeName !== undefined) {
      if (state.modeName === "Test Mode") return "Test Mode";
      return String(state.modeName);
    }
    return null;
  }

  public async executeScheduledEvent(): Promise<void> {
    try {
      await this.executeScheduledEventInternal("ignore");
    } catch (criticalError) {
      this.logger.error(
        { criticalError },
        "CRITICAL: TimelineScheduler encountered an unhandled error",
      );
    }
  }

  /**
   * Evaluates and rethrows what failed to apply. An unreachable unit is not a failure unless `strictUnit`: the mode
   * applies to the valves, is reported, and the 10 s tick keeps writing the unit until it answers.
   */
  public async executeScheduledEventOrThrow(options: { strictUnit?: boolean } = {}): Promise<void> {
    await this.executeScheduledEventInternal(options.strictUnit ? "throw" : "tolerateUnitOutage");
  }

  private executeScheduledEventInternal(failures: ApplyFailures): Promise<void> {
    return this.evaluation.runExclusive(() => this.evaluate(failures));
  }

  private async evaluate(failures: ApplyFailures): Promise<void> {
    await this.reportValveStates();

    const activePayload = await this.resolveActiveEvent();

    if (activePayload?.source === "automatic") {
      await this.runAutomatic(failures);
      return;
    }
    this.automatic?.deactivate(activePayload?.source ?? "manual");

    if (!activePayload) {
      this.logger.debug("TimelineScheduler: no active event or boost for current time");
      this.setActiveState({ source: "manual", modeName: undefined });
      // Nothing active: clear the fired-activation marker so the next real
      // activation always runs its scripts.
      this.lastScriptActivationKey = null;
      return;
    }

    await this.applyEventValues(activePayload, failures);
  }

  private scheduleNextTick(): void {
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
    }
    this.schedulerTimer = setTimeout(() => {
      void this.executeScheduledEvent().finally(() => {
        this.scheduleNextTick();
      });
    }, 10_000);
  }

  private runKeepAliveLoop(): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
    }

    void this.hruService
      .executeKeepAlive()
      .then((period) => {
        if (period) {
          this.keepAliveTimer = setTimeout(() => this.runKeepAliveLoop(), period);
        } else {
          // Retry later if no keep-alive is currently configured/needed
          this.keepAliveTimer = setTimeout(() => this.runKeepAliveLoop(), 60_000);
        }
      })
      .catch((err) => {
        this.logger.warn({ err }, "TimelineScheduler: KeepAlive loop unexpected error");
        this.keepAliveTimer = setTimeout(() => this.runKeepAliveLoop(), 60_000);
      });
  }

  private buildHruWriteValues(config?: {
    mode?: string | number;
    power?: number;
    temperature?: number;
    variables?: HruWritePayload;
  }): HruWritePayload {
    const values: HruWritePayload = {};

    if (config?.mode !== undefined) values.mode = config.mode;
    if (config?.power !== undefined) values.power = config.power;
    if (config?.temperature !== undefined) values.temperature = config.temperature;
    if (config?.variables) {
      for (const [key, value] of Object.entries(config.variables)) {
        if (value !== undefined && value !== null) {
          values[key] = value;
        }
      }
    }

    return values;
  }

  private getCurrentUnitId(): string | undefined {
    return resolveCurrentUnitId(this.hruService) ?? undefined;
  }

  private async reportValveStates(): Promise<void> {
    try {
      const snapshot = await this.valveManager.getSnapshot();
      const states = snapshot.reduce(
        (acc, v) => ({ ...acc, [v.entity_id]: v.state }),
        {} as Record<string, string>,
      );
      this.logger.info({ states }, "TimelineScheduler: Periodic valve state report successful");
    } catch (err) {
      this.logger.error({ err }, "TimelineScheduler: Failed to report valve states");
    }
  }

  private async resolveActiveEvent(): Promise<ActivePayload | null> {
    const override = this.settingsRepo.getTimelineOverride();
    const currentUnitId = this.getCurrentUnitId();

    if (override) {
      const boostPayload = this.resolveBoostPayload(override, currentUnitId);
      if (boostPayload !== undefined) return boostPayload;
    }

    const nowMinutes = timeToMinutes(
      `${new Date().getHours().toString().padStart(2, "0")}:${new Date().getMinutes().toString().padStart(2, "0")}`,
    );
    const today = mapTodayToTimelineDay();

    const customPayload = this.resolveCustomOverridePayload(currentUnitId, nowMinutes, today);
    if (customPayload) return customPayload;

    const { event, modes } = pickActiveEventWithContext(currentUnitId, nowMinutes, today);
    if (this.automatic && event && isAutomaticModeReference(event.hruConfig?.mode)) {
      return AUTOMATIC_PAYLOAD;
    }
    // Time without an event runs automatic control once a room is set up. Until then it behaves as before automatic
    // control existed, so an update does not turn down a unit nobody has set up for it.
    if (this.automatic && !event && this.automatic.hasSetUpRooms()) {
      return AUTOMATIC_PAYLOAD;
    }
    if (!event) {
      return this.resolveNoEventPayload(currentUnitId);
    }

    return this.buildScheduledEventPayload(event, modes);
  }

  /**
   * One run of automatic control. When it cannot run, the safe state applies (written once on entry, as for a
   * schedule gap) and the runner keeps the reason for the status.
   */
  private async runAutomatic(failures: ApplyFailures): Promise<void> {
    const runner = this.automatic!;
    // A scriptless activation: consumes the script dedup slot, like a boost.
    this.maybeRunActivationScripts(AUTOMATIC_PAYLOAD, "automatic");
    let reason: CannotRunReason | null;
    try {
      reason = await runner.tick();
    } catch (error) {
      this.logger.error({ error }, "TimelineScheduler: automatic control failed");
      if (failures !== "ignore") throw error;
      return;
    }
    if (!reason) {
      this.safeStateApplied = false;
      this.setActiveState({ source: "automatic", modeName: undefined });
      return;
    }
    const safeState = this.resolveSafeStatePayload(this.getCurrentUnitId());
    if (safeState) {
      await this.applyEventValues(safeState, failures);
    } else {
      this.setActiveState({ source: "fallback", modeName: undefined });
    }
  }

  /**
   * A custom timeline overriding the season schedule, if one applies now.
   *
   * Its events decide which mode runs; the mode's values come from the season
   * active by the calendar, resolved on every tick, so an override that crosses
   * a season boundary switches values with it. Anything that stops it applying
   * returns null and the season schedule runs - a known-good plan - rather than
   * the safe state, which is for having no plan at all.
   */
  private resolveCustomOverridePayload(
    currentUnitId: string | undefined,
    nowMinutes: number,
    today: number,
  ): ActivePayload | null {
    const override = readCustomOverride();
    if (!override) {
      this.customOverrideDegraded = false;
      return null;
    }

    const phase = overridePhase(override);
    if (phase === "expired") {
      writeCustomOverride(null);
      this.customOverrideDegraded = false;
      this.logger.info({ override }, "TimelineScheduler: custom override ended, cleared");
      return null;
    }
    if (phase === "scheduled") {
      // Not running yet, so nothing is degraded: a flag left over from a
      // previous override would otherwise swallow this one's first error log.
      this.customOverrideDegraded = false;
      return null;
    }

    const timeline = getCustomTimeline(override.customTimelineId);
    if (!timeline) {
      // Deletion is refused while overriding, so this is an imported or
      // hand-edited database. Nothing can ever apply it again.
      writeCustomOverride(null);
      this.logger.warn(
        { override },
        "TimelineScheduler: overriding custom timeline no longer exists, override cleared",
      );
      return null;
    }
    if (timeline.hruId !== currentUnitId) {
      // Kept, not cleared: returning to that unit resumes it.
      const key = `${override.customTimelineId}|${override.activatedAt}|${currentUnitId ?? "-"}`;
      if (this.customOverrideSkippedFor !== key) {
        this.customOverrideSkippedFor = key;
        this.logger.info(
          { override, unitId: currentUnitId, timelineUnit: timeline.hruId },
          "TimelineScheduler: custom override belongs to another unit, not applied",
        );
      }
      return null;
    }
    this.customOverrideSkippedFor = null;

    const activeSeasonId = getActiveSeasonId(currentUnitId ?? null);
    const modes = getTimelineModes(currentUnitId, activeSeasonId);
    const events = getCustomTimelineEvents(timeline.id).map((event) =>
      toTimelineEvent(event, timeline.hruId),
    );
    const event = pickActiveEventFrom(events, modes, nowMinutes, today);
    // Automatika in a custom timeline: automatic control runs, the timeline stays the override.
    if (event && this.automatic && isAutomaticModeReference(event.hruConfig?.mode)) {
      this.customOverrideDegraded = false;
      return AUTOMATIC_PAYLOAD;
    }
    const mode = event ? findTimelineModeByReference(modes, event.hruConfig?.mode) : null;

    // Write-side checks make this unreachable: every mode a custom timeline
    // uses is configured in every enabled season. If it happens anyway, an
    // unconfigured mode would be a silent no-op reported as running.
    if (!event || !mode || mode.configured === false) {
      if (!this.customOverrideDegraded) {
        this.logger.error(
          { override, eventId: event?.id, modeId: event?.hruConfig?.mode, activeSeasonId },
          "TimelineScheduler: custom override resolves no usable event, running the season schedule",
        );
      }
      this.customOverrideDegraded = true;
      return null;
    }
    this.customOverrideDegraded = false;

    return {
      ...this.buildScheduledEventPayload(event, modes),
      source: "custom",
      friendlyModeName: mode.name,
      customTimelineName: timeline.name,
      activationToken: this.customActivationToken(override, event),
    };
  }

  /**
   * One activation per event of one override: a transition to another event
   * fires its scripts, and so does activating the same timeline anew.
   */
  private customActivationToken(override: CustomTimelineOverride, event: TimelineEvent): string {
    return `custom|${override.customTimelineId}|${override.activatedAt}|${event.id ?? "x"}|${event.dayOfWeek ?? "all"}|${event.startTime}`;
  }

  /**
   * Nothing is scheduled. Rather than leaving the unit on whatever was last
   * written - which can go unnoticed for months - drive it to a defined low
   * state. Gated on seasons being enabled: without them "no applicable event"
   * has always meant "write nothing", and changing that for existing installs
   * would be a hardware-visible change on update.
   */
  private resolveNoEventPayload(currentUnitId: string | undefined): ActivePayload | null {
    const seasons = getSeasons(currentUnitId ?? null);
    const enabled = seasons.filter((season) => season.enabled);

    if (seasons.length > 0 && enabled.length === 0) {
      this.logger.error(
        { unitId: currentUnitId },
        "TimelineScheduler: no season is enabled - no schedule can apply on any day",
      );
      this.safeStateApplied = false;
      return null;
    }

    // One definition of "seasons are on", shared with the routes: a partition
    // with several enabled seasons can only come from the enable flow, which
    // sets the flag, so the flag alone is authoritative.
    if (!isSeasonsFeatureEnabled()) {
      this.logger.debug("TimelineScheduler: no active event or boost for current time");
      this.safeStateApplied = false;
      return null;
    }

    if (!this.hasEverHadEnabledEvent()) {
      // A never-configured install is still running whatever the user set
      // before the add-on existed. Turning it down on install day would be the
      // add-on overwriting a working configuration.
      this.logger.debug("TimelineScheduler: no schedule has ever existed, leaving the unit alone");
      this.safeStateApplied = false;
      return null;
    }

    return this.resolveSafeStatePayload(currentUnitId);
  }

  /** The safe state, written once on entry and then only reported until another source applies. */
  private resolveSafeStatePayload(currentUnitId: string | undefined): ActivePayload | null {
    // Written on entry into the no-event condition and not re-asserted after
    // that: applyEventValues writes on every tick, and an automatic low state
    // that reappears ten seconds after every manual adjustment is indisting-
    // uishable, to the user, from broken hardware. The flag is set by
    // applyEventValues once the write succeeded - not here - so a failed write
    // is tried again next tick. It re-arms as soon as any other source
    // applies, so leaving and re-entering writes it again.
    if (this.safeStateApplied) {
      this.logger.debug(
        { unitId: currentUnitId },
        "TimelineScheduler: safe state already applied, leaving the unit alone",
      );
      return {
        hruConfig: null,
        luftatorConfig: null,
        source: "fallback",
        friendlyModeName: undefined,
        scriptEntityIds: [],
        activationToken: "fallback|safe-state",
      };
    }

    const values = this.buildSafeStateValues(currentUnitId);
    if (Object.keys(values).length === 0) {
      this.logger.warn(
        { unitId: currentUnitId },
        "TimelineScheduler: safe state has nothing to write for this unit",
      );
      return null;
    }

    this.logger.warn(
      { unitId: currentUnitId, values },
      "TimelineScheduler: active season has no applicable event, applying safe state",
    );

    return {
      hruConfig: { variables: values },
      luftatorConfig: null,
      source: "fallback",
      friendlyModeName: undefined,
      scriptEntityIds: [],
      activationToken: "fallback|safe-state",
    };
  }

  private hasEverHadEnabledEvent(): boolean {
    try {
      return getTimelineEvents(this.getCurrentUnitId()).some((event) => event.enabled);
    } catch {
      return false;
    }
  }

  /**
   * Every numeric HRU variable at its declared minimum, with the temperature
   * setpoint at a sane default clamped into range. Valves are deliberately
   * untouched: they are a separate physical system and a user may have
   * positioned them on purpose.
   */
  private buildSafeStateValues(currentUnitId: string | undefined): HruWritePayload {
    const values: HruWritePayload = {};
    const unit = this.hruService
      .getAllUnits()
      .find((candidate) => candidate.id === currentUnitId) as
      | {
          variables?: Array<{
            name: string;
            type: string;
            editable: boolean;
            min?: number;
            max?: number;
            minConfigurable?: boolean;
            minDefault?: number;
          }>;
        }
      | undefined;

    for (const variable of unit?.variables ?? []) {
      if (variable.type !== "number" || !variable.editable) continue;
      if (variable.name === "temperature") {
        // Clamp into the declared range, but an absent bound must not become
        // the default itself: with `max ?? 20`, a unit declaring min 22 and no
        // max was driven to 20, below its own minimum, and the write rejected.
        const min = variable.min ?? Number.NEGATIVE_INFINITY;
        const max = variable.max ?? Number.POSITIVE_INFINITY;
        values.temperature = Math.min(Math.max(SAFE_STATE_TEMPERATURE_C, min), max);
        continue;
      }
      // A user-configured minimum (minConfigurable) is the lowest value a write accepts.
      const min = variable.minConfigurable
        ? getEffectiveMin(variable as HruVariable, this.settingsRepo.getHruSettings())
        : variable.min;
      if (min !== undefined) {
        values[variable.name] = min;
      }
    }
    return values;
  }

  private resolveBoostPayload(
    override: NonNullable<TimelineOverride>,
    currentUnitId: string | undefined,
  ): ActivePayload | undefined {
    if (new Date(override.endTime) <= new Date()) {
      this.settingsRepo.setTimelineOverride(null);
      this.logger.info("TimelineScheduler: Boost override expired, cleared");
      return undefined;
    }

    if (override.modeId) {
      const modes = getTimelineModes(currentUnitId, getActiveSeasonId(currentUnitId ?? null));
      const mode = modes.find((m) => m.id === override.modeId);
      if (!mode) {
        this.logger.warn(
          { modeId: override.modeId },
          "TimelineScheduler: boost mode not found, skipping",
        );
        this.settingsRepo.setTimelineOverride(null);
        return undefined;
      }

      // Values frozen at boost start win over a live lookup, so a boost that
      // crosses a season boundary keeps the behaviour it began with instead of
      // silently switching to the new season's values mid-run. An override
      // written by an older build carries no snapshot and resolves live.
      const frozen = override.customConfig;

      // A mode with no values for the active season would build an empty
      // payload: the write would be skipped while the dashboard still claimed a
      // boost was running. Refuse loudly instead - but only when there is no
      // snapshot to fall back on. A boost that started in a season where the
      // mode WAS configured keeps running on the values it captured, even once
      // a boundary moves it into a season where the mode has none; cancelling
      // it there would end the boost early for a reason the user never sees.
      if (!frozen && mode.configured === false) {
        this.logger.error(
          { modeId: override.modeId, mode: mode.name },
          "TimelineScheduler: boost mode not configured for the active season, cancelling boost",
        );
        this.settingsRepo.setTimelineOverride(null);
        return undefined;
      }

      const variables = frozen ? frozen.variables : mode.variables;
      const modeVariables = variables ?? {};
      const nativeMode =
        typeof modeVariables.mode === "number" || typeof modeVariables.mode === "string"
          ? modeVariables.mode
          : (frozen?.nativeMode ?? mode.nativeMode);

      return {
        hruConfig: {
          mode: nativeMode,
          power: frozen ? frozen.power : mode.power,
          temperature: frozen ? frozen.temperature : mode.temperature,
          variables,
        },
        luftatorConfig: frozen ? frozen.luftatorConfig : mode.luftatorConfig,
        source: "boost",
        friendlyModeName: mode.name,
        scriptEntityIds: frozen ? frozen.scriptEntityIds : mode.scriptEntityIds,
        // endTime is recomputed on every POST /boost, so re-pressing the same
        // mode yields a new token and re-runs the scripts.
        activationToken: `boost|${override.modeId}|${override.endTime}`,
      };
    }

    if (override.customConfig) {
      return {
        hruConfig: {
          mode: override.customConfig.nativeMode,
          power: override.customConfig.power,
          temperature: override.customConfig.temperature,
          variables: override.customConfig.variables,
        },
        luftatorConfig: override.customConfig.luftatorConfig,
        source: "boost",
        friendlyModeName: "Test Mode",
        scriptEntityIds: override.customConfig.scriptEntityIds,
        activationToken: `test|${override.endTime}`,
      };
    }

    return undefined;
  }

  private applyFoundModeToValues(
    foundMode: TimelineMode,
    current: {
      modeToSend: ModeValue;
      effectivePower: number | undefined;
      effectiveTemperature: number | undefined;
      effectiveLuftatorConfig: Record<string, number> | null | undefined;
      effectiveVariables: Record<string, number | string | boolean>;
    },
  ) {
    // New schema: prefer variables map first
    const v = foundMode.variables ?? {};
    let modeToSend = current.modeToSend;
    let effectivePower = current.effectivePower;
    let effectiveTemperature = current.effectiveTemperature;
    const effectiveVariables = { ...current.effectiveVariables };

    if (typeof v.power === "number") effectivePower = v.power;
    if (typeof v.temperature === "number") effectiveTemperature = v.temperature;
    if (typeof v.mode === "number" || typeof v.mode === "string") modeToSend = v.mode;

    // Fallbacks: use explicit nativeMode/power/temperature fields if variables map doesn't carry them
    if (modeToSend === undefined && foundMode.nativeMode !== undefined) {
      modeToSend = foundMode.nativeMode;
    }
    if (effectivePower === undefined && foundMode.power !== undefined) {
      effectivePower = foundMode.power;
    }
    if (effectiveTemperature === undefined && foundMode.temperature !== undefined) {
      effectiveTemperature = foundMode.temperature;
    }

    for (const [key, value] of Object.entries(v)) {
      if (value !== undefined) effectiveVariables[key] = value;
    }

    return {
      modeToSend,
      effectivePower,
      effectiveTemperature,
      effectiveLuftatorConfig: foundMode.luftatorConfig ?? current.effectiveLuftatorConfig,
      effectiveVariables,
    };
  }

  /**
   * `modes` are the ones the picker already resolved for the active season -
   * passed in rather than re-read, so a tick queries the season and its modes
   * once instead of twice.
   */
  private buildScheduledEventPayload(event: TimelineEvent, modes: TimelineMode[]): ActivePayload {
    const initial = {
      modeToSend: undefined as ModeValue,
      effectivePower: event.hruConfig?.power,
      effectiveTemperature: event.hruConfig?.temperature,
      effectiveLuftatorConfig: event.luftatorConfig,
      effectiveVariables: { ...event.hruConfig?.variables } as Record<
        string,
        number | string | boolean
      >,
    };

    const displayModeName = event.hruConfig?.mode;
    let foundMode: TimelineMode | null = null;
    let resolved = initial;

    if (displayModeName) {
      foundMode = findTimelineModeByReference(modes, displayModeName);
      if (foundMode) {
        resolved = this.applyFoundModeToValues(foundMode, initial);
      } else {
        this.logger.warn(
          { mode: displayModeName, eventId: event.id },
          "TimelineScheduler: event mode reference not found, skipping native mode write",
        );
      }
    }

    return {
      hruConfig: event.hruConfig
        ? {
            ...event.hruConfig,
            mode: resolved.modeToSend,
            power: resolved.effectivePower,
            temperature: resolved.effectiveTemperature,
            variables: Object.keys(resolved.effectiveVariables).length
              ? resolved.effectiveVariables
              : event.hruConfig.variables,
          }
        : event.hruConfig,
      luftatorConfig: resolved.effectiveLuftatorConfig,
      source: "schedule",
      id: event.id,
      friendlyModeName: foundMode?.name,
      scriptEntityIds: foundMode?.scriptEntityIds,
      // One activation per scheduled slot; a different slot/mode re-fires.
      // Fall back to day+time when the event has no id (id-less events would
      // otherwise all collide under "undefined").
      activationToken: `schedule|${event.timelineId ?? "none"}|${event.id ?? "x"}|${event.dayOfWeek ?? "all"}|${event.startTime}`,
    };
  }

  private async applyValveUpdates(
    luftatorConfig: Record<string, number>,
    source: TimelineSource,
  ): Promise<Error | null> {
    let firstError: Error | null = null;
    const snapshot = await this.valveManager.getSnapshot();
    const activeEntityIds = new Set(snapshot.map((valve) => valve.entity_id));

    for (const [entityId, opening] of Object.entries(luftatorConfig)) {
      if (opening === undefined || opening === null) continue;
      if (isNonValveEntity(entityId)) {
        this.logger.warn(
          { entityId, source },
          "Ignoring non-valve entity found in valve configuration",
        );
        continue;
      }
      if (!activeEntityIds.has(entityId)) {
        // The mode keeps its configuration for this valve - but the apply did
        // not happen. For a boost that has to count as a failure: skipping
        // silently made a valve-only boost report success while Home Assistant
        // was down or the entity had been evicted - the dashboard showed a
        // running boost and nothing had moved. (Before the guard existed the
        // write threw "Unknown valve", the boost was rolled back and the user
        // saw the error.) A scheduled event is applied best-effort instead, so
        // one evicted valve cannot block cancelling a boost: the cancel path
        // re-applies the schedule and rolls the boost back if that throws.
        this.logger.warn(
          { entityId, source },
          "Valve missing from the current snapshot; keeping its mode configuration",
        );
        if (source === "boost") {
          firstError ??= new Error(`Valve ${entityId} is not available in Home Assistant`);
        }
        continue;
      }
      try {
        const result = await this.valveManager.setValue(entityId, opening);
        this.logger.info(
          { entityId, target: opening, actual: result.state },
          "TimelineScheduler: VALVE MOVE COMMAND EXECUTED AND VERIFIED",
        );
      } catch (err) {
        this.logger.error(
          { entityId, err, source },
          "TimelineScheduler: CRITICAL ERROR - could not move valve",
        );
        firstError ??= err instanceof Error ? err : new Error(String(err));
      }
    }
    return firstError;
  }

  private async applyHruUpdate(
    hruConfig: NonNullable<ActivePayload["hruConfig"]>,
    source: TimelineSource,
    id: number | undefined,
  ): Promise<Error | null> {
    try {
      const values = this.buildHruWriteValues(hruConfig);
      if (Object.keys(values).length > 0) {
        await this.hruService.writeValues(values);
        this.logger.info(
          { source, id, hruConfig },
          "TimelineScheduler: applied HRU settings successfully",
        );
      }
      return null;
    } catch (err) {
      this.logger.error({ err, source }, "TimelineScheduler: Failed to apply HRU settings");
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Runs the HA scripts attached to the activated mode via `script.turn_on`.
   * Fires once per real activation, keyed on a per-activation token that is
   * persisted, so it does NOT re-fire on every 10s re-tick nor on a process
   * re-tick, but DOES re-fire when the user re-triggers the mode (a new token)
   * and after an add-on restart (the in-memory key resets). Runs on activation
   * transition regardless of the HRU/valve write result, since the scripts
   * drive separate hardware that must follow the scene even if the ventilation
   * write fails.
   */
  private maybeRunActivationScripts(activePayload: ActivePayload, source: TimelineSource): void {
    // Key on the activation instance only (not the script list): editing a
    // mode's scripts mid-activation must not re-run them until re-activation.
    const activationKey = activePayload.activationToken ?? source;
    if (activationKey === this.lastScriptActivationKey) {
      return;
    }
    // Record this activation as the new baseline BEFORE the empty-scripts check.
    // Even a scriptless activation (e.g. a plain boost) must consume the dedup
    // slot, otherwise returning from it to a scripted plan whose token equals
    // the pre-boost baseline would be wrongly suppressed and never re-fire.
    // Setting before firing also stops a concurrent re-tick from double-firing.
    this.lastScriptActivationKey = activationKey;

    const scripts = activePayload.scriptEntityIds ?? [];
    if (scripts.length === 0) {
      return;
    }

    if (!this.haClient) {
      this.logger.warn(
        { scripts },
        "TimelineScheduler: cannot run activation scripts, no Home Assistant client",
      );
      return;
    }

    this.logger.info(
      { scripts, source, mode: activePayload.friendlyModeName },
      "TimelineScheduler: running activation scripts",
    );
    void this.haClient.callService("script", "turn_on", { entity_id: scripts }).catch((err) => {
      this.logger.error({ err, scripts }, "TimelineScheduler: activation script.turn_on failed");
    });
  }

  private async applyEventValues(
    activePayload: ActivePayload,
    failures: ApplyFailures = "ignore",
  ): Promise<void> {
    const { hruConfig, luftatorConfig, source, id } = activePayload;
    let firstApplyError: Error | null = null;

    // Anything else taking over re-arms the safe state, so entering the
    // no-event condition again writes it rather than assuming it still holds.
    if (source !== "fallback") {
      this.safeStateApplied = false;
    }

    let modeName: ModeValue;
    if (source === "boost" || source === "schedule" || source === "custom") {
      modeName = activePayload.friendlyModeName || hruConfig?.mode;
      this.logger.info(
        { source, id, modeName, hruConfig },
        "TimelineScheduler: resolved friendly mode name",
      );
    }

    // Fire on the activation transition itself, independent of the HRU/valve
    // apply below: the scripts drive separate hardware that must follow the
    // scene even if the ventilation write fails. Deduped once-per-activation.
    this.maybeRunActivationScripts(activePayload, source);

    const hasValves = luftatorConfig && Object.keys(luftatorConfig).length > 0;
    const hasHru = Boolean(hruConfig);

    const { customTimelineName } = activePayload;

    if (!hasValves && !hasHru) {
      this.logger.debug({ source, id }, "TimelineScheduler: active state has no HRU/valve payload");
      this.setActiveState({ source, modeName, customTimelineName });
      return;
    }

    this.logger.info(
      {
        source,
        id,
        hasValves,
        hasHru,
        luftatorConfig,
        schedulerTime: `${new Date().getHours()}:${new Date().getMinutes()}`,
        activeModeName: modeName,
      },
      "TimelineScheduler: applying active state",
    );

    let valveApplyError: Error | null = null;
    let hruApplyError: Error | null = null;

    if (hasValves && luftatorConfig) {
      valveApplyError = await this.applyValveUpdates(luftatorConfig, source);
    }

    if (hasHru && hruConfig) {
      hruApplyError = await this.applyHruUpdate(hruConfig, source, id);
    }

    // The unit did not answer: the mode still applies (valves written, reported) and the tick retries the unit.
    const unitUnreachable = isUnitUnreachable(hruApplyError);
    const hruFailure = unitUnreachable && failures !== "throw" ? null : hruApplyError;
    firstApplyError = valveApplyError ?? hruFailure;

    // The safe state counts as applied only once the unit confirmed the write.
    // Remembering it beforehand meant a Modbus hiccup on that one tick left the
    // unit on its old values for the whole gap in the schedule - precisely the
    // situation the safe state exists to prevent.
    if (source === "fallback" && hasHru && !hruApplyError) {
      this.safeStateApplied = true;
    }

    // Report the new mode/boost name once the HRU side applied, or when the unit
    // simply does not answer: the mode then runs on the valves, MQTT says the
    // unit is offline, and the tick keeps writing it. A unit that refused the
    // values (any other error) keeps the old name, so the dashboard/MQTT do not
    // claim a mode the unit rejected. A partial valve failure doesn't gate this:
    // modeName describes the HRU mode/boost, not individual valve positions.
    if (!hasHru || !hruApplyError || (unitUnreachable && failures !== "throw")) {
      this.setActiveState({ source, modeName, customTimelineName });
    }

    if (failures !== "ignore" && firstApplyError) {
      throw firstApplyError;
    }
  }
}
