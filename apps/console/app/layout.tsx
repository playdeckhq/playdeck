import type { Metadata, Viewport } from 'next';
import { Fraunces, Geist, Geist_Mono, Nunito, Sora, Source_Serif_4 } from 'next/font/google';
import type { ReactNode } from 'react';

import './globals.css';
import './panels.css';
import './replica-diagrams.css';

const sans = Sora({ subsets: ['latin'], variable: '--font-sans', display: 'swap' });
const serif = Source_Serif_4({ subsets: ['latin'], variable: '--font-serif', display: 'swap' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-mono', display: 'swap' });
// The app preview is set in the face the app itself uses, so it reads as the product and not as part of this page.
const app = Geist({ subsets: ['latin'], variable: '--font-app', display: 'swap' });
// Only the wordmark uses this face, so only its one heavy weight is loaded.
const brand = Fraunces({ subsets: ['latin'], weight: '900', variable: '--font-brand', display: 'swap' });
// Only the diagrams use this face, and they are all on one page, so the other pages do not preload it.
const diagram = Nunito({ subsets: ['latin'], variable: '--font-diagram', display: 'swap', preload: false });

const TITLE = 'Playdeck: a replica of you that works by your rules';
const DESCRIPTION =
    'Playdeck answers people and agents for you, drafts in your words and learns from every draft you change. You decide what it does alone, what it asks you first and what it never does. Every act leaves a receipt.';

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
            className={`${sans.variable} ${serif.variable} ${mono.variable} ${brand.variable} ${app.variable} ${diagram.variable}`}
        >
            <body>{children}</body>
        </html>
    );
}
