import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import { DAILY_CAPS } from "../src/caps";
import * as main from "../src/index";
import { handleOutbound, type OutboundAdmission, type OutboundDeps, type OutboundSummary } from "../src/outbound";
import { bodyStub, call, makeAgent, readJson } from "./helpers";

interface Recorded {
  readonly admitted: { agent: string; summary: OutboundSummary }[];
  readonly forwarded: Request[];
}

function deps(admission: OutboundAdmission | Error, forward: (request: Request) => Promise<Response> = async () => new Response("upstream")): {
  deps: OutboundDeps;
  seen: Recorded;
} {
  const seen: Recorded = { admitted: [], forwarded: [] };
  return {
    seen,
    deps: {
      admit: async (agent, summary) => {
        seen.admitted.push({ agent, summary });
        if (admission instanceof Error) throw admission;
        return admission;
      },
      forward: async (request) => {
        seen.forwarded.push(request);
        return forward(request);
      },
    },
  };
}

const ALLOW: OutboundAdmission = { allowed: true, inject: null };

describe("handleOutbound", () => {
  it("refuses a route without a well-formed agent, asking nothing", async () => {
    for (const agent of [undefined, "", "Not A Name", 42, "a"]) {
      const { deps: d, seen } = deps(ALLOW);
      const response = await handleOutbound(new Request("https://example.com/"), agent, d);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("no agent on this route");
      expect(seen.admitted).toHaveLength(0);
      expect(seen.forwarded).toHaveLength(0);
    }
  });

  it("refuses private, own and wallet hosts itself, without asking the body or counting", async () => {
    for (const url of ["http://169.254.169.254/", "https://api.playdeck.co/", "https://relay.walletconnect.org/", "https://reown.com/"]) {
      const { deps: d, seen } = deps(ALLOW);
      const response = await handleOutbound(new Request(url), "ada-agent", d);
      expect(response.status).toBe(403);
      expect(seen.admitted).toHaveLength(0);
      expect(seen.forwarded).toHaveLength(0);
    }
  });

  it("tells the body the method, the real URL and the content type", async () => {
    const { deps: d, seen } = deps(ALLOW);
    const request = new Request("https://github.com/a/b/git-upload-pack", {
      method: "POST",
      headers: { "content-type": "application/x-git-upload-pack-request" },
      body: "0000",
    });
    expect((await handleOutbound(request, "ada-agent", d)).status).toBe(200);
    expect(seen.admitted).toEqual([
      {
        agent: "ada-agent",
        summary: { method: "POST", url: "https://github.com/a/b/git-upload-pack", contentType: "application/x-git-upload-pack-request" },
      },
    ]);
  });

  it("forwards an admitted request unchanged, never following a redirect", async () => {
    const { deps: d, seen } = deps(ALLOW, async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }));
    const request = new Request("https://example.com/path?q=1", { method: "PUT", headers: { "x-own": "kept" }, body: "payload" });
    const response = await handleOutbound(request, "ada-agent", d);
    // The redirect goes back to the container, which asks again through the handler.
    expect(response.status).toBe(302);
    const forwarded = seen.forwarded[0];
    expect(forwarded?.url).toBe("https://example.com/path?q=1");
    expect(forwarded?.method).toBe("PUT");
    expect(forwarded?.redirect).toBe("manual");
    expect(forwarded?.headers.get("x-own")).toBe("kept");
    expect(await forwarded?.text()).toBe("payload");
  });

  it("adds the body's key over HTTPS only", async () => {
    const inject: OutboundAdmission = { allowed: true, inject: { name: "Authorization", value: "Bearer agent-own-key" } };
    const https = deps(inject);
    await handleOutbound(new Request("https://api.example.com/"), "ada-agent", https.deps);
    expect(https.seen.forwarded[0]?.headers.get("Authorization")).toBe("Bearer agent-own-key");

    // The body never sends a key for plain HTTP; if it ever did, the handler still would not add it.
    const http = deps(inject);
    await handleOutbound(new Request("http://api.example.com/"), "ada-agent", http.deps);
    expect(http.seen.forwarded[0]?.headers.get("Authorization")).toBeNull();
  });

  it("passes the body's refusals on, with Retry-After for the cap, and forwards nothing", async () => {
    const level = deps({ allowed: false, status: 403, reason: "host is not on the packages list" });
    const refused = await handleOutbound(new Request("https://example.com/"), "ada-agent", level.deps);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("outbound refused: host is not on the packages list\n");
    expect(level.seen.forwarded).toHaveLength(0);

    const cap = deps({ allowed: false, status: 429, reason: "daily outbound request cap reached", retryAfterSeconds: 120 });
    const capped = await handleOutbound(new Request("https://registry.npmjs.org/x"), "ada-agent", cap.deps);
    expect(capped.status).toBe(429);
    expect(capped.headers.get("Retry-After")).toBe("120");
    expect(cap.seen.forwarded).toHaveLength(0);
  });

  it("fails closed when the body does not answer", async () => {
    const { deps: d, seen } = deps(new Error("body unreachable"));
    const response = await handleOutbound(new Request("https://registry.npmjs.org/x"), "ada-agent", d);
    expect(response.status).toBe(503);
    expect(seen.forwarded).toHaveLength(0);
  });

  it("answers 502 when the upstream fetch fails", async () => {
    const { deps: d } = deps(ALLOW, async () => Promise.reject(new TypeError("connection reset")));
    const response = await handleOutbound(new Request("https://registry.npmjs.org/x"), "ada-agent", d);
    expect(response.status).toBe(502);
  });
});

function summary(url: string, method = "GET", contentType: string | null = null): OutboundSummary {
  return { method, url, contentType };
}

async function outboundUsed(name: string): Promise<number> {
  const view = await (await bodyStub(name)).view();
  return view?.caps.outbound_requests.used ?? -1;
}

function setMode(name: string, mode: string): Promise<Response> {
  return call("POST", `/internal/agents/${name}/computer/mode`, { body: { mode } });
}

describe("AgentBody.admitOutbound", () => {
  it("lets packages traffic through by default and counts only what it lets through", async () => {
    const { name } = await makeAgent();
    const stub = await bodyStub(name);
    expect(await stub.admitOutbound(summary("https://registry.npmjs.org/is-number"))).toEqual({ allowed: true, inject: null });
    expect(await stub.admitOutbound(summary("https://example.com/"))).toMatchObject({ allowed: false, status: 403 });
    expect(await stub.admitOutbound(summary("https://registry.npmjs.org/x", "PUT"))).toMatchObject({ allowed: false, status: 403 });
    expect(await outboundUsed(name)).toBe(1);
  });

  it("refuses everything in off mode", async () => {
    const { name } = await makeAgent();
    expect((await setMode(name, "off")).status).toBe(200);
    expect(await (await bodyStub(name)).admitOutbound(summary("https://registry.npmjs.org/x"))).toEqual({
      allowed: false,
      status: 403,
      reason: "network mode is off",
    });
    expect(await outboundUsed(name)).toBe(0);
  });

  it("opens the web only while the level has facts, and a lower level moves the mode back to packages", async () => {
    const { name } = await makeAgent("facts");
    expect((await setMode(name, "open")).status).toBe(200);
    const stub = await bodyStub(name);
    expect(await stub.admitOutbound(summary("https://example.com/"))).toEqual({ allowed: true, inject: null });

    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "verified" } })).status).toBe(200);
    expect(await stub.admitOutbound(summary("https://example.com/"))).toMatchObject({ allowed: false, status: 403 });
    expect(await stub.admitOutbound(summary("https://registry.npmjs.org/x"))).toEqual({ allowed: true, inject: null });
    const status = await readJson(await call("GET", `/internal/agents/${name}/computer/status`));
    expect(status["mode"]).toBe("packages");
  });

  it("answers 429 at the daily cap, with the seconds until the next UTC day, and counts nothing more", async () => {
    const { name } = await makeAgent();
    const stub = await bodyStub(name);
    expect(await stub.addUsage("outbound_requests", DAILY_CAPS.outbound_requests)).toMatchObject({ ok: true, remaining: 0 });
    const refused = await stub.admitOutbound(summary("https://registry.npmjs.org/x"));
    expect(refused).toMatchObject({ allowed: false, status: 429 });
    if (!refused.allowed) {
      expect(refused.retryAfterSeconds).toBeGreaterThan(0);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    }
    expect(await outboundUsed(name)).toBe(DAILY_CAPS.outbound_requests);
  });

  it("refuses while stopped, below a verified owner and once off", async () => {
    const stopped = await makeAgent();
    await call("POST", `/internal/agents/${stopped.name}/stop`);
    expect(await (await bodyStub(stopped.name)).admitOutbound(summary("https://registry.npmjs.org/x"))).toMatchObject({
      allowed: false,
      reason: "agent refused: stopped",
    });

    const visitor = await makeAgent();
    await call("POST", `/internal/agents/${visitor.name}/level`, { body: { level: "visitor" } });
    expect(await (await bodyStub(visitor.name)).admitOutbound(summary("https://registry.npmjs.org/x"))).toMatchObject({
      allowed: false,
      reason: "agent refused: level",
    });

    const off = await makeAgent();
    await call("POST", `/internal/agents/${off.name}/level`, { body: { level: "off" } });
    expect(await (await bodyStub(off.name)).admitOutbound(summary("https://registry.npmjs.org/x"))).toMatchObject({
      allowed: false,
      reason: "agent refused: off",
    });
  });

  it("adds the agent's own key for its host over HTTPS only, and never one with a framing header name", async () => {
    const { name } = await makeAgent("facts");
    expect((await setMode(name, "open")).status).toBe(200);
    const stub = await bodyStub(name);
    // No route sets keys yet (the owner's consent screen comes later), so the test writes the row the way it will be stored.
    await runInDurableObject(stub, (_body: AgentBody, state) => {
      const insert = "INSERT INTO computer_keys (host, header, value, created_at) VALUES (?, ?, ?, ?)";
      state.storage.sql.exec(insert, "api.example.com", "Authorization", "Bearer made-up-test-key", Date.now());
      state.storage.sql.exec(insert, "framing.example.com", "Host", "evil.example", Date.now());
      state.storage.sql.exec(insert, "badname.example.com", "Bad Header", "x", Date.now());
    });
    expect(await stub.admitOutbound(summary("https://API.example.com./v1"))).toEqual({
      allowed: true,
      inject: { name: "Authorization", value: "Bearer made-up-test-key" },
    });
    expect(await stub.admitOutbound(summary("http://api.example.com/v1"))).toEqual({ allowed: true, inject: null });
    expect(await stub.admitOutbound(summary("https://other.example.com/"))).toEqual({ allowed: true, inject: null });
    expect(await stub.admitOutbound(summary("https://framing.example.com/"))).toEqual({ allowed: true, inject: null });
    expect(await stub.admitOutbound(summary("https://badname.example.com/"))).toEqual({ allowed: true, inject: null });
  });

  it("refuses a URL it cannot parse", async () => {
    const { name } = await makeAgent();
    expect(await (await bodyStub(name)).admitOutbound(summary("not a url"))).toMatchObject({ allowed: false, status: 403 });
  });

  it("is what the Outbound handler asks, end to end, counting against the real body", async () => {
    const { name } = await makeAgent();
    const stub = await bodyStub(name);
    const forwarded: string[] = [];
    const through: OutboundDeps = {
      admit: async (_agent, s) => stub.admitOutbound(s),
      forward: async (request) => {
        forwarded.push(request.url);
        return new Response("ok");
      },
    };
    expect((await handleOutbound(new Request("https://registry.npmjs.org/a"), name, through)).status).toBe(200);
    expect((await handleOutbound(new Request("https://example.com/"), name, through)).status).toBe(403);
    expect((await handleOutbound(new Request("http://10.0.0.1/"), name, through)).status).toBe(403);
    expect(forwarded).toEqual(["https://registry.npmjs.org/a"]);
    expect(await outboundUsed(name)).toBe(1);
  });
});

describe("main module exports", () => {
  it("exports the computer, the Outbound handler and the backup gateway that ctx.exports needs", () => {
    expect(typeof main.AgentComputer).toBe("function");
    expect(typeof main.Outbound).toBe("function");
    expect(typeof main.DirectoryBackupGateway).toBe("function");
  });
});
