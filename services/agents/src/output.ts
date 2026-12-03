/** Reading a command's output without holding all of it. Ported from services/agents-s0/src/output.ts. */

export interface CapturedOutput {
  readonly text: string;
  /** Every byte the stream produced, including the ones past the cap. */
  readonly bytes: number;
  readonly truncated: boolean;
}

export interface StreamCapture {
  /** Settles when the stream ends: null on a clean end, the error otherwise. Never rejects. */
  readonly done: Promise<Error | null>;
  cancel(reason: string): Promise<void>;
  result(): CapturedOutput;
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function decode(chunks: readonly Uint8Array[], length: number): string {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const EMPTY_CAPTURE: StreamCapture = {
  done: Promise.resolve(null),
  cancel: () => Promise.resolve(),
  result: () => ({ text: "", bytes: 0, truncated: false }),
};

/**
 * Keeps the first `capBytes` of a stream and counts the rest. The whole stream is still read, because a process
 * blocks once its pipe fills, and `output()` would hold all of it in the Durable Object's memory
 * (containers/guides/execute-commands, "Stream large output").
 */
export function captureStream(stream: ReadableStream | null, capBytes: number): StreamCapture {
  if (stream === null) return EMPTY_CAPTURE;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;

  const pump = async (): Promise<void> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (!(value instanceof Uint8Array)) throw new TypeError("command output stream yielded a non-byte chunk");
      total += value.byteLength;
      const room = capBytes - kept;
      if (room > 0) {
        // slice, not subarray, so a large chunk's buffer is not kept alive for a few bytes.
        const part = value.byteLength <= room ? value : value.slice(0, room);
        chunks.push(part);
        kept += part.byteLength;
      }
    }
  };

  return {
    done: pump().then(
      () => null,
      (error: unknown) => toError(error),
    ),
    cancel: (reason) => reader.cancel(reason),
    result: () => ({ text: decode(chunks, kept), bytes: total, truncated: total > kept }),
  };
}

export type Settled<T> = { readonly timedOut: false; readonly value: T } | { readonly timedOut: true };

/** Waits for `promise` at most `ms`. A rejection inside the window rejects; a late one is ignored. */
export async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expiry = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  try {
    return await Promise.race([promise.then((value): Settled<T> => ({ timedOut: false, value })), expiry]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
