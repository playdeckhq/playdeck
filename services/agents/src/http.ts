const SAFE_HEADERS = { "X-Content-Type-Options": "nosniff" } as const;

export function json(status: number, body: unknown, cacheControl = "no-store", extra: HeadersInit = {}): Response {
  const headers = new Headers(extra);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", cacheControl);
  for (const [name, value] of Object.entries(SAFE_HEADERS)) headers.set(name, value);
  return new Response(JSON.stringify(body), { status, headers });
}

/** A refusal names a short code and nothing about the internals behind it. */
export function refuse(status: number, error: string, details: Readonly<Record<string, unknown>> = {}, headers: HeadersInit = {}): Response {
  return json(status, { ...details, error }, "no-store", headers);
}

/** Anything outside the route table, and any public name we will not talk about: an empty 404. */
export function notFound(): Response {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store", ...SAFE_HEADERS } });
}

/* Internal requests carry a handful of short fields; anything near this size is not one of ours. */
const MAX_BODY_BYTES = 16 * 1024;

export type JsonObject = { readonly ok: true; readonly value: object } | { readonly ok: false; readonly response: Response };

/** `maxBytes` is raised only by a route whose field is large by nature (a command for the computer). */
export async function readJsonObject(request: Request, maxBytes: number = MAX_BODY_BYTES): Promise<JsonObject> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBytes) return { ok: false, response: refuse(413, "body_too_large") };
  const text = await request.text();
  if (text.length > maxBytes) return { ok: false, response: refuse(413, "body_too_large") };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Not logged and not passed on: a parse error's message quotes the body, and internal bodies are never logged.
    return { ok: false, response: refuse(400, "invalid_json") };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, response: refuse(400, "invalid_json") };
  }
  return { ok: true, value };
}

/** One field of a parsed body. Own properties only, so `constructor` or `__proto__` never read through the prototype. */
export function field(body: object, key: string): unknown {
  return Object.hasOwn(body, key) ? Reflect.get(body, key) : undefined;
}
