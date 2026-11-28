// A stand-in for "someone else's agent" behind a Playdeck gate URL (Settings, Gates): it answers only requests
// that carry the gate's secret, so anything that did not come through the gate is turned away. Used for the demo
// and for checking a gate end to end; it holds no data and calls nothing.

const SECRET_HEADER = 'Playdeck-Gate-Secret';

// Compares in time that does not depend on where the strings first differ, so the secret cannot be guessed
// one character at a time from response times.
function sameSecret(given, expected) {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}

function json(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export default {
  async fetch(request, env) {
    const given = request.headers.get(SECRET_HEADER) ?? '';
    if (!env.GATE_SECRET || !sameSecret(given, env.GATE_SECRET)) {
      return json({ error: 'This agent answers only through its gate.' }, 403);
    }
    // The gate names who it let through in its own playdeck-gate-* headers; callers cannot set those.
    const letThrough = {};
    for (const [name, value] of request.headers) {
      if (name.startsWith('playdeck-gate-') && name !== 'playdeck-gate-secret') letThrough[name] = value;
    }
    return json({ answer: 'Research note: the agent behind this gate answered.', letThrough }, 200);
  },
};
