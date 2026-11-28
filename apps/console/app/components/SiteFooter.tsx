import Link from 'next/link';

import { APP_URL } from '../../lib/product';
import { Mark } from './Mark';
import { AppMark, Portrait } from './Pictures';

// A link to a part of the home page is written from the root, so it works from every page.
const COLUMNS: { title: string; links: { href: string; label: string }[] }[] = [
    {
        title: 'Product',
        links: [
            { href: '/#replica', label: 'Your replica' },
            { href: APP_URL, label: 'Open the app' },
            { href: '/#app', label: 'The app, previewed' },
            { href: '/features', label: 'Features' },
            { href: '/how-it-works', label: 'How it works' },
            { href: 'https://playdeck-b6vx3.sprites.app/demo', label: 'Try the demo' },
        ],
    },
    {
        title: 'Trust',
        links: [
            { href: '/#vault', label: 'Vault' },
            { href: '/#receipts', label: 'Receipts' },
            { href: '/security', label: 'Security' },
            { href: '/#limits', label: 'What you still trust' },
        ],
    },
    {
        title: 'Project',
        links: [
            { href: '/about', label: 'About' },
            { href: '/about#next', label: 'What comes next' },
            { href: 'https://github.com/0xSY3/playdeck-replica', label: 'The code' },
            { href: '/contact', label: 'Contact' },
        ],
    },
    {
        title: 'Legal',
        links: [
            { href: '/privacy', label: 'Privacy' },
            { href: '/terms', label: 'Terms' },
        ],
    },
];

/** The footer of every page. */
export function SiteFooter() {
    return (
        <footer className="foot">
            <div className="container foot-top">
                <div className="foot-brand">
                    <Mark size={44} />
                    <p className="foot-tag">
                        Works as you,
                        <br />
                        by your rules.
                    </p>
                </div>
                <nav className="foot-cols" aria-label="Footer">
                    {COLUMNS.map((column) => (
                        <div key={column.title}>
                            <h4>{column.title}</h4>
                            {column.links.map((link) => (
                                <Link key={link.href} href={link.href}>
                                    {link.label}
                                </Link>
                            ))}
                        </div>
                    ))}
                </nav>
                <div className="foot-fine">
                    <p className="foot-small">
                        2026 Playdeck. An independent project, not affiliated with the companies it names.
                    </p>
                    <p className="foot-small">
                        App names and logos belong to their owners and are shown only to say what your replica can connect to.
                    </p>
                </div>
            </div>
            <div className="foot-giant" aria-hidden="true">
                <span className="foot-word">playdeck</span>
                <span className="foot-float foot-float--a">
                    <AppMark app="gmail" size={74} />
                </span>
                <span className="foot-float foot-float--b">
                    <Portrait who="clara" size={80} />
                </span>
                <span className="foot-float foot-float--c">
                    <Portrait who="noah" size={76} />
                </span>
                <span className="foot-float foot-float--d">
                    <AppMark app="github" size={68} />
                </span>
            </div>
        </footer>
    );
}
