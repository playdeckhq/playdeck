import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import { DEFAULT_TIMEOUT_MS, HttpLevelSource, type ApiBinding, type LevelSource } from "../src/level-source";
import { decide, type BodySnapshot, type Level, type LevelReading } from "../src/levels";
import { TEST_API_KEY, TEST_API_LEVEL } from "./fixtures";
import { bodyStub, makeAgent } from "./helpers";

type FetchLike = ApiBinding["fetch"];

function answer(status: number, body: unknown): FetchLike {
  return async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

function source(fetcher: FetchLike, options: { apiKey?: string | undefined; timeoutMs?: number } = {}): HttpLevelSource {
  const apiKey = "apiKey" in options ? options.apiKey : TEST_API_KEY;
  return new HttpLevelSource({ api: { fetch: fetcher }, apiKey, timeoutMs: options.timeoutMs ?? 3000 });
}

describe("HttpLevelSource", () => {
  it("asks the API's level route over its binding with the body's own key, following no redirect", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetcher: FetchLike = async (input, init) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ user_id: "user-123", level: "facts" }), { status: 200 });
    };
    expect(await source(fetcher).current("user-123")).toEqual({ ok: true, level: "facts" });
    expect(seen).toHaveLength(1);
    // A service binding ignores the host; the path and query are what the API routes on.
    expect(seen[0]?.url).toBe("https://api.internal/internal/agents/level?user_id=user-123");
    expect(new Headers(seen[0]?.init?.headers).get("Authorization")).toBe(`Bearer ${TEST_API_KEY}`);
    expect(seen[0]?.init?.redirect).toBe("manual");
    expect(seen[0]?.init?.method).toBe("GET");
  });

  it("waits 15 s by default, long enough for the hosted API to wake from sleep", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
  });

  it.each([
    ["a server error", answer(500, { error: "x" }), "status_500"],
    ["a redirect", answer(302, ""), "status_302"],
    ["a refusal", answer(401, { detail: "no" }), "status_401"],
    ["a body that is not JSON", answer(200, "<html>"), "bad_body"],
    ["a body without a level", answer(200, { user_id: "user-123" }), "bad_body"],
    ["an unknown level", answer(200, { user_id: "user-123", level: "admin" }), "bad_level"],
    ["another user's level", answer(200, { user_id: "someone-else", level: "facts" }), "wrong_user"],
    ["an answer that names no user", answer(200, { level: "facts" }), "no_user_id"],
    ["a user id in another form", answer(200, { user_id: "USER-123", level: "facts" }), "wrong_user"],
  ])("fails on %s", async (_label, fetcher, reason) => {
    expect(await source(fetcher).current("user-123")).toMatchObject({ ok: false, reason });
  });

  it("fails when the network fails, keeping the cause", async () => {
    const cause = new TypeError("connection refused");
    const reading = await source(async () => Promise.reject(cause)).current("user-123");
    expect(reading).toMatchObject({ ok: false, reason: "network", cause });
  });

  it("gives up after its timeout", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const reading = await source(hang, { timeoutMs: 20 }).current("user-123");
    expect(reading).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("fails without an API key and never calls out", async () => {
    let called = false;
    const fetcher: typeof fetch = async () => {
      called = true;
      return new Response(null, { status: 200 });
    };
    expect(await source(fetcher, { apiKey: undefined }).current("user-123")).toMatchObject({ ok: false, reason: "no_api_key" });
    expect(await source(fetcher, { apiKey: "" }).current("user-123")).toMatchObject({ ok: false, reason: "no_api_key" });
    expect(called).toBe(false);
  });
});

const failed: LevelReading = { ok: false, reason: "timeout" };

function snapshot(level: Level, stopped = false): BodySnapshot {
  return { level, stopped, off: level === "off" };
}

describe("decide: a failed re-check never raises a level", () => {
  it("drops powers that need facts to visitor", () => {
    expect(decide(snapshot("facts"), "mail_out", failed)).toEqual({ allowed: false, reason: "level", level: "visitor" });
    expect(decide(snapshot("facts"), "open_web", failed)).toEqual({ allowed: false, reason: "level", level: "visitor" });
    expect(decide(snapshot("facts"), "browser", failed)).toEqual({ allowed: false, reason: "level", level: "visitor" });
  });

  it("keeps the stored level, never more, for powers that need a verified owner", () => {
    expect(decide(snapshot("verified"), "computer_run", failed)).toEqual({ allowed: true, level: "verified" });
    expect(decide(snapshot("visitor"), "computer_run", failed)).toEqual({ allowed: false, reason: "level", level: "visitor" });
    expect(decide(snapshot("verified"), "open_web", failed)).toMatchObject({ allowed: false, reason: "level" });
  });

  it("lets a good reading move the level either way", () => {
    expect(decide(snapshot("verified"), "mail_out", { ok: true, level: "facts" })).toEqual({ allowed: true, level: "facts" });
    expect(decide(snapshot("facts"), "computer_run", { ok: true, level: "visitor" })).toMatchObject({ allowed: false, reason: "level" });
    expect(decide(snapshot("facts"), "computer_run", { ok: true, level: "off" })).toMatchObject({ allowed: false, reason: "off" });
  });

  it("puts off and stopped before any reading", () => {
    expect(decide(snapshot("off"), "computer_run", { ok: true, level: "facts" })).toMatchObject({ reason: "off" });
    expect(decide(snapshot("facts", true), "computer_run", { ok: true, level: "facts" })).toMatchObject({ reason: "stopped" });
    expect(decide(null, "computer_run")).toMatchObject({ reason: "missing" });
  });
});

function fixed(reading: LevelReading, calls: { count: number } = { count: 0 }): LevelSource {
  return {
    current: async () => {
      calls.count += 1;
      return reading;
    },
  };
}

describe("AgentBody.guard with the re-check", () => {
  it("a failed re-check refuses facts powers and leaves the stored level as it was", async () => {
    const { name } = await makeAgent("facts");
    const stub = await bodyStub(name);
    const result = await runInDurableObject(stub, async (body: AgentBody) => {
      body.levelSource = fixed(failed);
      return { mail: await body.guard("mail_out"), run: await body.guard("computer_run"), view: body.view() };
    });
    expect(result.mail).toMatchObject({ allowed: false, reason: "level" });
    expect(result.run).toEqual({ allowed: true, level: "facts" });
    expect(result.view?.level).toBe("facts");
  });

  it("a failed re-check never lets a verified owner past a facts power", async () => {
    const { name } = await makeAgent("verified");
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => {
      body.levelSource = fixed(failed);
      return body.guard("open_web");
    });
    expect(result).toMatchObject({ allowed: false, reason: "level" });
  });

  it("a good re-check raises the level and keeps it", async () => {
    const { name } = await makeAgent("verified");
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => {
      body.levelSource = fixed({ ok: true, level: "facts" });
      return { guard: await body.guard("mail_out"), level: body.view()?.level };
    });
    expect(result).toEqual({ guard: { allowed: true, level: "facts" }, level: "facts" });
  });

  it("a re-check that says off switches the agent off for good", async () => {
    const { name } = await makeAgent("facts");
    const stub = await bodyStub(name);
    const result = await runInDurableObject(stub, async (body: AgentBody) => {
      body.levelSource = fixed({ ok: true, level: "off" });
      return body.guard("computer_run");
    });
    expect(result).toEqual({ allowed: false, reason: "off", level: "off" });
    expect(await stub.setLevel("facts")).toEqual({ ok: false, reason: "off" });
  });

  it("a Stop now that lands during the re-check wins", async () => {
    const { name } = await makeAgent("facts");
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => {
      body.levelSource = {
        current: async () => {
          body.setStopped(true);
          return { ok: true, level: "facts" };
        },
      };
      return body.guard("computer_run");
    });
    expect(result).toMatchObject({ allowed: false, reason: "stopped" });
  });

  it("asks nothing when stopped, off, or told not to re-check", async () => {
    const { name } = await makeAgent("facts");
    const calls = { count: 0 };
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => {
      body.levelSource = fixed({ ok: true, level: "facts" }, calls);
      const unchecked = await body.guard("computer_run", { recheck: false });
      body.setStopped(true);
      const stopped = await body.guard("computer_run");
      return { unchecked, stopped };
    });
    expect(result.unchecked).toEqual({ allowed: true, level: "facts" });
    expect(result.stopped).toMatchObject({ reason: "stopped" });
    expect(calls.count).toBe(0);
  });

  it("a body reads its level through the API service binding wrangler.jsonc declares", async () => {
    // The binding leads to test/fake-api.mjs, which answers facts for every user and only to the body's own key. A
    // body set up at verified passes a facts power only if its own check reached that route as the API expects it.
    expect(TEST_API_LEVEL).toBe("facts");
    const { name } = await makeAgent("verified");
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => ({
      isHttp: body.levelSource instanceof HttpLevelSource,
      guard: await body.guard("mail_out"),
      level: body.view()?.level,
    }));
    expect(result).toEqual({ isHttp: true, guard: { allowed: true, level: "facts" }, level: "facts" });
  });
});
