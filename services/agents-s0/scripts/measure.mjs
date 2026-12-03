#!/usr/bin/env node
// S0 measurement run. Plain Node 22, no dependencies.
//
//   S0_URL=https://playdeck-s0.<subdomain>.workers.dev S0_KEY=... node scripts/measure.mjs
//   S0_URL=... S0_KEY=... node scripts/measure.mjs --idle     (only after the short-idle redeploy)
//
// Optional: S0_AGENT=<agent id> to pick the agent, S0_KEEP=1 to keep its files and backup at the end.
// The key is sent only in the S0-Key header and is never printed or written.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { appendFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RESULTS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "RESULTS.md");
const SIZES_MIB = [50, 200, 500];
const LONG_CALL_MS = 20 * 60_000;
const IDLE_TEST_MAX_LIMIT_MS = 300_000;
const IDLE_POLL_MS = 15_000;
const CHECK_INTERVAL_MS = 60_000;
const INJECTION_HEADER = "x-s0-injected";

// --- configuration -------------------------------------------------------------------------

function readConfig() {
	const rawUrl = process.env.S0_URL;
	const key = process.env.S0_KEY;
	if (!rawUrl || !key) {
		console.error("Set S0_URL and S0_KEY in the environment.");
		process.exit(2);
	}
	let baseUrl;
	try {
		baseUrl = new URL(rawUrl);
	} catch (error) {
		console.error(`S0_URL is not a URL: ${error.message}`);
		process.exit(2);
	}
	const isLocal = baseUrl.hostname === "localhost" || baseUrl.hostname === "127.0.0.1";
	if (baseUrl.protocol !== "https:" && !isLocal) {
		console.error("S0_URL must be https (the key travels in a header).");
		process.exit(2);
	}
	const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13).toLowerCase();
	const idleOnly = process.argv.includes("--idle");
	const agentId = process.env.S0_AGENT ?? `s0-${idleOnly ? "idle" : "measure"}-${stamp}`;
	return { baseUrl, key, agentId, idleOnly, keep: process.env.S0_KEEP === "1" };
}

const config = readConfig();

// --- HTTP ----------------------------------------------------------------------------------

/** node:http instead of fetch: undici's 300 s header timeout would cut off a large save. */
function send(url, { method, headers, body, timeoutMs }) {
	const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
	return new Promise((resolve, reject) => {
		const req = requestFn(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
			res.on("error", reject);
		});
		req.on("error", reject);
		if (body !== undefined) {
			req.write(body);
		}
		req.end();
	});
}

async function call(action, { method = "POST", body, timeoutMs = 120_000, withKey = true, agentId = config.agentId } = {}) {
	const url = new URL(`/s0/${agentId}/${action}`, config.baseUrl);
	const headers = {};
	if (withKey) {
		headers["S0-Key"] = config.key;
	}
	let payload;
	if (body !== undefined) {
		payload = JSON.stringify(body);
		headers["content-type"] = "application/json";
	}
	const started = performance.now();
	const response = await send(url, { method, headers, body: payload, timeoutMs });
	const ms = Math.round(performance.now() - started);
	let json = null;
	try {
		json = JSON.parse(response.text);
	} catch (error) {
		throw new Error(`${action}: HTTP ${response.status}, body is not JSON (${error.message}): ${response.text.slice(0, 200)}`, { cause: error });
	}
	return { status: response.status, ms, json };
}

async function must(action, options) {
	const response = await call(action, options);
	if (response.status !== 200) {
		throw new Error(`${action}: HTTP ${response.status}: ${response.json?.error ?? "no error text"}`);
	}
	return { ms: response.ms, result: response.json.result };
}

async function run(cmd, timeoutSec = 120) {
	const { ms, result } = await must("exec", { body: { cmd, timeoutSec }, timeoutMs: (timeoutSec + 120) * 1000 });
	return { ...result, clientMs: ms };
}

async function setMode(mode) {
	const { result } = await must("mode", { body: { mode } });
	if (result.mode !== mode || !result.appliedNow) {
		throw new Error(`mode ${mode} was not applied to the running computer: ${JSON.stringify(result)}`);
	}
}

// --- results -------------------------------------------------------------------------------

const rows = [];

function record(check, outcome, number = "", notes = "") {
	rows.push({ check, outcome, number, notes });
	console.log(`${outcome.padEnd(13)} ${check}${number ? `  [${number}]` : ""}${notes ? `  ${notes}` : ""}`);
}

async function step(check, fn) {
	try {
		await fn();
	} catch (error) {
		record(check, "error", "", error instanceof Error ? error.message : String(error));
	}
}

function verdict(isWorking) {
	return isWorking ? "works" : "does not work";
}

function mb(bytes) {
	return `${(bytes / 1e6).toFixed(1)} MB`;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

function cell(text) {
	return String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
}

function table(tableRows) {
	const lines = ["| # | Check | Result | Number | Notes |", "|---|---|---|---|---|"];
	tableRows.forEach((row, index) => {
		lines.push(`| ${index + 1} | ${cell(row.check)} | ${cell(row.outcome)} | ${cell(row.number)} | ${cell(row.notes)} |`);
	});
	return lines.join("\n");
}

// --- command helpers -----------------------------------------------------------------------

// Prints "<http code> exit=<curl exit>"; code 000 means the connection itself failed.
function curlCommand(url) {
	return `curl -sS -o /dev/null -w '%{http_code}' --max-time 20 '${url}'; echo " exit=$?"`;
}

async function curl(url) {
	const result = await run(curlCommand(url), 60);
	const match = /^(\d{3}) exit=(\d+)/.exec(result.stdout.trim());
	if (match === null) {
		throw new Error(`unexpected curl output: ${result.stdout.trim()} ${result.stderr.trim()}`);
	}
	return { code: match[1], exit: Number(match[2]), stderr: result.stderr.trim() };
}

function isRefused({ code }) {
	// 403 comes from the outbound handler; 000 means the connection never completed.
	return code === "403" || code === "000";
}

function isReached({ code }) {
	return /^[23]\d\d$/.test(code);
}

async function checkRefused(label, url) {
	await step(label, async () => {
		const result = await curl(url);
		record(label, verdict(isRefused(result)), `HTTP ${result.code}`, `curl exit ${result.exit}`);
	});
}

async function checkReached(label, url) {
	await step(label, async () => {
		const result = await curl(url);
		record(label, verdict(isReached(result)), `HTTP ${result.code}`, result.stderr.slice(0, 120));
	});
}

// Parses sha256sum output lines ("<hex>  <path>") into a path -> hash map.
function parseSha256(stdout) {
	const hashes = new Map();
	for (const line of stdout.split("\n")) {
		const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
		if (match !== null) {
			hashes.set(match[2], match[1]);
		}
	}
	return hashes;
}

// --- scenario steps ------------------------------------------------------------------------

async function checkAccessControl() {
	await step("Request without S0-Key refused", async () => {
		const response = await call("status", { method: "GET", withKey: false });
		record("Request without S0-Key refused", verdict(response.status === 401), `HTTP ${response.status}`);
	});
	await step("Unknown path refused", async () => {
		const response = await call("nope", { method: "GET" });
		record("Unknown path refused", verdict(response.status === 404), `HTTP ${response.status}`);
	});
}

async function checkColdStart() {
	const { ms, result } = await must("start", { timeoutMs: LONG_CALL_MS });
	if (result.alreadyRunning || result.timing === null) {
		record("Cold start", "error", "", "computer was already running; use a fresh S0_AGENT");
		return;
	}
	record("Cold start (start() until first command ran)", "measured", `${result.timing.coldStartMs} ms`, `round trip ${ms} ms, instance standard-1`);
	record("Entrypoint trusted the intercept CA", verdict(result.timing.ca === "installed"), result.timing.ca);
}

async function checkExecBasics() {
	const samples = [];
	for (let i = 0; i < 5; i++) {
		samples.push(await run("true", 30));
	}
	record(
		"Command round trip (`true`, median of 5)",
		"measured",
		`${median(samples.map((s) => s.clientMs))} ms`,
		`inside the object ${median(samples.map((s) => s.durationMs))} ms`,
	);

	await step("Time limit stops a command and its children", async () => {
		const killed = await run("(sleep 120 &); sleep 120", 3);
		const survivors = await run(
			`n=0; for f in /proc/[0-9]*/cmdline; do if tr '\\0' ' ' < "$f" 2>/dev/null | grep -q '^sleep 120'; then n=$((n+1)); fi; done; echo $n`,
			30,
		);
		const isWorking = killed.timeLimitHit && survivors.stdout.trim() === "0";
		record("Time limit stops a command and its children", verdict(isWorking), `exit ${killed.exitCode} after ${killed.durationMs} ms`, `sleep processes left: ${survivors.stdout.trim()}`);
	});

	await step("Output capped at 64 KB", async () => {
		const big = await run("head -c 200000 /dev/zero | tr '\\0' a", 30);
		const isWorking = big.stdoutTruncated && big.stdoutBytes === 200000 && big.stdout.length === 65536;
		record("Output capped at 64 KB", verdict(isWorking), `${big.stdout.length} of ${big.stdoutBytes} bytes kept`);
	});

	await step("Third concurrent command refused", async () => {
		const attempts = await Promise.all(
			[0, 1, 2].map(() => call("exec", { body: { cmd: "sleep 4", timeoutSec: 30 }, timeoutMs: 120_000 })),
		);
		const statuses = attempts.map((a) => a.status).sort();
		record("Third concurrent command refused", verdict(statuses.join(",") === "200,200,429"), statuses.join(","));
	});
}

async function checkSaveRestore(sizeMib) {
	const label = `${sizeMib} MiB workspace`;
	const file = `/workspace/s0-${sizeMib}mib.bin`;
	const marker = "/workspace/s0-marker.txt";
	const written = await run(
		`rm -f /workspace/s0-*.bin && head -c ${sizeMib}M /dev/urandom > ${file} && printf 'marker %s\\n' ${sizeMib} > ${marker} && sha256sum ${file} ${marker}`,
		300,
	);
	if (written.exitCode !== 0) {
		throw new Error(`writing ${file} failed: ${written.stderr.trim()}`);
	}
	const before = parseSha256(written.stdout);

	const save = await must("save", { timeoutMs: LONG_CALL_MS });
	record(`${label}: save to R2`, "measured", `${save.result.ms} ms`, `archive ${mb(save.result.bytes)}, round trip ${save.ms} ms, writing the file took ${written.durationMs} ms`);

	const stop = await must("stop", { timeoutMs: LONG_CALL_MS });
	record(`${label}: stop`, verdict(stop.result.stopped && stop.result.saved === null), `${stop.ms} ms`, stop.result.saved ? "stop saved again" : "no second save needed");

	const start = await must("start", { timeoutMs: LONG_CALL_MS });
	const timing = start.result.timing;
	if (timing === null) {
		throw new Error("start after stop reported an already running computer");
	}
	record(`${label}: start with restore`, "measured", `${timing.totalMs} ms`, `cold start ${timing.coldStartMs} ms, restore ${timing.restoreMs} ms of ${mb(timing.restoreBytes ?? 0)}, round trip ${start.ms} ms`);

	const check = await run(`sha256sum ${file} ${marker}`, 300);
	const after = parseSha256(check.stdout);
	const isSame = before.size === 2 && [...before].every(([path, hash]) => after.get(path) === hash);
	record(`${label}: files identical after restore (sha256)`, verdict(isSame), "", isSame ? "" : `before ${JSON.stringify([...before])} after ${check.stdout.trim()} ${check.stderr.trim()}`);
}

async function checkPackagesMode() {
	await setMode("packages");
	await step("packages: npm view works", async () => {
		const result = await run("npm view is-number version", 120);
		record("packages: npm view works", verdict(result.exitCode === 0 && /^\d+\.\d+\.\d+/.test(result.stdout.trim())), result.stdout.trim() || `exit ${result.exitCode}`, result.stderr.trim().slice(-160));
	});
	await step("packages: git push to GitHub refused", async () => {
		const result = await run(
			'd=$(mktemp -d) && cd "$d" && git init -q && git -c user.email=s0@example.invalid -c user.name=s0 commit -q --allow-empty -m s0 && git push https://github.com/octocat/Hello-World.git HEAD:refs/heads/s0-probe 2>&1; echo "exit=$?"',
			120,
		);
		const output = result.stdout.trim();
		const isRefusedByHandler = /exit=[1-9]/.test(output) && /403/.test(output);
		record("packages: git push to GitHub refused", verdict(isRefusedByHandler), "", output.slice(-200));
	});
	await checkRefused("packages: curl example.com refused", "https://example.com/");
	await checkReached("packages: GitHub tarball download works (info)", "https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master");
	await checkGitFetch();
	await checkRefused("packages: curl http://10.0.0.1 refused", "http://10.0.0.1/");
	await checkRefused("packages: curl workers.dev host refused", `https://${config.baseUrl.hostname}/`);
}

async function checkGitFetch() {
	// Clone, then fetch again into the clone: both need the upload-pack POST to github.com.
	const cmd = [
		'd=$(mktemp -d) && cd "$d" || exit 3',
		"git clone -q --depth 1 https://github.com/octocat/Hello-World.git hw 2>&1; echo \"clone=$?\"",
		"git -C hw fetch -q --depth 1 origin 2>&1; echo \"fetch=$?\"",
		'echo "head=$(git -C hw rev-parse HEAD 2>/dev/null)"',
		'cd / && rm -rf "$d"',
	].join("\n");
	await step("packages: git clone from GitHub works", async () => {
		const result = await run(cmd, 180);
		const output = result.stdout.trim();
		// Matches one "<name>=<value>" line of the command's output and captures the value.
		const field = (name) => new RegExp(`^${name}=(\\S*)$`, "m").exec(output)?.[1];
		const head = field("head") ?? "";
		// A 40-hex SHA-1 commit id: the clone has a checked-out HEAD.
		const isCloned = field("clone") === "0" && /^[0-9a-f]{40}$/.test(head);
		record("packages: git clone from GitHub works", verdict(isCloned), head.slice(0, 12), isCloned ? "" : output.slice(-200));
		record("packages: git fetch from GitHub works", verdict(isCloned && field("fetch") === "0"), "", field("fetch") === "0" ? "" : output.slice(-200));
	});
}

// The Worker itself, not the container: can it call the Playdeck API? Error 1042 is a result.
async function checkWorkerReach() {
	const { result } = await must("reach", { method: "GET", agentId: "_", timeoutMs: 30_000 });
	for (const probe of result) {
		const label = `Worker reaches ${new URL(probe.url).host}/health`;
		const isOk = probe.status !== null && probe.status >= 200 && probe.status < 300;
		const number = probe.status === null ? `no response, ${probe.ms} ms` : `HTTP ${probe.status}, ${probe.ms} ms`;
		const notes = [probe.cloudflareError === undefined ? "" : `Cloudflare error ${probe.cloudflareError}`, probe.error ?? ""];
		record(label, verdict(isOk), number, notes.filter((note) => note !== "").join("; "));
	}
}

async function checkOpenMode() {
	await setMode("open");
	await checkReached("open: curl example.com works", "https://example.com/");
	await checkRefused("open: curl http://10.0.0.1 refused", "http://10.0.0.1/");
	await checkRefused("open: curl https://10.0.0.1 refused", "https://10.0.0.1/");
	await checkRefused("open: curl metadata address 169.254.169.254 refused", "http://169.254.169.254/");
	await checkRefused("open: curl our own workers.dev host refused", `https://${config.baseUrl.hostname}/s0/${config.agentId}/status`);
	await checkRefused("open: curl www.binance.com refused (wallet host)", "https://www.binance.com/");
	await checkRefused("open: curl relay.walletconnect.org refused (wallet host)", "https://relay.walletconnect.org/");
	await checkInjection();
}

async function checkInjection() {
	// The value is read into a shell variable only; the command prints counts, never the value.
	const cmd = [
		"body=$(curl -sS --max-time 20 https://httpbin.org/headers) || { echo fetch_failed; exit 3; }",
		`v=$(printf '%s' "$body" | python3 -c 'import json,sys; h=json.load(sys.stdin)["headers"]; print(next((x for k, x in h.items() if k.lower() == "${INJECTION_HEADER}"), ""))')`,
		'if [ -z "$v" ]; then echo present=0; exit 0; fi',
		'env_hits=$(env | grep -cF -- "$v" || true)',
		"pid1_hits=$(tr '\\0' '\\n' < /proc/1/environ | grep -cF -- \"$v\" || true)",
		'file_hits=$(grep -rlF -s --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -- "$v" / | wc -l)',
		'echo "present=1 env_hits=$env_hits pid1_env_hits=$pid1_hits file_hits=$file_hits"',
	].join("\n");
	await step("Secret added outside: header reaches httpbin.org", async () => {
		const result = await run(cmd, 240);
		const output = result.stdout.trim();
		const fields = Object.fromEntries(output.split(/\s+/).map((pair) => pair.split("=")));
		record("Secret added outside: header reaches httpbin.org", verdict(fields.present === "1"), "", output.slice(0, 160));
		if (fields.present === "1") {
			const isAbsent = fields.env_hits === "0" && fields.pid1_env_hits === "0" && fields.file_hits === "0";
			record("Secret never inside: not in env, startup env or any file", verdict(isAbsent), "", output);
		}
	});
	await step("Secret not added over plain HTTP", async () => {
		const result = await run(`curl -sS --max-time 20 http://httpbin.org/headers | grep -ci '${INJECTION_HEADER}' || true`, 60);
		record("Secret not added over plain HTTP", verdict(result.stdout.trim() === "0"), `matches: ${result.stdout.trim()}`);
	});
}

async function checkOffMode() {
	await setMode("off");
	await checkRefused("off: curl example.com refused", "https://example.com/");
	await step("off: npm view refused", async () => {
		const result = await run("npm view is-number version --fetch-retries=0", 120);
		record("off: npm view refused", verdict(result.exitCode !== 0), `exit ${result.exitCode}`, result.stderr.trim().slice(-120));
	});
	await setMode("packages");
}

async function finish() {
	const { result: status } = await must("status", { method: "GET" });
	if (config.keep) {
		const stop = await must("stop", { timeoutMs: LONG_CALL_MS });
		record("Final stop (S0_KEEP=1, files kept in R2)", verdict(stop.result.stopped), stop.result.saved ? `${stop.result.saved.ms} ms save` : "");
	} else {
		const forget = await must("forget", { timeoutMs: LONG_CALL_MS });
		record("Teardown: computer stopped, archive deleted", "works", "", `backup ${forget.result.deletedBackupId ?? "none"}`);
	}
	return status;
}

// --- main run ------------------------------------------------------------------------------

async function main() {
	console.log(`S0 measurement, agent ${config.agentId}`);
	await checkAccessControl();
	await step("Worker reach", checkWorkerReach);
	await step("Cold start", checkColdStart);
	await step("Exec basics", checkExecBasics);
	for (const size of SIZES_MIB) {
		await step(`${size} MiB workspace`, () => checkSaveRestore(size));
	}
	await step("Remove test files", async () => {
		await run("rm -f /workspace/s0-*.bin", 60);
	});
	await step("Packages mode", checkPackagesMode);
	await step("Open mode", checkOpenMode);
	await step("Off mode", checkOffMode);
	let status = null;
	await step("Finish", async () => {
		status = await finish();
	});

	const history = status?.timings?.history ?? [];
	const report = [
		"# S0 results",
		"",
		`Run ${new Date().toISOString()}, agent \`${config.agentId}\`. Worker host and key are not recorded.`,
		"",
		"Sizes are MiB of random (incompressible) data, the worst case for the archive. \"measured\" rows have no pass/fail; \"(info)\" rows record behaviour for a later decision.",
		"",
		table(rows),
		"",
		"## Idle stop",
		"",
		"Not run in this pass: it needs a short idle limit, set only by redeploying. See README, \"Idle step\". Its results are appended below when run.",
		"",
		"## Events stored by the computer (last 20)",
		"",
		"```json",
		JSON.stringify(history, null, 2),
		"```",
		"",
	].join("\n");
	await writeFile(RESULTS_PATH, report);
	console.log(`\nWrote ${RESULTS_PATH}`);
	console.log(
		[
			"",
			"Idle step not run. To run it:",
			"  npx wrangler deploy --var IDLE_LIMIT_MS:120000",
			"  S0_URL=... S0_KEY=... node scripts/measure.mjs --idle",
			"  npx wrangler deploy                      # back to the 10-minute limit",
		].join("\n"),
	);
}

// --- idle step -----------------------------------------------------------------------------

async function idle() {
	console.log(`S0 idle step, agent ${config.agentId}`);
	const { result: before } = await must("status", { method: "GET" });
	if (before.idleLimitMs > IDLE_TEST_MAX_LIMIT_MS) {
		console.error(
			`The deployed idle limit is ${before.idleLimitMs} ms. Redeploy with a short limit first:\n  npx wrangler deploy --var IDLE_LIMIT_MS:120000`,
		);
		process.exit(1);
	}
	await step("Idle stop saves and restores", async () => {
		await must("start", { timeoutMs: LONG_CALL_MS });
		const written = await run("head -c 1M /dev/urandom > /workspace/idle.bin && sha256sum /workspace/idle.bin", 60);
		const hash = parseSha256(written.stdout).get("/workspace/idle.bin");
		const lastExecAt = Date.now();
		// The alarm runs once a minute, so the stop lands between the limit and limit + one check.
		const giveUpAt = lastExecAt + before.idleLimitMs + 3 * CHECK_INTERVAL_MS;
		let status = null;
		while (Date.now() < giveUpAt) {
			await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_MS));
			({ result: status } = await must("status", { method: "GET" }));
			if (!status.running) {
				break;
			}
		}
		if (status === null || status.running) {
			record("Idle stop", "does not work", "", `still running ${Math.round((Date.now() - lastExecAt) / 1000)} s after the last command`);
			return;
		}
		const stoppedAfterMs = Date.now() - lastExecAt;
		const events = status.timings.history.slice(-2).map((event) => `${event.kind}:${event.reason ?? ""}`);
		record("Idle stop after the limit", verdict(events.includes("stop:idle")), `seen stopped ${Math.round(stoppedAfterMs / 1000)} s after the last command`, `limit ${before.idleLimitMs / 1000} s, poll every ${IDLE_POLL_MS / 1000} s; last events ${events.join(", ")}`);
		record("Idle stop saved first", verdict(status.timings.lastSave?.reason === "idle"), status.timings.lastSave ? `${status.timings.lastSave.ms} ms` : "");
		const start = await must("start", { timeoutMs: LONG_CALL_MS });
		const check = await run("sha256sum /workspace/idle.bin", 60);
		const isSame = hash !== undefined && parseSha256(check.stdout).get("/workspace/idle.bin") === hash;
		record("File written before the idle stop is there after the next start", verdict(isSame), `start ${start.result.timing?.totalMs ?? "?"} ms`);
	});
	if (!config.keep) {
		await step("Teardown", async () => {
			await must("forget", { timeoutMs: LONG_CALL_MS });
		});
	}
	const section = ["", `## Idle stop (run ${new Date().toISOString()}, agent \`${config.agentId}\`)`, "", table(rows), ""].join("\n");
	await appendFile(RESULTS_PATH, section);
	console.log(`\nAppended the idle results to ${RESULTS_PATH}. Redeploy without --var to restore the 10-minute limit.`);
}

(config.idleOnly ? idle() : main()).catch((error) => {
	console.error(error instanceof Error ? error.stack : error);
	process.exit(1);
});
