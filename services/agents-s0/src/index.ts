import {
	DEFAULT_TIMEOUT_SEC,
	MAX_TIMEOUT_SEC,
	describeError,
	type AgentComputer,
	type ExecRequest,
	type Outcome,
} from "./computer";
import { isNetworkMode, type NetworkMode } from "./outbound";
import { probeReach } from "./reach";

export { AgentComputer } from "./computer";
export { Outbound } from "./outbound";
// DirectoryBackup moves archives through this entrypoint; it must be a main-module export and
// must never be routed to from HTTP (sandbox/reference/directory-backups, Requirements).
export { DirectoryBackupGateway } from "@cloudflare/sandbox";

const KEY_HEADER = "S0-Key";
// A shorter secret is treated as unset: guessing it must cost at least 128 bits of work.
const MIN_KEY_LENGTH = 32;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_CMD_BYTES = 64 * 1024;

// Matches /s0/<agent id>/<action>; the agent id is 1 to 63 lowercase letters, digits and inner
// hyphens (a DNS label), and the action is one of the routes below.
const ROUTE_PATTERN =
	/^\/s0\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(start|exec|status|save|stop|mode|forget)$/;

const ACTION_METHODS = {
	start: "POST",
	exec: "POST",
	status: "GET",
	save: "POST",
	stop: "POST",
	mode: "POST",
	forget: "POST",
} as const;

// "_" can never be an agent id (ROUTE_PATTERN has no underscore), so this path cannot shadow one.
const REACH_PATH = "/s0/_/reach";

type Action = keyof typeof ACTION_METHODS;
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: number; readonly error: string };

function isAction(value: string): value is Action {
	return Object.hasOwn(ACTION_METHODS, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

async function sha256(text: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/** Every route runs or controls shell commands on our account, so nothing passes without the key. */
async function isAuthorized(request: Request, env: Env): Promise<boolean> {
	const expected = env.S0_KEY;
	if (expected === undefined || expected.length < MIN_KEY_LENGTH) {
		if (expected !== undefined) {
			console.error(JSON.stringify({ event: "s0_key_too_short", minLength: MIN_KEY_LENGTH }));
		}
		return false;
	}
	const provided = request.headers.get(KEY_HEADER);
	if (provided === null) {
		return false;
	}
	// Digests have equal length, so the comparison time reveals neither the key's length nor a prefix.
	const [providedDigest, expectedDigest] = await Promise.all([sha256(provided), sha256(expected)]);
	return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest);
}

async function readJsonBody(request: Request): Promise<Parsed<unknown>> {
	const declaredLength = Number(request.headers.get("content-length") ?? "0");
	if (declaredLength > MAX_BODY_BYTES) {
		return { ok: false, status: 413, error: `body is larger than ${MAX_BODY_BYTES} bytes` };
	}
	const text = await request.text();
	if (byteLength(text) > MAX_BODY_BYTES) {
		return { ok: false, status: 413, error: `body is larger than ${MAX_BODY_BYTES} bytes` };
	}
	try {
		const value: unknown = JSON.parse(text);
		return { ok: true, value };
	} catch (error) {
		return { ok: false, status: 400, error: `body is not JSON: ${describeError(error)}` };
	}
}

function parseExecRequest(body: unknown): Parsed<ExecRequest> {
	if (!isRecord(body)) {
		return { ok: false, status: 400, error: "body must be a JSON object" };
	}
	const { cmd, timeoutSec = DEFAULT_TIMEOUT_SEC } = body;
	if (typeof cmd !== "string" || cmd.trim() === "") {
		return { ok: false, status: 400, error: "cmd must be a non-empty string" };
	}
	if (cmd.includes("\0") || byteLength(cmd) > MAX_CMD_BYTES) {
		return { ok: false, status: 400, error: `cmd must be at most ${MAX_CMD_BYTES} bytes without NUL` };
	}
	if (
		typeof timeoutSec !== "number" ||
		!Number.isSafeInteger(timeoutSec) ||
		timeoutSec < 1 ||
		timeoutSec > MAX_TIMEOUT_SEC
	) {
		return { ok: false, status: 400, error: `timeoutSec must be an integer from 1 to ${MAX_TIMEOUT_SEC}` };
	}
	return { ok: true, value: { cmd, timeoutSec } };
}

function parseModeRequest(body: unknown): Parsed<NetworkMode> {
	if (!isRecord(body) || !isNetworkMode(body.mode)) {
		return { ok: false, status: 400, error: 'mode must be "off", "packages" or "open"' };
	}
	return { ok: true, value: body.mode };
}

function outcomeResponse<T>(agentId: string, outcome: Outcome<T>): Response {
	return outcome.ok
		? json({ agentId, result: outcome.value })
		: json({ agentId, error: outcome.error }, outcome.status);
}

async function withBody<T>(
	request: Request,
	parse: (body: unknown) => Parsed<T>,
	run: (value: T) => Promise<Response>,
): Promise<Response> {
	const body = await readJsonBody(request);
	const parsed = body.ok ? parse(body.value) : body;
	return parsed.ok ? run(parsed.value) : json({ error: parsed.error }, parsed.status);
}

async function dispatch(
	action: Action,
	request: Request,
	computer: DurableObjectStub<AgentComputer>,
	agentId: string,
): Promise<Response> {
	switch (action) {
		case "start":
			return outcomeResponse(agentId, await computer.start());
		case "exec":
			return withBody(request, parseExecRequest, async (execRequest) =>
				outcomeResponse(agentId, await computer.exec(execRequest)),
			);
		case "status":
			return json({ agentId, result: await computer.status() });
		case "save":
			return outcomeResponse(agentId, await computer.save());
		case "stop":
			return outcomeResponse(agentId, await computer.stop());
		case "mode":
			return withBody(request, parseModeRequest, async (mode) =>
				json({ agentId, result: await computer.setMode(mode) }),
			);
		case "forget":
			return outcomeResponse(agentId, await computer.forget());
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (!(await isAuthorized(request, env))) {
			return json({ error: "unauthorized" }, 401);
		}
		const { pathname } = new URL(request.url);
		if (pathname === REACH_PATH) {
			return request.method === "GET"
				? json({ result: await probeReach() })
				: json({ error: "use GET" }, 405, { allow: "GET" });
		}
		const match = ROUTE_PATTERN.exec(pathname);
		const agentId = match?.[1];
		const action = match?.[2];
		if (agentId === undefined || action === undefined || !isAction(action)) {
			return json({ error: "not found" }, 404);
		}
		const method = ACTION_METHODS[action];
		if (request.method !== method) {
			return json({ error: `use ${method}` }, 405, { allow: method });
		}
		try {
			return await dispatch(action, request, env.AGENT_COMPUTER.getByName(agentId), agentId);
		} catch (error) {
			console.error(JSON.stringify({ event: "s0_request_failed", agentId, action, error: describeError(error) }));
			return json({ agentId, error: describeError(error) }, 500);
		}
	},
} satisfies ExportedHandler<Env>;
