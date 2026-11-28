// Copies the replica's own pages (services/sprite/public) into public/replica/app, so the home page's preview runs the
// real front end and not a drawing of it. Run it after the replica's pages change:
//
//   pnpm --filter @playdeck/console replica
//
// The replica serves its files from the root of its own machine. Here they sit under /replica/app, so the few
// addresses it writes from the root are moved. Every move is counted: if the replica's code changes shape, this stops
// with an error instead of shipping pages with missing pictures.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FROM = join(here, '../../../services/sprite/public');
const TO = join(here, '../public/replica/app');
const BASE = '/replica/app';

// The one place the site keeps the replica's address: export const REPLICA_URL = 'https://name.sprites.app';
const REPLICA_URL = /export const REPLICA_URL = '(https:\/\/[a-z0-9.-]+)';/;
const live = REPLICA_URL.exec(readFileSync(join(here, '../lib/replica-features.ts'), 'utf8'))?.[1];
if (!live) throw new Error('REPLICA_URL was not found in lib/replica-features.ts');

// The pages a signed-in owner or the demo never loads: the entry pages, replaced by public/replica/index.html, and
// the page strangers see.
const LEFT_OUT = /\.html$|^visitor\.js$/;
// Files whose text is read and may be changed. Fonts and pictures are copied as they are.
const TEXT = /\.(js|css)$/;

// [file or null for every text file, what the replica wrote, what it becomes here, how many times it must be found]
const MOVES = [
    [null, "'/face.svg'", `'${BASE}/face.svg'`, 4],
    [null, "'/mark.svg'", `'${BASE}/mark.svg'`, 4],
    ['ui.js', '`/apps/${', `\`${BASE}/apps/\${`, 1],
    ['page-replicas.js', '`/people/${', `\`${BASE}/people/\${`, 3],
    ['meeting.js', '`/people/${', `\`${BASE}/people/\${`, 1],
    ['style.css', "url('/geist.woff2')", `url('${BASE}/geist.woff2')`, 1],
    ['style.css', "url('/fraunces.woff2')", `url('${BASE}/fraunces.woff2')`, 1],
    // The tour runs only at the demo's own address on the replica. This copy is that demo, at another address.
    ['tour.js', 'const IS_DEMO = /^\\/demo\\/?$/.test(location.pathname);', 'const IS_DEMO = true;', 1],
    // "Their page" opens an example person's public page, which only the live replica serves.
    ['page-replicas.js', 'href: `/e/${person.slug}`', `href: \`${live}/e/\${person.slug}\``, 1],
];

// A quoted address from the root that names a file, like '/face.svg' or url(/geist.woff2). After the moves the only
// ones left must start with BASE. Addresses the pages fetch (/owner/state, /demo/chat) name no file and are answered
// in the page itself, by app/demo.js and embed.js.
const FROM_ROOT = /['"`(]\/(?!\/)[^'"`)\s]*\.(?:svg|woff2|css|js|png|jpg|webp)\b/g;

rmSync(TO, { recursive: true, force: true });
mkdirSync(TO, { recursive: true });

const names = readdirSync(FROM, { withFileTypes: true }).filter((entry) => !LEFT_OUT.test(entry.name));
const found = MOVES.map(() => 0);

for (const entry of names) {
    const from = join(FROM, entry.name);
    const to = join(TO, entry.name);
    if (entry.isDirectory() || !TEXT.test(entry.name)) {
        cpSync(from, to, { recursive: true });
        continue;
    }
    let text = readFileSync(from, 'utf8');
    MOVES.forEach(([file, was, becomes], index) => {
        if (file !== null && file !== entry.name) return;
        const parts = text.split(was);
        found[index] += parts.length - 1;
        text = parts.join(becomes);
    });
    const stray = (text.match(FROM_ROOT) ?? []).filter((address) => !address.slice(1).startsWith(BASE));
    if (stray.length > 0) throw new Error(`${entry.name} still points at the replica's root: ${stray.join(', ')}. Add a move for it.`);
    writeFileSync(to, text);
}

MOVES.forEach(([file, was, , times], index) => {
    if (found[index] !== times) throw new Error(`${was} was expected ${times} times in ${file ?? 'the pages'} and found ${found[index]}. The replica's pages changed: check the move.`);
});

console.log(`Copied ${names.length} entries of the replica's pages to public/replica/app`);
