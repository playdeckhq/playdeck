// Draws the product mark as PNG files for every place outside this site that needs one: the app, the memory
// service's sign-in page and the two plugin packages. The mark has one source, `app/icon.svg`, so changing the logo
// means editing that file and running `pnpm --filter @playdeck/console marks`.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..');
const mark = readFileSync(join(here, '..', 'app', 'icon.svg'));

// The SVG is drawn on a 64 unit square. At 72 dots per inch one unit is one pixel.
const MARK_UNITS = 64;
const BASE_DENSITY = 72;
const INK = '#101114';

const TARGETS = [
    { file: 'apps/app/public/playdeck.png', size: 1024 },
    { file: 'apps/app/src/app/icon.png', size: 512 },
    // iOS paints black behind any transparent pixel of a home-screen icon, so this one is a full square.
    { file: 'apps/app/src/app/apple-icon.png', size: 180, solid: true },
];

for (const target of TARGETS) {
    const out = join(repo, target.file);
    mkdirSync(dirname(out), { recursive: true });
    // Rasterising at the final size keeps the edges sharp; scaling a small bitmap up would blur them.
    let image = sharp(mark, { density: (BASE_DENSITY * target.size) / MARK_UNITS }).resize(target.size, target.size);
    if (target.solid === true) image = image.flatten({ background: INK });
    await image.png().toFile(out);
    console.log(`${target.size}px  ${target.file}`);
}
