// Settings come from the environment (see .env.example). Shared by the gateway and its two command-line tools.

export function setting(name: string, fallback?: string): string {
    const value = process.env[name]?.trim();
    if (value !== undefined && value !== '') return value;
    if (fallback !== undefined) return fallback;
    throw new Error(`${name} is not set`);
}

export function optionalSetting(name: string): string | undefined {
    const value = process.env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
}

export function wholeNumber(name: string, fallback: number): number {
    const value = Number(setting(name, String(fallback)));
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a whole number above zero`);
    return value;
}

export const receiptsFile = (): string => setting('GATEWAY_RECEIPTS', 'gate-receipts.jsonl');

// Matches the file ending ".jsonl" at the end of a path.
const JSONL_ENDING = /\.jsonl$/;

/** Anchors sit beside the receipts unless told otherwise: the two files are read together. */
export const anchorsFile = (): string => setting('GATEWAY_ANCHORS', `${receiptsFile().replace(JSONL_ENDING, '')}-anchors.jsonl`);

/**
 * A wallet export named by a setting: the path of the file, or on a host with no disk to put a file on, the
 * export's own text. The text is JSON and a path never starts with a brace, so the two are told apart by that.
 */
export async function walletExport(value: string): Promise<string> {
    if (value.trimStart().startsWith('{')) return value;
    const { readFile } = await import('node:fs/promises');
    return readFile(value, 'utf8');
}
