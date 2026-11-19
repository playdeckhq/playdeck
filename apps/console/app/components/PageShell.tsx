import type { ReactNode } from 'react';

import { SiteFooter } from './SiteFooter';
import { SiteNav, type NavPage } from './SiteNav';

interface PageShellProps {
    /** The page, when the header links to it. */
    current?: NavPage | null;
    /** The two lines of the title: the first plain, the second in the serif face, as on the home page. */
    title: [string, string];
    lede: string;
    children: ReactNode;
}

/** What every page other than the home page shares: the header, a title with one paragraph under it, the footer. */
export function PageShell({ current = null, title, lede, children }: PageShellProps) {
    return (
        <>
            <a className="skip" href="#content">
                Skip to content
            </a>
            <SiteNav current={current} />
            <main id="content" className="page">
                <header className="page-head">
                    <h1>
                        <span>{title[0]}</span>
                        <span className="serif">{title[1]}</span>
                    </h1>
                    <p className="lede">{lede}</p>
                </header>
                {children}
            </main>
            <SiteFooter />
        </>
    );
}
