import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, makeAgent, readJson, uniqueName, uniqueUser } from "./helpers";

function page(name: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return call("GET", `/a/${name}`, { key: null, headers });
}

async function expectBlank404(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("");
  expect(response.headers.get("Set-Cookie")).toBeNull();
}

describe("GET /a/:name", () => {
  it("shows name, state and level, read-only, with no cookie and a short cache", async () => {
    const { name } = await makeAgent("facts");
    const response = await page(name, { Cookie: "session=anything" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=15");
    expect(await readJson(response)).toEqual({ name, state: "active", level: "facts" });
  });

  it("shows a stopped agent as stopped", async () => {
    const { name } = await makeAgent();
    await call("POST", `/internal/agents/${name}/stop`);
    expect(await readJson(await page(name))).toEqual({ name, state: "stopped", level: "verified" });
  });

  it("hides an off agent exactly like an unknown one", async () => {
    const { name } = await makeAgent();
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    const off = await page(name);
    const unknown = await page(uniqueName());
    await expectBlank404(off);
    await expectBlank404(unknown);
    expect([...off.headers.entries()]).toEqual([...unknown.headers.entries()]);
  });

  it("hides an agent that is still being made", async () => {
    const name = uniqueName();
    const at = new Date().toISOString();
    await env.DIRECTORY.prepare("INSERT INTO agents (name, user_id, state, created_at, updated_at) VALUES (?1, ?2, 'creating', ?3, ?3)")
      .bind(name, uniqueUser(), at)
      .run();
    await expectBlank404(await page(name));
  });

  it.each(["Ada", "a", "x--y", "%2e%2e", "ada%20b"])("answers a malformed name %s with a blank 404", async (name) => {
    await expectBlank404(await page(name));
  });

  it("never needs or reads a key", async () => {
    const { name } = await makeAgent();
    const response = await call("GET", `/a/${name}`, { key: "not-a-key" });
    expect(response.status).toBe(200);
  });
});
