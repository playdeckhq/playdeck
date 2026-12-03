import { DirectoryBackup, SandboxBackupError, type DirectoryBackupRecord } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import { DEFAULT_NETWORK_MODE, isNetworkMode, type NetworkMode } from "./outbound";
import { captureStream, settleWithin, type StreamCapture } from "./output";

const WORKSPACE_DIR = "/workspace";
const BACKUP_BINDING = "WORKSPACES";

// Numbers from Cloudflare's "Save a sandbox automatically" recipe. The inactivity timeout is
// longer than the check interval, so the instance lives between checks, and it still stops the
// instance (keeping the last save) if the checks ever stop.
const CHECK_INTERVAL_MS = 60_000;
const CHECKPOINT_INTERVAL_MS = 15 * 60_000;
const INACTIVITY_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_IDLE_LIMIT_MS = 10 * 60_000;
// Below one check interval an idle limit cannot be observed; the 6 h ceiling stops a typo from
// keeping a computer up all day.
const MIN_IDLE_LIMIT_MS = CHECK_INTERVAL_MS;
const MAX_IDLE_LIMIT_MS = 6 * 60 * 60_000;

// Plan 4.4: 1/2 vCPU, 4 GiB, 8 GB disk. restore() needs room for the old and the new copy of
// /workspace at once, so a 500 MB workspace needs well over 1 GB free.
const INSTANCE_TYPE = "standard-1";

// Plan 4.4: 120 s by default, 300 s at most.
export const DEFAULT_TIMEOUT_SEC = 120;
export const MAX_TIMEOUT_SEC = 300;
const KILL_AFTER_SEC = 5;
// timeout(1) ends the command and its process group; this backstop covers a process that left
// the group (setsid) and keeps the pipes open, which would otherwise hold the request forever.
const EXEC_DEADLINE_SLACK_MS = 30_000;
const STREAM_DRAIN_GRACE_MS = 2_000;
const OUTPUT_CAP_BYTES = 64 * 1024;
// Plan 4.4: two commands at once per computer.
const MAX_RUNNING_COMMANDS = 2;
const SIGKILL = 9;
// GNU timeout exits 124 after SIGTERM and 137 after the --kill-after SIGKILL
// (containers/guides/execute-commands, "Stop the processes a command starts").
const TIMEOUT_EXIT_CODES: ReadonlySet<number> = new Set([124, 137]);
const HISTORY_LIMIT = 20;

const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

// exec() passes only PATH from the container's startup environment. Node keeps its own CA list,
// so it needs NODE_EXTRA_CA_CERTS; pip and requests read their own bundle variables; curl and
// git use the system bundle that container/entrypoint.sh updated.
const EXEC_ENV: Readonly<Record<string, string>> = {
	HOME: "/root",
	LANG: "C.UTF-8",
	NODE_EXTRA_CA_CERTS: CA_PATH,
	SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
	REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
	PIP_CERT: SYSTEM_CA_BUNDLE,
	GIT_TERMINAL_PROMPT: "0",
};

// Waits up to 15 s for container/entrypoint.sh to finish, then prints whether it trusted the CA.
const READY_SCRIPT =
	'for _ in $(seq 1 150); do if [ -f /run/s0-ready ]; then exec cat /run/s0-ca; fi; sleep 0.1; done; echo "entrypoint did not finish" >&2; exit 1';

// Times (lastActivity, savedAt) decide how long ago; counters (commandCount, savedCommandCount)
// decide whether /workspace changed. The Workers clock moves only on I/O, so two timestamps can
// be equal across a real change, while a counter cannot.
const KEY = {
	mode: "mode",
	backup: "backup",
	lastActivity: "lastActivity",
	savedAt: "savedAt",
	commandCount: "commandCount",
	savedCommandCount: "savedCommandCount",
	timings: "timings",
	booting: "booting",
} as const;

export type CaStatus = "installed" | "missing";
export type SaveReason = "manual" | "idle" | "checkpoint" | "stop";
export type StopReason = "idle" | "stop" | "forget" | "start-failed" | "boot-interrupted";

export interface StartTiming {
	readonly at: number;
	/** From start() until a command ran and the entrypoint had finished. */
	readonly coldStartMs: number;
	readonly restoreMs: number | null;
	/** Size of the stored archive that was restored. */
	readonly restoreBytes: number | null;
	readonly ca: CaStatus;
	readonly totalMs: number;
}

export interface SaveTiming {
	readonly at: number;
	readonly ms: number;
	/** Size of the stored archive (tar + zstd). */
	readonly bytes: number;
	readonly reason: SaveReason;
	readonly backupId: string;
}

export type TimingEvent =
	| ({ readonly kind: "start" } & StartTiming)
	| ({ readonly kind: "save" } & SaveTiming)
	| { readonly kind: "stop"; readonly at: number; readonly reason: StopReason };

export interface Timings {
	readonly lastStart: StartTiming | null;
	readonly lastSave: SaveTiming | null;
	readonly history: readonly TimingEvent[];
}

export interface ExecRequest {
	readonly cmd: string;
	readonly timeoutSec: number;
}

export interface ExecResult {
	/** null when the backstop deadline passed before the process reported an exit. */
	readonly exitCode: number | null;
	readonly timeLimitHit: boolean;
	readonly deadlineExceeded: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly stdoutBytes: number;
	readonly stderrBytes: number;
	readonly stdoutTruncated: boolean;
	readonly stderrTruncated: boolean;
	readonly outputError: string | null;
	readonly durationMs: number;
}

export interface StartReport {
	readonly alreadyRunning: boolean;
	/** null when the computer was already running, or was found running after a restart. */
	readonly timing: StartTiming | null;
}

export interface StopReport {
	readonly stopped: boolean;
	readonly saved: SaveTiming | null;
}

export interface ModeReport {
	readonly mode: NetworkMode;
	/** false when the computer is not running; the mode then applies at the next start. */
	readonly appliedNow: boolean;
}

export interface ForgetReport {
	readonly deletedBackupId: string | null;
}

export interface StatusReport {
	readonly running: boolean;
	readonly ready: boolean;
	readonly mode: NetworkMode;
	readonly runningCommands: number;
	readonly idleLimitMs: number;
	readonly lastActivity: number | null;
	readonly savedAt: number | null;
	/** A command ran after the last save or restore. */
	readonly hasUnsavedCommands: boolean;
	readonly backup: { readonly id: string; readonly size: number; readonly sha256: string } | null;
	readonly timings: Timings;
}

export type Outcome<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly status: 409 | 429; readonly error: string };

const EMPTY_TIMINGS: Timings = { lastStart: null, lastSave: null, history: [] };

function ok<T>(value: T): Outcome<T> {
	return { ok: true, value };
}

function conflict<T>(error: string): Outcome<T> {
	return { ok: false, status: 409, error };
}

export function describeError(error: unknown): string {
	if (SandboxBackupError.is(error)) {
		return `SandboxBackupError ${error.code} (${error.operation} ${error.path}): ${error.detail}`;
	}
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function parseIdleLimit(raw: string | undefined): number {
	if (raw === undefined || raw === "") {
		return DEFAULT_IDLE_LIMIT_MS;
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < MIN_IDLE_LIMIT_MS || value > MAX_IDLE_LIMIT_MS) {
		throw new Error(
			`IDLE_LIMIT_MS must be an integer from ${MIN_IDLE_LIMIT_MS} to ${MAX_IDLE_LIMIT_MS}, got "${raw}"`,
		);
	}
	return value;
}

function decodeText(buffer: ArrayBuffer): string {
	return new TextDecoder().decode(buffer).trim();
}

/**
 * One Linux computer per agent. The Durable Object owns the container's whole life: start,
 * commands, network policy, idle stop, and the /workspace backup in R2.
 *
 * State transitions: stopped -> booting (setup in flight) -> ready -> stopping -> stopped.
 * A save may run only while ready and no command runs; a command waits for a running save.
 */
export class AgentComputer extends DurableObject<Env> {
	private readonly container: Container;
	private readonly backups: DirectoryBackup;
	private readonly idleLimitMs: number;

	/** Requests holding the computer up: commands and starts. Memory only (recipe: a request in progress keeps the object in memory). */
	private busy = 0;
	private runningCommands = 0;
	/** Counts start and exec requests, so the idle alarm can tell whether one arrived during its save. */
	private requestCount = 0;

	private setup: Promise<StartTiming | null> | null = null;
	private setupInFlight = false;
	private saveRun: Promise<SaveTiming> | null = null;
	private saveSettled: Promise<void> | null = null;
	private stopRun: Promise<StopReport> | null = null;
	private stopSettled: Promise<void> | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const container = ctx.container;
		if (!container) {
			throw new Error("No container is configured for AgentComputer");
		}
		this.container = container;
		this.idleLimitMs = parseIdleLimit(env.IDLE_LIMIT_MS);
		// One prefix per object keeps an agent's archives together for inspection and teardown.
		// Isolation does not depend on it: restore() reads only the record this object stored.
		this.backups = new DirectoryBackup(container, ctx.exports.DirectoryBackupGateway, {
			binding: BACKUP_BINDING,
			prefix: `workspaces/${ctx.id.toString()}/`,
		});

		if (container.running) {
			this.setup = Promise.resolve(null);
			void ctx.blockConcurrencyWhile(() => this.recoverAfterRestart());
		}
	}

	// ---- RPC methods (called by the Worker) ----

	async start(): Promise<Outcome<StartReport>> {
		const wasReady = this.isReady();
		this.requestCount++;
		this.busy++;
		try {
			const timing = await this.ensureRunning();
			// Asking for the computer counts as activity for the idle clock, not as a change to save.
			await this.ctx.storage.put(KEY.lastActivity, Date.now());
			return ok({ alreadyRunning: wasReady, timing: wasReady ? null : timing });
		} finally {
			this.busy--;
		}
	}

	async exec(request: ExecRequest): Promise<Outcome<ExecResult>> {
		if (this.runningCommands >= MAX_RUNNING_COMMANDS) {
			return { ok: false, status: 429, error: `${MAX_RUNNING_COMMANDS} commands are already running` };
		}
		this.runningCommands++;
		this.requestCount++;
		this.busy++;
		try {
			await this.ensureRunning();
			// A command must not write into /workspace while DirectoryBackup reads it.
			if (this.saveSettled !== null) {
				await this.saveSettled;
			}
			await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
			// Counted before it runs: if this object dies mid-command, its writes still count as unsaved.
			const commandCount = await this.readNumber(KEY.commandCount);
			await this.ctx.storage.put({ [KEY.lastActivity]: Date.now(), [KEY.commandCount]: commandCount + 1 });
			return ok(await this.runCommand(request));
		} finally {
			this.runningCommands--;
			this.busy--;
			await this.ctx.storage.put(KEY.lastActivity, Date.now());
		}
	}

	async save(): Promise<Outcome<SaveTiming>> {
		if (!this.isReady()) {
			return conflict("the computer is not running");
		}
		if (this.busy > 0) {
			return conflict("a command is running; saving now could store half-written files");
		}
		return ok(await this.saveWorkspace("manual"));
	}

	async stop(): Promise<Outcome<StopReport>> {
		if (this.stopRun !== null) {
			return ok(await this.stopRun);
		}
		if (this.busy > 0) {
			return conflict("a command is running");
		}
		if (!this.container.running) {
			return ok({ stopped: false, saved: null });
		}
		return ok(
			await this.exclusiveStop(async () => {
				if (this.saveSettled !== null) {
					await this.saveSettled;
				}
				const isSaveable = !(await this.isBootUnfinished()) && (await this.hasUnsavedCommands());
				const saved = isSaveable ? await this.saveWorkspace("stop") : null;
				await this.destroyContainer("stop");
				return { stopped: true, saved };
			}),
		);
	}

	async setMode(mode: NetworkMode): Promise<ModeReport> {
		await this.ctx.storage.put(KEY.mode, mode);
		// A boot in flight may have registered the previous mode; re-register once it is done.
		if (this.setupInFlight && this.setup !== null) {
			await Promise.allSettled([this.setup]);
		}
		if (!this.container.running || this.stopRun !== null) {
			return { mode, appliedNow: false };
		}
		// Re-read so concurrent mode changes converge on the stored value.
		const current = await this.readMode();
		await this.registerOutbound(current);
		return { mode: current, appliedNow: true };
	}

	async status(): Promise<StatusReport> {
		const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
		return {
			running: this.container.running,
			ready: this.isReady(),
			mode: await this.readMode(),
			runningCommands: this.runningCommands,
			idleLimitMs: this.idleLimitMs,
			lastActivity: (await this.ctx.storage.get<number>(KEY.lastActivity)) ?? null,
			savedAt: (await this.ctx.storage.get<number>(KEY.savedAt)) ?? null,
			hasUnsavedCommands: await this.hasUnsavedCommands(),
			backup: record === undefined ? null : { id: record.id, size: record.size, sha256: record.sha256 },
			timings: await this.readTimings(),
		};
	}

	/** Teardown: stops without saving, deletes the backup object and every stored key. */
	async forget(): Promise<Outcome<ForgetReport>> {
		if (this.busy > 0) {
			return conflict("a command is running");
		}
		if (this.stopRun !== null) {
			await this.stopSettled;
		}
		if (this.container.running) {
			await this.exclusiveStop(async () => {
				if (this.saveSettled !== null) {
					await this.saveSettled;
				}
				await this.destroyContainer("forget");
				return { stopped: true, saved: null };
			});
		}
		const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
		if (record !== undefined) {
			await this.backups.delete(record);
		}
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		return ok({ deletedBackupId: record?.id ?? null });
	}

	// ---- Idle stop and checkpoints ("Save a sandbox automatically", adapted to DirectoryBackup) ----

	override async alarm(): Promise<void> {
		if (!this.container.running) {
			return;
		}
		if (this.setup === null) {
			// A running container this instance never prepared (an attach or a failed start's
			// cleanup went wrong): discard it if its restore never finished, otherwise adopt it.
			if (await this.discardIfBootUnfinished()) {
				return;
			}
			await this.ensureRunning();
		}
		if (!this.isReady() || this.saveRun !== null) {
			await this.scheduleNextCheck();
			return;
		}
		const now = Date.now();
		const requestsBefore = this.requestCount;
		const lastActivity = await this.readNumber(KEY.lastActivity);
		const savedAt = await this.readNumber(KEY.savedAt);
		const isQuiet = this.busy === 0;
		const isIdle = isQuiet && now - lastActivity > this.idleLimitMs;
		// A clean /workspace still matches its archive, so an idle stop skips re-uploading it.
		const isDirty = await this.hasUnsavedCommands();
		const needsCheckpoint = isQuiet && isDirty && now - savedAt > CHECKPOINT_INTERVAL_MS;

		if ((isIdle && isDirty) || needsCheckpoint) {
			const reason: SaveReason = isIdle ? "idle" : "checkpoint";
			try {
				await this.saveWorkspace(reason);
			} catch (error) {
				// Keep the instance and try again at the next check (recipe).
				console.error(JSON.stringify({ event: "s0_save_failed", reason, error: describeError(error) }));
				await this.scheduleNextCheck();
				return;
			}
		}

		if (isIdle) {
			// No await between this check and exclusiveStop(): a request arriving later waits for the stop.
			if (this.busy === 0 && this.stopRun === null && this.requestCount === requestsBefore) {
				await this.exclusiveStop(async () => {
					await this.destroyContainer("idle");
					return { stopped: true, saved: null };
				});
				return;
			}
		}
		await this.scheduleNextCheck();
	}

	// ---- Lifecycle ----

	private isReady(): boolean {
		return this.setup !== null && !this.setupInFlight && this.stopRun === null && this.container.running;
	}

	private async ensureRunning(): Promise<StartTiming | null> {
		if (this.stopSettled !== null) {
			await this.stopSettled;
		}
		if (this.setup === null || (!this.setupInFlight && !this.container.running)) {
			this.setup = this.trackSetup(this.prepareContainer());
		}
		return this.setup;
	}

	private async prepareContainer(): Promise<StartTiming | null> {
		if (this.container.running && !(await this.discardIfBootUnfinished())) {
			await this.attachToRunningContainer();
			return null;
		}
		return this.bootContainer();
	}

	private trackSetup(run: Promise<StartTiming | null>): Promise<StartTiming | null> {
		this.setupInFlight = true;
		const tracked: Promise<StartTiming | null> = run.then(
			(timing) => {
				this.setupInFlight = false;
				return timing;
			},
			(error: unknown) => {
				this.setupInFlight = false;
				if (this.setup === tracked) {
					this.setup = null;
				}
				throw error;
			},
		);
		return tracked;
	}

	private async recoverAfterRestart(): Promise<void> {
		if (await this.discardIfBootUnfinished()) {
			this.setup = null;
			return;
		}
		await this.attachToRunningContainer();
	}

	/** `booting` is set before start() and cleared only after a restore finished or the container is gone. */
	private async isBootUnfinished(): Promise<boolean> {
		return (await this.ctx.storage.get<boolean>(KEY.booting)) === true;
	}

	/**
	 * Destroys a running container whose restore never finished (its object died mid-boot, or a
	 * failed start could not destroy it). Its /workspace may be empty, and adopting it would let
	 * the next save replace the only good archive. Returns whether it destroyed one.
	 */
	private async discardIfBootUnfinished(): Promise<boolean> {
		if (!(await this.isBootUnfinished())) {
			return false;
		}
		await this.destroyContainer("boot-interrupted");
		return true;
	}

	/** Intercept handlers and the inactivity timeout belong to the object instance, not the container. */
	private async attachToRunningContainer(): Promise<void> {
		await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		// Backup route before the catch-all (sandbox/reference/directory-backups, intercept()).
		await this.backups.intercept();
		await this.registerOutbound(await this.readMode());
		await this.ensureAlarm();
	}

	private async bootContainer(): Promise<StartTiming> {
		const container = this.container;
		const image = container.images.base;
		if (image === undefined) {
			throw new Error("wrangler.jsonc has no containers[0].images.base");
		}
		const mode = await this.readMode();
		// The CA file the entrypoint trusts exists only if an HTTPS intercept is registered
		// before start() (containers/configuration/outbound-traffic, "HTTPS traffic").
		await container.interceptOutboundHttps("*", this.outboundHandler(mode));
		await this.ctx.storage.put(KEY.booting, true);

		const startedAt = Date.now();
		try {
			container.start({ image, instance: INSTANCE_TYPE, enableInternet: false });
			await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
			// The backup route must precede the HTTP catch-all, or the catch-all receives the
			// backup traffic and every backup fails with BACKUP_TRANSFER.
			await this.backups.intercept();
			await container.interceptAllOutboundHttp(this.outboundHandler(mode));
			const ca = await this.waitUntilReady();
			const readyAt = Date.now();
			const restored = await this.restoreWorkspace();
			const finishedAt = Date.now();
			// /workspace now matches the archive (or is the image's empty one when there is none).
			await this.ctx.storage.put({
				[KEY.lastActivity]: finishedAt,
				[KEY.savedAt]: finishedAt,
				[KEY.savedCommandCount]: await this.readNumber(KEY.commandCount),
				[KEY.booting]: false,
			});
			await this.ensureAlarm();
			const timing: StartTiming = {
				at: startedAt,
				coldStartMs: readyAt - startedAt,
				restoreMs: restored?.ms ?? null,
				restoreBytes: restored?.bytes ?? null,
				ca,
				totalMs: finishedAt - startedAt,
			};
			await this.recordEvent({ kind: "start", ...timing });
			return timing;
		} catch (error) {
			// A running container with an empty or unready /workspace must not survive: the next
			// save would replace the only good archive with it.
			await this.destroyAfterFailedStart(error);
			throw new Error(`starting the computer failed: ${describeError(error)}`, { cause: error });
		}
	}

	private async destroyAfterFailedStart(cause: unknown): Promise<void> {
		try {
			await this.destroyContainer("start-failed");
		} catch (destroyError) {
			// `booting` stays set, so no save can run and the container is discarded when found.
			console.error(
				JSON.stringify({
					event: "s0_destroy_after_failed_start_failed",
					startError: describeError(cause),
					destroyError: describeError(destroyError),
				}),
			);
		}
	}

	private async waitUntilReady(): Promise<CaStatus> {
		const process = await this.container.exec(["sh", "-c", READY_SCRIPT]);
		const output = await process.output();
		if (output.exitCode !== 0) {
			throw new Error(`readiness check exited ${output.exitCode}: ${decodeText(output.stderr)}`);
		}
		return decodeText(output.stdout) === "installed" ? "installed" : "missing";
	}

	private async restoreWorkspace(): Promise<{ ms: number; bytes: number } | null> {
		const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
		if (record === undefined) {
			return null;
		}
		const startedAt = Date.now();
		await this.backups.restore(record);
		return { ms: Date.now() - startedAt, bytes: record.size };
	}

	private exclusiveStop(work: () => Promise<StopReport>): Promise<StopReport> {
		const run = work();
		this.stopRun = run;
		this.stopSettled = Promise.allSettled([run]).then(() => undefined);
		return run.finally(() => {
			if (this.stopRun === run) {
				this.stopRun = null;
				this.stopSettled = null;
			}
		});
	}

	private async destroyContainer(reason: StopReason): Promise<void> {
		if (this.container.running) {
			await this.container.destroy(reason);
		}
		// this.setup stays: it may be the boot that called this, and ensureRunning() prepares
		// again whenever the container is not running.
		// Only now, with the container gone, can an unfinished boot no longer be saved by mistake.
		await this.ctx.storage.put(KEY.booting, false);
		await this.ctx.storage.deleteAlarm();
		await this.recordEvent({ kind: "stop", at: Date.now(), reason });
	}

	private async ensureAlarm(): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL_MS);
		}
	}

	private async scheduleNextCheck(): Promise<void> {
		await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL_MS);
	}

	// ---- Network ----

	private outboundHandler(mode: NetworkMode): Fetcher {
		return this.ctx.exports.Outbound({ props: { mode } });
	}

	/** Re-registering an existing target replaces its handler; a hostname route registered earlier keeps precedence. */
	private async registerOutbound(mode: NetworkMode): Promise<void> {
		const handler = this.outboundHandler(mode);
		await this.container.interceptAllOutboundHttp(handler);
		await this.container.interceptOutboundHttps("*", handler);
	}

	private async readMode(): Promise<NetworkMode> {
		const stored = await this.ctx.storage.get<unknown>(KEY.mode);
		return isNetworkMode(stored) ? stored : DEFAULT_NETWORK_MODE;
	}

	// ---- Saving ----

	/** Joins a save already in flight instead of starting a second one. */
	private saveWorkspace(reason: SaveReason): Promise<SaveTiming> {
		if (this.saveRun !== null) {
			return this.saveRun;
		}
		const run = this.performSave(reason);
		this.saveRun = run;
		this.saveSettled = Promise.allSettled([run]).then(() => undefined);
		return run.finally(() => {
			if (this.saveRun === run) {
				this.saveRun = null;
				this.saveSettled = null;
			}
		});
	}

	private async performSave(reason: SaveReason): Promise<SaveTiming> {
		// The one check every save path passes: an unrestored /workspace must never replace the archive.
		if (await this.isBootUnfinished()) {
			throw new Error("refusing to save: /workspace was never restored in this container");
		}
		const previous = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
		// No command runs during a save, so the archive holds every command counted so far.
		const commandCount = await this.readNumber(KEY.commandCount);
		const startedAt = Date.now();
		const record = await this.backups.backup({ dir: WORKSPACE_DIR, name: reason });
		const timing: SaveTiming = {
			at: startedAt,
			ms: Date.now() - startedAt,
			bytes: record.size,
			reason,
			backupId: record.id,
		};
		// Recipe: savedAt marks when the save began.
		await this.ctx.storage.put({
			[KEY.backup]: record,
			[KEY.savedAt]: startedAt,
			[KEY.savedCommandCount]: commandCount,
		});
		await this.recordEvent({ kind: "save", ...timing });
		if (previous !== undefined && previous.id !== record.id) {
			await this.deleteSupersededBackup(previous);
		}
		return timing;
	}

	private async deleteSupersededBackup(previous: DirectoryBackupRecord): Promise<void> {
		try {
			await this.backups.delete(previous);
		} catch (error) {
			// The new record is already stored; a leftover object costs storage, not correctness.
			console.error(
				JSON.stringify({
					event: "s0_old_backup_delete_failed",
					backupId: previous.id,
					error: describeError(error),
				}),
			);
		}
	}

	private async hasUnsavedCommands(): Promise<boolean> {
		return (await this.readNumber(KEY.commandCount)) > (await this.readNumber(KEY.savedCommandCount));
	}

	// ---- Commands ----

	private async runCommand({ cmd, timeoutSec }: ExecRequest): Promise<ExecResult> {
		// timeoutSec is spliced into the shell script below, so only a plain integer may pass.
		if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) {
			throw new RangeError(`timeoutSec must be an integer from 1 to ${MAX_TIMEOUT_SEC}`);
		}
		const startedAt = Date.now();
		// The command travels as "$1", never spliced into the script, so no quoting can break out.
		const argv = [
			"bash",
			"-lc",
			`timeout --kill-after=${KILL_AFTER_SEC} ${timeoutSec} bash -lc "$1"`,
			"s0-exec",
			cmd,
		];
		let process: ExecProcess;
		try {
			process = await this.container.exec(argv, { cwd: WORKSPACE_DIR, env: EXEC_ENV });
		} catch (error) {
			// The command may or may not have started (containers/api, "Error handling and retry safety").
			throw new Error(`exec could not confirm launch: ${describeError(error)}`, { cause: error });
		}
		const stdout = captureStream(process.stdout, OUTPUT_CAP_BYTES);
		const stderr = captureStream(process.stderr, OUTPUT_CAP_BYTES);

		const deadlineMs = (timeoutSec + KILL_AFTER_SEC) * 1000 + EXEC_DEADLINE_SLACK_MS;
		const exit = await settleWithin(process.exitCode, deadlineMs);
		if (exit.timedOut) {
			process.kill(SIGKILL);
		}
		const drained = await settleWithin(Promise.all([stdout.done, stderr.done]), STREAM_DRAIN_GRACE_MS);
		let outputError: string | null = null;
		if (drained.timedOut) {
			outputError = "output streams stayed open after the command ended; a background process may still hold them";
			await this.cancelCaptures([stdout, stderr]);
		} else {
			const streamError = drained.value.find((error) => error !== null) ?? null;
			outputError = streamError === null ? null : describeError(streamError);
		}

		const exitCode = exit.timedOut ? null : exit.value;
		const out = stdout.result();
		const err = stderr.result();
		return {
			exitCode,
			timeLimitHit: exitCode !== null && TIMEOUT_EXIT_CODES.has(exitCode),
			deadlineExceeded: exit.timedOut,
			stdout: out.text,
			stderr: err.text,
			stdoutBytes: out.bytes,
			stderrBytes: err.bytes,
			stdoutTruncated: out.truncated,
			stderrTruncated: err.truncated,
			outputError,
			durationMs: Date.now() - startedAt,
		};
	}

	private async cancelCaptures(captures: readonly StreamCapture[]): Promise<void> {
		const results = await Promise.allSettled(captures.map((capture) => capture.cancel("s0 drain deadline")));
		for (const result of results) {
			if (result.status === "rejected") {
				console.error(
					JSON.stringify({ event: "s0_output_cancel_failed", error: describeError(result.reason) }),
				);
			}
		}
	}

	// ---- Stored numbers and timings ----

	private async readNumber(key: string): Promise<number> {
		return (await this.ctx.storage.get<number>(key)) ?? 0;
	}

	private async readTimings(): Promise<Timings> {
		return (await this.ctx.storage.get<Timings>(KEY.timings)) ?? EMPTY_TIMINGS;
	}

	private async recordEvent(event: TimingEvent): Promise<void> {
		const timings = await this.readTimings();
		const next: Timings = {
			lastStart: event.kind === "start" ? startTimingOf(event) : timings.lastStart,
			lastSave: event.kind === "save" ? saveTimingOf(event) : timings.lastSave,
			history: [...timings.history, event].slice(-HISTORY_LIMIT),
		};
		await this.ctx.storage.put(KEY.timings, next);
	}
}

function startTimingOf({ kind: _kind, ...timing }: Extract<TimingEvent, { kind: "start" }>): StartTiming {
	return timing;
}

function saveTimingOf({ kind: _kind, ...timing }: Extract<TimingEvent, { kind: "save" }>): SaveTiming {
	return timing;
}
