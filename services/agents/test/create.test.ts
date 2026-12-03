import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { checkName } from "../src/names";
import { bodyStub, call, directoryState, invite, makeAgent, readJson, uniqueName, uniqueUser } from "./helpers";

function create(body: unknown, options: { env?: Env } = {}): Promise<Response> {
  return call("POST", "/internal/agents", { body, ...options });
}

describe("POST /internal/agents", () => {
  it("creates an agent for an invited, verified owner", async () => {
    const name = uniqueName();
    const userId = uniqueUser();
    await invite(userId);
    const response = await create({ user_id: userId, name, level: "verified" });
    expect(response.status).toBe(201);
    expect(await readJson(response)).toEqual({ name, state: "active", level: "verified" });
    expect(await directoryState(name)).toBe("active");

    const read = await readJson(await call("GET", `/internal/agents/${name}`));
    expect(read).toMatchObject({ name, state: "active", level: "verified", stopped: false });
  });

  it("refuses a user who is not on the invite list while INVITE_ONLY is on", async () => {
    const name = uniqueName();
    const response = await create({ user_id: uniqueUser(), name, level: "facts" });
    expect(response.status).toBe(403);
    expect(await readJson(response)).toEqual({ error: "not_invited" });
    expect(await directoryState(name)).toBeNull();
  });

  it("keeps the invite list on for any INVITE_ONLY value but the exact string false", async () => {
    for (const value of ["true", "False", "no", "", "0"]) {
      const response = await create({ user_id: uniqueUser(), name: uniqueName(), level: "verified" }, { env: { ...env, INVITE_ONLY: value } });
      expect(response.status).toBe(403);
    }
    const open = await create({ user_id: uniqueUser(), name: uniqueName(), level: "verified" }, { env: { ...env, INVITE_ONLY: "false" } });
    expect(open.status).toBe(201);
  });

  it("refuses a name that is taken", async () => {
    const { name } = await makeAgent();
    const other = uniqueUser();
    await invite(other);
    const response = await create({ user_id: other, name, level: "verified" });
    expect(response.status).toBe(409);
    expect(await readJson(response)).toEqual({ error: "name_taken" });
  });

  it("refuses a second agent for the same user and names the one they have", async () => {
    const { name, userId } = await makeAgent();
    const response = await create({ user_id: userId, name: uniqueName(), level: "verified" });
    expect(response.status).toBe(409);
    expect(await readJson(response)).toEqual({ error: "user_has_agent", name });
    const again = await create({ user_id: userId, name, level: "verified" });
    expect(again.status).toBe(409);
  });

  it.each(["visitor", "off"])("refuses an owner whose level is %s", async (level) => {
    const userId = uniqueUser();
    await invite(userId);
    const name = uniqueName();
    const response = await create({ user_id: userId, name, level });
    expect(response.status).toBe(403);
    expect(await readJson(response)).toEqual({ error: "level_refused" });
    expect(await directoryState(name)).toBeNull();
  });

  it.each([["admin"], [""], [null], [3]])("refuses an unknown level %j", async (level) => {
    const response = await create({ user_id: uniqueUser(), name: uniqueName(), level });
    expect(response.status).toBe(400);
    expect(await readJson(response)).toEqual({ error: "level_invalid" });
  });

  it.each([
    "www",
    "mail",
    "api",
    "admin",
    "abuse",
    "postmaster",
    "support",
    "cf-bounce",
    "app",
    "gate",
    "administrator",
    "hostmaster",
    "webmaster",
    "security",
    "noc",
    "root",
    "noreply",
    "no-reply",
    "mailer-daemon",
    "mta-sts",
    "autoconfig",
    "autodiscover",
    "concordium",
    "my-slack-bot",
    "bnb-fan",
    "telegrammer",
    "discord-1",
    "binance-pay",
    "cloudflare-x",
    "playdeck",
    "playdeck-support",
    "my-playdeck-bot",
  ])(
    "refuses the reserved name %s",
    async (name) => {
      const userId = uniqueUser();
      await invite(userId);
      const response = await create({ user_id: userId, name, level: "verified" });
      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({ error: "name_reserved" });
    },
  );

  it.each([["ab"], ["a".repeat(31)], ["-ada"], ["ada-"], ["a--b"], ["xn--ada"], ["Ada"], ["ada_b"], ["ada.b"], ["ada b"], ["ádá"], [""], [42], [null]])(
    "refuses the malformed name %j",
    async (name) => {
      const userId = uniqueUser();
      await invite(userId);
      const response = await create({ user_id: userId, name, level: "verified" });
      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({ error: "name_invalid" });
    },
  );

  it("accepts names at both length limits", () => {
    expect(checkName("abc")).toEqual({ ok: true, name: "abc" });
    expect(checkName("a".repeat(30))).toEqual({ ok: true, name: "a".repeat(30) });
    expect(checkName("ada-2-lovelace")).toEqual({ ok: true, name: "ada-2-lovelace" });
  });

  it.each([[""], ["has space"], ["a/b"], [42], [null], ["x".repeat(65)]])("refuses the user id %j", async (userId) => {
    const response = await create({ user_id: userId, name: uniqueName(), level: "verified" });
    expect(response.status).toBe(400);
    expect(await readJson(response)).toEqual({ error: "user_id_invalid" });
  });

  it("refuses a body that is not a JSON object", async () => {
    for (const body of ["not json", "[1,2]", "null", "\"text\""]) {
      const response = await create(body);
      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({ error: "invalid_json" });
    }
  });

  it("carries on with a create that stopped half way", async () => {
    const name = uniqueName();
    const userId = uniqueUser();
    await invite(userId);
    const at = new Date().toISOString();
    await env.DIRECTORY.prepare("INSERT INTO agents (name, user_id, state, created_at, updated_at) VALUES (?1, ?2, 'creating', ?3, ?3)")
      .bind(name, userId, at)
      .run();
    expect((await call("GET", `/internal/agents/${name}`).then(readJson)).state).toBe("creating");
    const response = await create({ user_id: userId, name, level: "facts" });
    expect(response.status).toBe(201);
    expect(await directoryState(name)).toBe("active");
  });

  it("releases its claim when the body already belongs to someone else", async () => {
    const name = uniqueName();
    const stub = await bodyStub(name);
    expect(await stub.init({ name, userId: uniqueUser(), level: "verified", now: Date.now() })).toEqual({ ok: true });
    const userId = uniqueUser();
    await invite(userId);
    const response = await create({ user_id: userId, name, level: "verified" });
    expect(response.status).toBe(409);
    expect(await readJson(response)).toEqual({ error: "name_taken" });
    expect(await directoryState(name)).toBeNull();
    // The refused user is free to pick another name.
    expect((await create({ user_id: userId, name: uniqueName(), level: "verified" })).status).toBe(201);
  });
});

describe("invites", () => {
  it("adds, re-adds and removes an invite", async () => {
    const userId = uniqueUser();
    await invite(userId);
    await invite(userId);
    const removed = await call("DELETE", `/internal/invites/${userId}`);
    expect(await readJson(removed)).toEqual({ removed: true });
    const again = await call("DELETE", `/internal/invites/${userId}`);
    expect(await readJson(again)).toEqual({ removed: false });
    const refused = await create({ user_id: userId, name: uniqueName(), level: "verified" });
    expect(refused.status).toBe(403);
  });

  it("removing an invite leaves an agent already made", async () => {
    const { name, userId } = await makeAgent();
    await call("DELETE", `/internal/invites/${userId}`);
    expect((await call("GET", `/internal/agents/${name}`).then(readJson)).state).toBe("active");
  });

  it("refuses a bad note or user id", async () => {
    expect((await call("POST", "/internal/invites", { body: { user_id: uniqueUser(), note: 5 } })).status).toBe(400);
    expect((await call("POST", "/internal/invites", { body: { user_id: uniqueUser(), note: "n".repeat(201) } })).status).toBe(400);
    expect((await call("POST", "/internal/invites", { body: { note: "x" } })).status).toBe(400);
    expect((await call("DELETE", "/internal/invites/bad%20id")).status).toBe(400);
  });
});
