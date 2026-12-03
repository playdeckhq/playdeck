import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import { DAILY_CAPS, utcDay } from "../src/caps";
import { bodyStub, call, makeAgent, readJson } from "./helpers";

function use(name: string, kind: string, amount: unknown): Promise<Response> {
  return call("POST", `/internal/agents/${name}/caps/${kind}`, { body: { amount } });
}

describe("daily caps", () => {
  it("counts usage up to the cap, then answers 429 and adds nothing", async () => {
    const { name } = await makeAgent("facts");
    const first = await use(name, "mail_sent", 19);
    expect(first.status).toBe(200);
    expect(await readJson(first)).toMatchObject({ name, kind: "mail_sent", used: 19, cap: 20, remaining: 1 });

    const last = await use(name, "mail_sent", 1);
    expect(await readJson(last)).toMatchObject({ used: 20, remaining: 0 });

    const over = await use(name, "mail_sent", 1);
    expect(over.status).toBe(429);
    expect(await readJson(over)).toMatchObject({ error: "cap", used: 20, cap: 20, remaining: 0 });
    const retryAfter = Number(over.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);

    const view = await readJson(await call("GET", `/internal/agents/${name}`));
    expect(view["caps"]).toMatchObject({ mail_sent: { used: 20, cap: 20, remaining: 0 } });
  });

  it("refuses an amount that would cross the cap even from zero, and records none of it", async () => {
    const { name } = await makeAgent();
    const over = await use(name, "computer_seconds", DAILY_CAPS.computer_seconds + 1);
    expect(over.status).toBe(429);
    expect(await readJson(over)).toMatchObject({ used: 0, remaining: DAILY_CAPS.computer_seconds });
    expect((await use(name, "computer_seconds", DAILY_CAPS.computer_seconds)).status).toBe(200);
  });

  it("keeps each kind apart", async () => {
    const { name } = await makeAgent();
    await use(name, "outbound_requests", DAILY_CAPS.outbound_requests);
    expect((await use(name, "outbound_requests", 1)).status).toBe(429);
    expect((await use(name, "computer_seconds", 1)).status).toBe(200);
  });

  it.each([[0], [-1], [1.5], ["1"], [null], [Number.MAX_SAFE_INTEGER + 1]])("refuses the amount %j", async (amount) => {
    const { name } = await makeAgent();
    const response = await use(name, "computer_seconds", amount);
    expect(response.status).toBe(400);
    expect(await readJson(response)).toEqual({ error: "amount_invalid" });
  });

  it("refuses mail for an owner who has not proved facts", async () => {
    const { name } = await makeAgent("verified");
    const response = await use(name, "mail_sent", 1);
    expect(response.status).toBe(403);
    expect(await readJson(response)).toEqual({ error: "level" });
  });

  it("starts again on the next UTC day", async () => {
    const { name } = await makeAgent("facts");
    const stub = await bodyStub(name);
    const lastSecond = Date.UTC(2026, 11, 3, 23, 59, 59);
    const nextDay = Date.UTC(2026, 11, 4, 0, 0, 0);

    expect(await stub.addUsage("mail_sent", 20, lastSecond)).toMatchObject({ ok: true, day: "2026-12-03", remaining: 0 });
    expect(await stub.addUsage("mail_sent", 1, lastSecond)).toMatchObject({ ok: false, reason: "cap" });
    expect(await stub.addUsage("mail_sent", 1, nextDay)).toMatchObject({ ok: true, day: "2026-12-04", used: 1, remaining: 19 });

    const view = await stub.view(nextDay);
    expect(view?.capsDay).toBe("2026-12-04");
    expect(view?.caps.mail_sent).toEqual({ used: 1, cap: 20, remaining: 19 });
  });

  it("lets exactly the cap through when calls arrive at once", async () => {
    const { name } = await makeAgent("facts");
    const stub = await bodyStub(name);
    const now = Date.UTC(2026, 11, 3, 12, 0, 0);
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.addUsage("mail_sent", 1, now)));
    expect(results.filter((result) => result.ok)).toHaveLength(DAILY_CAPS.mail_sent);
  });

  it("refuses a non-positive amount even when called directly", async () => {
    const { name } = await makeAgent();
    const thrown = await runInDurableObject(await bodyStub(name), (body: AgentBody) => {
      try {
        body.addUsage("computer_seconds", -5);
        return null;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    expect(thrown).toBe(true);
    expect((await (await bodyStub(name)).view())?.caps.computer_seconds.used).toBe(0);
  });

  it("names the UTC day", () => {
    expect(utcDay(Date.UTC(2026, 0, 1, 0, 0, 0))).toBe("2026-01-01");
    expect(utcDay(Date.UTC(2026, 0, 1, 0, 0, 0) - 1)).toBe("2025-12-31");
  });
});
