import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { bearerToken, matchesAnyKey, parseBodyKeys } from "../src/auth";
import type { Env } from "../src/env";
import { TEST_BODY_KEY_CURRENT, TEST_BODY_KEY_NEXT } from "./fixtures";
import { call, readJson, uniqueUser } from "./helpers";

function envWithKeys(bodyKeys: string | undefined): Env {
  const { BODY_KEYS: _configured, ...rest } = env;
  return bodyKeys === undefined ? rest : { ...rest, BODY_KEYS: bodyKeys };
}

/** One concrete request for every internal route in the table. */
const INTERNAL_REQUESTS: readonly (readonly [string, string, unknown])[] = [
  ["POST", "/internal/agents", { user_id: "u", name: "ada-lovelace", level: "verified" }],
  ["GET", "/internal/agents/ada-lovelace", undefined],
  ["GET", "/internal/agents/by-user/0f5b0f7e-3c1a-4c55-9d7e-2a3c4b5d6e7f", undefined],
  ["POST", "/internal/agents/ada-lovelace/level", { level: "facts" }],
  ["POST", "/internal/agents/ada-lovelace/stop", undefined],
  ["POST", "/internal/agents/ada-lovelace/resume", undefined],
  ["POST", "/internal/agents/ada-lovelace/caps/mail_sent", { amount: 1 }],
  ["POST", "/internal/invites", { user_id: "someone" }],
  ["DELETE", "/internal/invites/someone", undefined],
];

describe("internal routes need a BODY_KEYS key", () => {
  it.each(INTERNAL_REQUESTS)("%s %s without a key is 401", async (method, path, body) => {
    const response = await call(method, path, { key: null, body });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it.each(INTERNAL_REQUESTS)("%s %s with a wrong key is 401", async (method, path, body) => {
    const response = await call(method, path, { key: `${TEST_BODY_KEY_CURRENT}x`, body });
    expect(response.status).toBe(401);
  });

  it.each(INTERNAL_REQUESTS)("%s %s with BODY_KEYS unset is 503, key or not", async (method, path, body) => {
    const unset = envWithKeys(undefined);
    expect((await call(method, path, { body, env: unset })).status).toBe(503);
    expect((await call(method, path, { key: null, body, env: unset })).status).toBe(503);
  });

  it("an empty or all-too-short BODY_KEYS also fails closed", async () => {
    for (const keys of ["", " , ", "short-key", "short-key,also-short"]) {
      const response = await call("POST", "/internal/invites", { key: "short-key", body: { user_id: uniqueUser() }, env: envWithKeys(keys) });
      expect(response.status).toBe(503);
    }
  });

  it("refuses a key given with another scheme", async () => {
    const response = await call("POST", "/internal/invites", {
      key: null,
      headers: { Authorization: `Basic ${TEST_BODY_KEY_CURRENT}` },
      body: { user_id: uniqueUser() },
    });
    expect(response.status).toBe(401);
  });

  it("accepts either key during a rotation, and the scheme in any case", async () => {
    expect((await call("POST", "/internal/invites", { key: TEST_BODY_KEY_NEXT, body: { user_id: uniqueUser() } })).status).toBe(200);
    const lower = await call("POST", "/internal/invites", {
      key: null,
      headers: { Authorization: `bearer ${TEST_BODY_KEY_CURRENT}` },
      body: { user_id: uniqueUser() },
    });
    expect(lower.status).toBe(200);
  });

  it("public routes need no key and still work without BODY_KEYS", async () => {
    const response = await call("GET", "/health", { key: null, env: envWithKeys(undefined) });
    expect(response.status).toBe(200);
  });

  it("a refusal names a code and nothing else", async () => {
    const response = await call("POST", "/internal/invites", { key: null, body: { user_id: uniqueUser() } });
    expect(await readJson(response)).toEqual({ error: "unauthorized" });
  });
});

describe("key helpers", () => {
  it("parses comma-separated keys, trimming, dropping empties and keys under 32 characters", () => {
    const long = "k".repeat(32);
    expect(parseBodyKeys(` ${long} ,, short , ${long}2 `)).toEqual({ keys: [long, `${long}2`], ignored: 1 });
    expect(parseBodyKeys(undefined)).toEqual({ keys: [], ignored: 0 });
  });

  it("reads only a Bearer token", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("BEARER  abc ")).toBe("abc");
    expect(bearerToken("Bearer")).toBeNull();
    expect(bearerToken("Bearer ")).toBeNull();
    expect(bearerToken("Token abc")).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });

  it("matches any configured key and nothing else", async () => {
    const keys = ["a".repeat(32), "b".repeat(32)];
    expect(await matchesAnyKey("b".repeat(32), keys)).toBe(true);
    expect(await matchesAnyKey("b".repeat(31), keys)).toBe(false);
    expect(await matchesAnyKey("", keys)).toBe(false);
    expect(await matchesAnyKey("a".repeat(32), [])).toBe(false);
  });
});
