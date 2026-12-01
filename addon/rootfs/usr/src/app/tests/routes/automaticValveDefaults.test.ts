import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveRouters, type ServedRouter } from "../helpers/httpRouter.js";
import { setupTempDatabase } from "../helpers/testDb.js";

/** Default positions of valves outside the set-up rooms over HTTP: every change tells the runner. */
describe("automatic control valve defaults API", () => {
  let cleanup: () => void;
  let api: ServedRouter;
  let onValveDefaultChanged: ReturnType<typeof vi.fn<(entityId: string) => void>>;

  beforeEach(async () => {
    const temp = await setupTempDatabase();
    cleanup = temp.cleanup;
    const { silentLogger } = await import("../helpers/httpRouter.js");
    const { createAutomaticRouter } = await import("../../src/routes/automatic.js");
    onValveDefaultChanged = vi.fn<(entityId: string) => void>();
    api = await serveRouters({
      "/api/automatic": createAutomaticRouter({
        logger: silentLogger() as never,
        onValveDefaultChanged,
      }),
    });
  });

  afterEach(async () => {
    await api.close();
    cleanup();
  });

  const exhaust = "number.luftator_kuchyne_odtah";

  it("sets, lists, replaces and clears a default", async () => {
    expect((await api.call("GET", "/api/automatic/valve-defaults")).body).toEqual([]);

    const set = await api.call("PUT", `/api/automatic/valve-defaults/${exhaust}`, { position: 0 });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ entityId: exhaust, position: 0 });

    await api.call("PUT", `/api/automatic/valve-defaults/${exhaust}`, { position: 30 });
    expect((await api.call("GET", "/api/automatic/valve-defaults")).body).toEqual([
      { entityId: exhaust, position: 30 },
    ]);

    expect((await api.call("DELETE", `/api/automatic/valve-defaults/${exhaust}`)).status).toBe(204);
    expect((await api.call("GET", "/api/automatic/valve-defaults")).body).toEqual([]);
    expect(onValveDefaultChanged).toHaveBeenCalledTimes(3);
    expect(onValveDefaultChanged).toHaveBeenCalledWith(exhaust);
  });

  it("answers 400 for a position outside 0–90° or not whole, and stores nothing", async () => {
    for (const position of [120, -5, 12.5, "0"]) {
      const response = await api.call("PUT", `/api/automatic/valve-defaults/${exhaust}`, {
        position,
      });
      expect(response.status).toBe(400);
    }
    expect((await api.call("GET", "/api/automatic/valve-defaults")).body).toEqual([]);
    expect(onValveDefaultChanged).not.toHaveBeenCalled();
  });

  it("answers 400 for a path that is not an entity id", async () => {
    const response = await api.call("PUT", "/api/automatic/valve-defaults/kuchyne", {
      position: 0,
    });
    expect(response.status).toBe(400);
  });

  it("answers 204 for clearing a valve without a default, without telling the runner", async () => {
    expect((await api.call("DELETE", `/api/automatic/valve-defaults/${exhaust}`)).status).toBe(204);
    expect(onValveDefaultChanged).not.toHaveBeenCalled();
  });
});
