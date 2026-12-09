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
  /** The kept bytes exactly as the stream gave them, for output that is not text (a file copied out). */
  keptBytes(): Uint8Array;
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function join(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const EMPTY_CAPTURE: StreamCapture = {
  done: Promise.resolve(null),
  cancel: () => Promise.resolve(),
  result: () => ({ text: "", bytes: 0, truncated: false }),
  keptBytes: () => new Uint8Array(0),
};

/**
 * Keeps the first `capBytes` of a stream and counts the rest. The whole stream is still read, because a process
 * blocks once its pipe fills, and `output()` would hold all of it in the Durable Object's memory
 * (containers/guides/execute-commands, "Stream large output").
 */
export function captureStream(
  stream: ReadableStream | null,
  capBytes: number,
  onChunk: ((chunk: Uint8Array) => void) | null = null,
): StreamCapture {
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
      onChunk?.(value);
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
    result: () => ({ text: new TextDecoder().decode(join(chunks, kept)), bytes: total, truncated: total > kept }),
    keptBytes: () => join(chunks, kept),
  };
}

/** What the output route answers: the text from `from`, where to ask from next, and whether the command has ended. */
export interface OutputRead {
  readonly text: string;
  readonly next: number;
  readonly done: boolean;
}

/**
 * A running command's output as it arrives, stdout and stderr together in arrival order, for the live terminal. Kept
 * in memory only, up to `capChars` UTF-16 units from the start; past that nothing more is kept, since the command's own
 * result carries the whole output once it ends. Offsets are UTF-16 units, the unit `next` counts in.
 */
export class LiveOutput {
  #text = "";
  #endedAt: number | null = null;
  readonly #decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

  constructor(private readonly capChars: number) {}

  get endedAt(): number | null {
    return this.#endedAt;
  }

  write(stream: "stdout" | "stderr", chunk: Uint8Array): void {
    if (this.#endedAt !== null) return;
    // stream: true keeps a character split across two chunks whole.
    this.#append(this.#decoders[stream].decode(chunk, { stream: true }));
  }

  end(now: number): void {
    if (this.#endedAt !== null) return;
    this.#append(this.#decoders.stdout.decode() + this.#decoders.stderr.decode());
    this.#endedAt = now;
  }

  read(from: number): OutputRead {
    const start = Math.min(Math.max(0, from), this.#text.length);
    return { text: this.#text.slice(start), next: this.#text.length, done: this.#endedAt !== null };
  }

  #append(text: string): void {
    const room = this.capChars - this.#text.length;
    if (room <= 0 || text === "") return;
    let part = text.slice(0, room);
    // Never half a surrogate pair at the cap: the reader could not store it.
    const last = part.charCodeAt(part.length - 1);
    if (part.length < text.length && last >= 0xd800 && last <= 0xdbff) part = part.slice(0, -1);
    this.#text += part;
  }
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
