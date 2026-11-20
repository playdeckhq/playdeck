import Link from 'next/link';

import { APP_URL } from '../../lib/product';
import { Mark } from './Mark';

/** The pages the header can mark as the one being read. */
export type NavPage = 'features' | 'how-it-works' | 'about';

// A link to a part of the home page is written from the root, so it works from every page.
const LINKS: { href: string; label: string; page: NavPage | null }[] = [
    { href: '/#app', label: 'The app', page: null },
    { href: '/features', label: 'Features', page: 'features' },
    { href: '/how-it-works', label: 'How it works', page: 'how-it-works' },
    { href: '/#phala', label: 'Phala', page: null },
    { href: '/#concordium', label: 'Concordium', page: null },
    { href: '/about', label: 'About', page: 'about' },
];

/** The header of every page. `current` is the page being read, when it is one the header links to. */
export function SiteNav({ current = null }: { current?: NavPage | null }) {
    return (
        <header className="nav">
            <div className="nav-shell">
                <Link className="wordmark" href="/" aria-label="Playdeck home">
                    <Mark size={30} />
                    <span>
                        play<b>deck</b>
                    </span>
                </Link>
                <nav aria-label="Primary">
                    {LINKS.map((link) => (
                        <Link key={link.href} href={link.href} aria-current={link.page !== null && link.page === current ? 'page' : undefined}>
                            {link.label}
                        </Link>
                    ))}
                </nav>
                <a className="button button--dark button--small" href={APP_URL}>
                    Open the app
                </a>
            </div>
        </header>
    );
}
