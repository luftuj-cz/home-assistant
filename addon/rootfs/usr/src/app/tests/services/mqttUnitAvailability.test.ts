import { describe, expect, it, vi } from "vitest";

/**
 * While the unit does not answer, Home Assistant shows its values as unavailable and keeps showing the mode: the
 * unit's sensors get a second availability check on `unit_online`, the add-on's sensors do not.
 */

vi.mock("mqtt", () => ({ default: { connect: vi.fn() } }));
vi.mock("../../src/services/database.js", () => ({
  getAppSetting: () => "cs",
  getActiveSeasonId: () => undefined,
}));
vi.mock("../../src/services/db/customTimelines.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCustomTimelines: () => [],
}));

const { MqttService } = await import("../../src/services/mqttService.js");

const UNIT = {
  code: "brink",
  name: "Brink",
  variables: [
    {
      name: "power",
      type: "number",
      onDashboard: true,
      label: { text: "hru.power", translate: true },
      unit: "m³/h",
    },
  ],
};

async function discover() {
  const published = new Map<string, Record<string, unknown>>();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const settings = {
    getLanguage: () => "cs",
    getBoostDuration: () => 30,
    getLastUnitId: () => "brink",
    setLastUnitId: vi.fn(),
    getDiscoveredBoosts: () => ({}),
    setDiscoveredBoosts: vi.fn(),
    getHruSettings: () => ({ unit: "brink" }),
    getTimelineModes: () => [],
    getDiscoveredCustomTimelines: () => [],
    setDiscoveredCustomTimelines: vi.fn(),
  };
  const service = new MqttService({} as never, settings as never, {} as never, logger as never);
  const internals = service as unknown as {
    client: unknown;
    connected: boolean;
    throttledPublish: (topic: string, payload: string) => Promise<void>;
    internalSendDiscovery: (unit: unknown) => Promise<void>;
  };
  internals.client = { publishAsync: () => Promise.resolve() };
  internals.connected = true;
  internals.throttledPublish = async (topic: string, payload: string) => {
    if (topic.endsWith("/config") && payload) published.set(topic, JSON.parse(payload));
  };
  await internals.internalSendDiscovery(UNIT);
  return published;
}

function config(published: Map<string, Record<string, unknown>>, id: string) {
  const entry = [...published].find(([topic]) => topic.endsWith(`/${id}/config`));
  expect(entry, id).toBeDefined();
  return entry![1];
}

describe("MQTT discovery during a unit outage", () => {
  it("makes the unit's sensors depend on unit_online as well as the add-on", async () => {
    const power = config(await discover(), "power");
    expect(power.availability_mode).toBe("all");
    expect(power.availability).toEqual([
      expect.objectContaining({ topic: "luftuj/hru/brink/status" }),
      {
        topic: "luftuj/hru/brink/state",
        value_template:
          "{{ 'offline' if value_json.unit_online is defined and not value_json.unit_online else 'online' }}",
      },
    ]);
  });

  it("keeps the mode available and gives it unit_online as an attribute", async () => {
    const mode = config(await discover(), "mode_standard");
    expect(mode.availability).toHaveLength(1);
    expect(mode).not.toHaveProperty("availability_mode");
    expect(mode.json_attributes_template).toBe(
      '{{ {"unit_online": value_json.unit_online | default(true)} | tojson }}',
    );
  });

  it("leaves the boost and season sensors on the add-on's availability alone", async () => {
    const published = await discover();
    for (const id of ["boost_mode", "boost_remaining", "active_season"]) {
      expect(config(published, id).availability).toHaveLength(1);
    }
  });
});
