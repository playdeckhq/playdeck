// Writes the static pictures the site uses: portraits for the example people and logos for the apps a persona
// connects to. Run it with `pnpm --filter @playdeck/console assets` after changing either list below.
//
// Sources and licences:
//   portraits  "Notionists" by Zoish, CC0 1.0, drawn by DiceBear from a seed
//   app logos  "SVG Logos" by Gil Barbara, CC0 1.0. The marks themselves remain trademarks of their owners.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAvatar } from '@dicebear/core';
import * as notionists from '@dicebear/notionists';

const require = createRequire(import.meta.url);
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// The seed picks the drawing. Each one was chosen by eye to suit the example person's name.
const PEOPLE = [
    { file: 'ava', seed: 'p17', tint: 'dfe6ff' },
    { file: 'emma', seed: 'p57', tint: 'ffe3d4' },
    { file: 'clara', seed: 'p40', tint: 'd8f1e3' },
    { file: 'noah', seed: 'p24', tint: 'fde8c4' },
    { file: 'tomas', seed: 'p45', tint: 'e8dcf8' },
    { file: 'lena', seed: 'p33', tint: 'ffdde5' },
    { file: 'sofia', seed: 'p18', tint: 'd5edf7' },
    { file: 'oliver', seed: 'p21', tint: 'e6ecce' },
    { file: 'mia', seed: 'p29', tint: 'f5dff0' },
    { file: 'lucas', seed: 'p46', tint: 'dde6ee' },
    { file: 'jonas', seed: 'p22', tint: 'f2e2d2' },
];

// Only apps the product has a connector for, or lists as a planned first connection.
const APPS = [
    { file: 'gmail', icon: 'google-gmail' },
    { file: 'calendar', icon: 'google-calendar' },
    { file: 'drive', icon: 'google-drive' },
    { file: 'linkedin', icon: 'linkedin-icon' },
    { file: 'telegram', icon: 'telegram' },
    { file: 'github', icon: 'github-icon' },
    { file: 'notion', icon: 'notion-icon' },
    { file: 'x', icon: 'x' },
];

function writePeople() {
    const dir = join(publicDir, 'people');
    mkdirSync(dir, { recursive: true });
    for (const person of PEOPLE) {
        const svg = createAvatar(notionists, { seed: person.seed, backgroundColor: [person.tint] }).toString();
        writeFileSync(join(dir, `${person.file}.svg`), svg);
    }
    return PEOPLE.length;
}

function writeApps() {
    const dir = join(publicDir, 'apps');
    mkdirSync(dir, { recursive: true });
    const set = JSON.parse(readFileSync(require.resolve('@iconify-json/logos/icons.json'), 'utf8'));
    for (const app of APPS) {
        const icon = set.icons[app.icon];
        if (icon === undefined) throw new Error(`The logo set has no icon named "${app.icon}"`);
        const width = icon.width ?? set.width;
        const height = icon.height ?? set.height;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${icon.body}</svg>\n`;
        writeFileSync(join(dir, `${app.file}.svg`), svg);
    }
    return APPS.length;
}

console.log(`wrote ${writePeople()} portraits and ${writeApps()} app logos to ${publicDir}`);
