import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { AgentBody } from "../src/body";
import type { Env } from "../src/env";
import type { LevelReading } from "../src/levels";
import worker from "../src/index";
import { TEST_BODY_KEY_CURRENT } from "./fixtures";

const ORIGIN = "https://playdeck-agents.test";

export interface CallOptions {
  /** The bearer key; null sends no Authorization header. Defaults to a valid BODY_KEYS key. */
  readonly key?: string | null;
  /** A value is sent as JSON; a string is sent as is. */
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Run against these bindings instead of the test config's, e.g. without BODY_KEYS. */
  readonly env?: Env;
}

export async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  const key = options.key === undefined ? TEST_BODY_KEY_CURRENT : options.key;
  if (key !== null) headers.set("Authorization", `Bearer ${key}`);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), options.env ?? env);
}

/** A fresh name per test, since storage is shared by the tests of one file. Hex cannot spell a reserved brand. */
export function uniqueName(prefix = "agent"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function uniqueUser(): string {
  return crypto.randomUUID();
}

export async function invite(userId: string): Promise<void> {
  const response = await call("POST", "/internal/invites", { body: { user_id: userId, note: "test" } });
  expect(response.status).toBe(200);
}

export interface MadeAgent {
  readonly name: string;
  readonly userId: string;
}

/** An invited user with an active agent at `level`. */
export async function makeAgent(level: "verified" | "facts" = "verified"): Promise<MadeAgent> {
  const name = uniqueName();
  const userId = uniqueUser();
  await invite(userId);
  const response = await call("POST", "/internal/agents", { body: { user_id: userId, name, level } });
  expect(response.status).toBe(201);
  return { name, userId };
}

export async function bodyStub(name: string): Promise<DurableObjectStub<AgentBody>> {
  return getAgentByName<Env, AgentBody>(env.AGENT_BODY, name);
}

export async function directoryState(name: string): Promise<string | null> {
  const row = await env.DIRECTORY.prepare("SELECT state FROM agents WHERE name = ?1").bind(name).first();
  const state = row?.["state"];
  return typeof state === "string" ? state : null;
}

export async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(body));
}

/** Makes the body's re-check answer `reading` until the body is evicted, instead of asking test/fake-api.mjs. */
export async function setLevelSource(name: string, reading: LevelReading): Promise<void> {
  await runInDurableObject(await bodyStub(name), (body: AgentBody) => {
    body.levelSource = { current: async () => reading };
  });
}

/** Waits for something another request is doing, checking every few milliseconds, at most `ms`. */
export async function until(condition: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
