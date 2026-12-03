import { captureStream } from "./output";

/**
 * Can this Worker (not the container) call the Playdeck API, by its custom domain and by its
 * workers.dev name? A Worker fetching another Worker on the same zone may get Cloudflare error
 * 1042 (workers/observability/errors); whatever comes back is the measurement.
 */
const REACH_URLS: readonly string[] = [
	"https://api.playdeck.co/health",
	"https://persona-api.tech-ff1.workers.dev/health",
];

const REACH_TIMEOUT_MS = 5_000;

// Enough of the body to hold a Cloudflare error page's first line, nothing more.
const BODY_PEEK_BYTES = 256;

// Matches the first line of a Cloudflare edge error body, "error code: 1042", capturing the
// number; a real 404 from the API has no such line.
const CLOUDFLARE_ERROR_PATTERN = /^error code: (\d+)/;

export interface ReachResult {
	readonly url: string;
	/** The HTTP status, or null when no response arrived. */
	readonly status: number | null;
	readonly ms: number;
	/** The Cloudflare edge error code from the body, such as 1042, when there is one. */
	readonly cloudflareError?: number;
	readonly error?: string;
}

function describe(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function probe(url: string): Promise<ReachResult> {
	const startedAt = Date.now();
	try {
		// The signal also bounds the body read below, so one probe never outlives the timeout.
		const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(REACH_TIMEOUT_MS) });
		const peek = captureStream(response.body, BODY_PEEK_BYTES);
		const bodyError = await peek.done;
		const ms = Date.now() - startedAt;
		const code = CLOUDFLARE_ERROR_PATTERN.exec(peek.result().text)?.[1];
		return {
			url,
			status: response.status,
			ms,
			...(code === undefined ? {} : { cloudflareError: Number(code) }),
			...(bodyError === null ? {} : { error: `body read failed: ${describe(bodyError)}` }),
		};
	} catch (error) {
		return { url, status: null, ms: Date.now() - startedAt, error: describe(error) };
	}
}

/** Probes every URL at once; never rejects, each failure is reported in its own result. */
export async function probeReach(): Promise<ReachResult[]> {
	return Promise.all(REACH_URLS.map(probe));
}
