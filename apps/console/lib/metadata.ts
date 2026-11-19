import type { Metadata } from 'next';

interface PageInfo {
    title: string;
    description: string;
    /** The page's address from the root, such as `/about`. */
    path: string;
}

/**
 * The metadata of one inner page. A page that sets only a title would still inherit the home page's share card
 * and address from the layout, so each page states its own.
 */
export function pageMetadata({ title, description, path }: PageInfo): Metadata {
    return {
        title,
        description,
        alternates: { canonical: path },
        openGraph: { title, description, url: path, siteName: 'Playdeck', type: 'website' },
        twitter: { card: 'summary', title, description },
    };
}
