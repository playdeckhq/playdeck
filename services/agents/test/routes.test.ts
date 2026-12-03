import { describe, expect, it } from "vitest";
import { ROUTES } from "../src/routes";
import { call } from "./helpers";

describe("route table", () => {
  it("answers /health without a key", async () => {
    const response = await call("GET", "/health", { key: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it.each([
    ["GET", "/"],
    ["GET", "/nope"],
    ["GET", "/health/"],
    ["GET", "/agents/agent-body/someone"],
    ["GET", "/agents/AgentBody/someone"],
    ["POST", "/internal/nope"],
    ["GET", "/internal/agents"],
    ["DELETE", "/health"],
    ["GET", "/internal/invites"],
    ["PUT", "/internal/agents/ada/stop"],
    ["POST", "/a/ada"],
    ["GET", "/a/ada/extra"],
  ])("%s %s is an empty 404, even with a valid key", async (method, path) => {
    const response = await call(method, path);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("lists every internal path under /internal/ and nothing else as internal", () => {
    for (const route of ROUTES) {
      expect(route.access === "internal").toBe(route.path.startsWith("/internal/"));
    }
  });

  it("an unknown kind of cap is not a route", async () => {
    const response = await call("POST", "/internal/agents/ada-lovelace/caps/gpu_seconds", { body: { amount: 1 } });
    expect(response.status).toBe(404);
  });
});
