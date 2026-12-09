import type { Metadata, Viewport } from 'next';
import { Fraunces, Geist, Geist_Mono, Nunito, Sora, Source_Serif_4 } from 'next/font/google';
import type { ReactNode } from 'react';

import './globals.css';
import './panels.css';
import './preview.css';
import './replica-diagrams.css';

// The site is set in the app's own two faces, so the two read as one product: Geist for text, Fraunces for titles.
const sans = Geist({ subsets: ['latin'], variable: '--font-sans', display: 'swap' });
// Titles use 400 and 500. 900 is the wordmark's weight, and nothing else uses it.
const serif = Fraunces({ subsets: ['latin'], weight: ['400', '500', '900'], variable: '--font-serif', display: 'swap' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-mono', display: 'swap' });
// The four cards and the story panels keep their 4 Dec faces (see .classic in globals.css). Not preloaded: they
// are first needed below the fold.
const classicSans = Sora({ subsets: ['latin'], variable: '--font-classic-sans', display: 'swap', preload: false });
const classicSerif = Source_Serif_4({ subsets: ['latin'], variable: '--font-classic-serif', display: 'swap', preload: false });
// Only the diagrams use this face, and they are all on one page, so the other pages do not preload it.
const diagram = Nunito({ subsets: ['latin'], variable: '--font-diagram', display: 'swap', preload: false });

const TITLE = 'Playdeck: an agent of your own, with a real person behind it';
const DESCRIPTION =
    'Playdeck gives a verified person an agent with its own page, computer, mail and chat channels. It sells your work and buys what you need on the Marketplace, only from people verified on Concordium, and the money waits on chain until the work arrives. One transaction switches it off.';

export const metadata: Metadata = {
    metadataBase: new URL('https://playdeck.co'),
    title: TITLE,
    description: DESCRIPTION,
    openGraph: {
        title: TITLE,
        description: DESCRIPTION,
        url: 'https://playdeck.co',
        siteName: 'Playdeck',
        type: 'website',
    },
    twitter: { card: 'summary', title: 'Playdeck', description: DESCRIPTION },
};

export const viewport: Viewport = { themeColor: '#ffffff', width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
    return (
        // Links inside a page scroll smoothly. The attribute tells Next to switch that off while it changes page, so a
        // new page opens at its top and does not slide there from wherever the last one was left.
        <html
            lang="en"
            data-scroll-behavior="smooth"
            className={`${sans.variable} ${serif.variable} ${mono.variable} ${diagram.variable} ${classicSans.variable} ${classicSerif.variable}`}
        >
            <body>{children}</body>
        </html>
    );
}
