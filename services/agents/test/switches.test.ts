import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { bodyStub, call, directoryState, invite, makeAgent, readJson, uniqueName, uniqueUser } from "./helpers";

function useOne(name: string, kind = "computer_seconds"): Promise<Response> {
  return call("POST", `/internal/agents/${name}/caps/${kind}`, { body: { amount: 1 } });
}

function pushLevel(name: string, level: string): Promise<Response> {
  return call("POST", `/internal/agents/${name}/level`, { body: { level } });
}

/** A directory row left at 'creating', as a create leaves it when it fails after its claim. */
async function halfMade(): Promise<{ name: string; userId: string }> {
  const name = uniqueName();
  const userId = uniqueUser();
  await invite(userId);
  const at = new Date().toISOString();
  await env.DIRECTORY.prepare("INSERT INTO agents (name, user_id, state, created_at, updated_at) VALUES (?1, ?2, 'creating', ?3, ?3)")
    .bind(name, userId, at)
    .run();
  return { name, userId };
}

describe("Stop now", () => {
  it("refuses every action while stopped, and resume brings it back", async () => {
    const { name } = await makeAgent("facts");
    const stop = await call("POST", `/internal/agents/${name}/stop`);
    expect(await readJson(stop)).toEqual({ name, stopped: true });

    for (const kind of ["computer_seconds", "outbound_requests", "mail_sent"]) {
      const refused = await useOne(name, kind);
      expect(refused.status).toBe(423);
      expect(await readJson(refused)).toEqual({ error: "stopped" });
    }
    const stub = await bodyStub(name);
    for (const power of ["computer_run", "schedule_wake", "open_web", "mail_out", "browser"] as const) {
      expect(await stub.guard(power, { recheck: false })).toMatchObject({ allowed: false, reason: "stopped" });
    }
    expect((await call("GET", `/internal/agents/${name}`).then(readJson))).toMatchObject({ state: "stopped", stopped: true });

    const resume = await call("POST", `/internal/agents/${name}/resume`);
    expect(await readJson(resume)).toEqual({ name, stopped: false });
    expect((await useOne(name)).status).toBe(200);
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: true, level: "facts" });
  });

  it("stays stopped after the body restarts", async () => {
    const { name } = await makeAgent();
    await call("POST", `/internal/agents/${name}/stop`);
    await evictDurableObject(await bodyStub(name));
    expect((await useOne(name)).status).toBe(423);
  });

  it("is safe to press twice", async () => {
    const { name } = await makeAgent();
    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(200);
    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(200);
  });

  it("answers 404 for a name with no agent", async () => {
    for (const action of ["stop", "resume"]) {
      expect((await call("POST", `/internal/agents/${uniqueName()}/${action}`)).status).toBe(404);
    }
    expect((await call("GET", `/internal/agents/${uniqueName()}`)).status).toBe(404);
  });
});

describe("GET /internal/agents/by-user/:user_id", () => {
  it("answers exactly what the by-name read answers", async () => {
    const { name, userId } = await makeAgent("facts");
    await call("POST", `/internal/agents/${name}/stop`);
    const byUser = await readJson(await call("GET", `/internal/agents/by-user/${userId}`));
    const byName = await readJson(await call("GET", `/internal/agents/${name}`));
    expect(byUser).toEqual(byName);
    expect(byUser).toMatchObject({ name, state: "stopped", level: "facts" });
  });

  it("is an empty 404 for a user with no agent or a malformed id", async () => {
    for (const userId of [crypto.randomUUID(), "bad%20id", "-leading-hyphen"]) {
      const response = await call("GET", `/internal/agents/by-user/${userId}`);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
  });
});

describe("level pushed by the API", () => {
  it("raises and lowers what the agent may do", async () => {
    const { name } = await makeAgent("verified");
    expect((await useOne(name, "mail_sent")).status).toBe(403);
    const up = await call("POST", `/internal/agents/${name}/level`, { body: { level: "facts" } });
    expect(await readJson(up)).toEqual({ name, level: "facts" });
    expect((await useOne(name, "mail_sent")).status).toBe(200);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "visitor" } });
    const refused = await useOne(name, "computer_seconds");
    expect(refused.status).toBe(403);
    expect(await readJson(refused)).toEqual({ error: "level" });
  });

  it("refuses an unknown level", async () => {
    const { name } = await makeAgent();
    const response = await call("POST", `/internal/agents/${name}/level`, { body: { level: "admin" } });
    expect(response.status).toBe(400);
  });

  it("is accepted while stopped, and stopped still wins", async () => {
    const { name } = await makeAgent("verified");
    await call("POST", `/internal/agents/${name}/stop`);
    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "facts" } })).status).toBe(200);
    expect((await useOne(name, "mail_sent")).status).toBe(423);
  });
});

describe("off", () => {
  it("is for good: nothing brings the agent back", async () => {
    const { name } = await makeAgent("facts");
    const off = await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    expect(await readJson(off)).toEqual({ name, level: "off" });
    expect(await directoryState(name)).toBe("off");

    for (const level of ["verified", "facts", "visitor"]) {
      const refused = await call("POST", `/internal/agents/${name}/level`, { body: { level } });
      expect(refused.status).toBe(410);
    }
    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(410);
    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(410);
    expect((await useOne(name)).status).toBe(410);
    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } })).status).toBe(200);

    const stub = await bodyStub(name);
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: false, reason: "off", level: "off" });
    expect(await stub.setStopped(false)).toEqual({ ok: false, reason: "off" });
    expect(await stub.setLevel("facts")).toEqual({ ok: false, reason: "off" });
    expect(await stub.init({ name, userId: "anyone-at-all", level: "facts", now: Date.now() })).toEqual({ ok: false, reason: "other_owner" });

    expect((await call("GET", `/internal/agents/${name}`).then(readJson))).toMatchObject({ name, state: "off", level: "off" });
  });

  it("keeps the name taken, so no one else can wear a switched-off agent's name", async () => {
    const { name, userId } = await makeAgent();
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    const response = await call("POST", "/internal/agents", { body: { user_id: userId, name, level: "verified" } });
    expect(response.status).toBe(409);
  });

  it("the body refuses even if the directory still says active", async () => {
    const { name } = await makeAgent();
    const stub = await bodyStub(name);
    expect(await stub.setLevel("off")).toEqual({ ok: true, level: "off" });
    expect(await directoryState(name)).toBe("active");
    expect((await useOne(name)).status).toBe(410);
    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(410);
    expect((await call("GET", `/a/${name}`, { key: null })).status).toBe(404);
  });
});

describe("an agent whose create stopped half way", () => {
  it("is switched off by a revoke when its body was already set up", async () => {
    const { name, userId } = await halfMade();
    const stub = await bodyStub(name);
    // The create's init went through in the body; the directory write after it did not.
    expect(await stub.init({ name, userId, level: "facts", now: Date.now() })).toEqual({ ok: true });

    const off = await pushLevel(name, "off");
    expect(off.status).toBe(200);
    expect(await readJson(off)).toEqual({ name, level: "off" });
    expect(await directoryState(name)).toBe("off");
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: false, reason: "off", level: "off" });
    expect((await pushLevel(name, "off")).status).toBe(200);

    const retried = await call("POST", "/internal/agents", { body: { user_id: userId, name, level: "facts" } });
    expect(retried.status).toBe(409);
    expect((await call("GET", `/internal/agents/${name}`).then(readJson))).toMatchObject({ name, state: "off", level: "off" });
  });

  it("is switched off by a revoke before its body exists, so a create still running cannot set it up", async () => {
    const { name, userId } = await halfMade();
    expect((await pushLevel(name, "off")).status).toBe(200);
    expect(await directoryState(name)).toBe("off");

    const stub = await bodyStub(name);
    // What a create still running would do next.
    expect(await stub.init({ name, userId, level: "facts", now: Date.now() })).toEqual({ ok: false, reason: "off" });
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: false, reason: "off", level: "off" });
    expect((await call("GET", `/internal/agents/${name}`).then(readJson))).toMatchObject({ name, state: "off", level: "off" });
  });

  it("leaves alone a body that was set up for someone else", async () => {
    const { name } = await halfMade();
    const stub = await bodyStub(name);
    expect(await stub.init({ name, userId: uniqueUser(), level: "facts", now: Date.now() })).toEqual({ ok: true });

    const response = await pushLevel(name, "off");
    expect(response.status).toBe(409);
    expect(await readJson(response)).toEqual({ error: "not_ready" });
    expect(await directoryState(name)).toBe("creating");
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: true, level: "facts" });
  });

  it("takes Stop now, a new level and resume once its body is set up", async () => {
    const { name, userId } = await halfMade();
    const stub = await bodyStub(name);
    expect(await stub.init({ name, userId, level: "facts", now: Date.now() })).toEqual({ ok: true });

    const stop = await call("POST", `/internal/agents/${name}/stop`);
    expect(stop.status).toBe(200);
    expect(await readJson(stop)).toEqual({ name, stopped: true });
    expect(await stub.guard("computer_run", { recheck: false })).toMatchObject({ allowed: false, reason: "stopped" });

    expect(await readJson(await pushLevel(name, "visitor"))).toEqual({ name, level: "visitor" });
    expect(await readJson(await call("POST", `/internal/agents/${name}/resume`))).toEqual({ name, stopped: false });
    expect(await stub.guard("computer_run", { recheck: false })).toEqual({ allowed: false, reason: "level", level: "visitor" });
    expect(await directoryState(name)).toBe("creating");
  });

  it("answers not_ready to Stop now, resume and a level while nothing is set up", async () => {
    const { name } = await halfMade();
    for (const response of [
      await call("POST", `/internal/agents/${name}/stop`),
      await call("POST", `/internal/agents/${name}/resume`),
      await pushLevel(name, "facts"),
    ]) {
      expect(response.status).toBe(409);
      expect(await readJson(response)).toEqual({ error: "not_ready" });
    }
    expect(await directoryState(name)).toBe("creating");
    expect(await (await bodyStub(name)).view()).toBeNull();
  });
});
