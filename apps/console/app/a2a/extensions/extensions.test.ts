// Run with: npx tsx --test app/a2a/extensions/extensions.test.ts (the site has no test runner of its own).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { EXTENSIONS, extensionPath, extensionUri } from './extensions';

const REPO = path.join(__dirname, '../../../../..');
const HERE = __dirname;

// Matches a quoted address of one of Playdeck's own A2A extensions, wherever the code names one.
const EXTENSION_URI = /["'](https:\/\/www\.playdeck\.co\/a2a\/extensions\/[^"']+)["']/g;

function urisIn(file: string): string[] {
    return [...readFileSync(path.join(REPO, file), 'utf8').matchAll(EXTENSION_URI)].map((match) => match[1] ?? '');
}

test('every extension URI the code puts on a card or a message has a page here, and nothing more', () => {
    const inCode = new Set([
        ...urisIn('services/api/agent/a2a/card.py'),
        ...urisIn('services/api/agent/a2a_open.py'),
        ...urisIn('packages/agent/src/a2a.ts'),
    ]);
    assert.deepEqual([...inCode].sort(), EXTENSIONS.map((extension) => extensionUri(extension.slug)).sort());
});

test('each page sits at the path its URI names', () => {
    for (const extension of EXTENSIONS) {
        assert.equal(extensionUri(extension.slug), `https://www.playdeck.co${extensionPath(extension.slug)}`);
        assert.ok(existsSync(path.join(HERE, extension.slug, 'v1', 'page.tsx')), `no page for ${extension.slug}`);
    }
});

test('the examples are JSON and name the extension they show', () => {
    for (const extension of EXTENSIONS) {
        const example: unknown = JSON.parse(extension.example);
        const metadata = typeof example === 'object' && example !== null && 'metadata' in example ? example.metadata : undefined;
        assert.ok(typeof metadata === 'object' && metadata !== null, `${extension.slug}: no metadata`);
        const key = extension.slug === 'x-playdeck-auth' ? 'x-playdeck-auth' : extensionUri(extension.slug);
        assert.ok(key in metadata, `${extension.slug}: the example does not carry ${key}`);
    }
});
