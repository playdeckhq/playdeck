/**
 * The settings a container is started with, picked out of the Worker's own environment by name. Plain settings
 * come from `vars` in the Worker's configuration and secrets from `wrangler secret put`; the container sees
 * neither difference nor anything else that the Worker holds (its bindings, for one). A setting left empty is
 * left out, so the program inside falls back to its own default as it would on a server.
 */
export function settings(env: object, names: readonly string[]): Record<string, string> {
    const picked: Record<string, string> = {};
    for (const name of names) {
        const value: unknown = (env as Record<string, unknown>)[name];
        if (typeof value === 'string' && value.trim() !== '') picked[name] = value;
    }
    return picked;
}

/**
 * A fingerprint of a container's settings: SHA-256 over the sorted names and values, as hex. It stands in for the
 * settings where they are compared or kept, so no secret is ever stored a second time.
 */
export async function settingsFingerprint(values: Record<string, string>): Promise<string> {
    const sorted = Object.keys(values)
        .sort()
        .map((name) => [name, values[name]]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sorted)));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
