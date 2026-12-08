'use client';

import { Menu, X } from '@/app/components/icons';
import Link from 'next/link';
import { useEffect, useId, useState } from 'react';

/**
 * The header's links on a small screen, behind one button. Wide screens show the links in the bar itself, so this
 * button is hidden there (globals.css, `.nav-more`).
 */
export function NavMenu({ links }: { links: { href: string; label: string; isCurrent: boolean }[] }) {
    const [isOpen, setOpen] = useState(false);
    const listId = useId();

    useEffect(() => {
        if (!isOpen) return undefined;
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('keydown', closeOnEscape);
        return () => document.removeEventListener('keydown', closeOnEscape);
    }, [isOpen]);

    return (
        <div className="nav-more">
            <button type="button" aria-expanded={isOpen} aria-controls={listId} aria-label={isOpen ? 'Close the menu' : 'Open the menu'} onClick={() => setOpen(!isOpen)}>
                {isOpen ? <X size={20} aria-hidden /> : <Menu size={20} aria-hidden />}
            </button>
            <nav id={listId} aria-label="Primary" hidden={!isOpen}>
                {links.map((link) => (
                    // A link to a part of the page being read does not load a page, so the list is closed by hand.
                    <Link key={link.href} href={link.href} aria-current={link.isCurrent ? 'page' : undefined} onClick={() => setOpen(false)}>
                        {link.label}
                    </Link>
                ))}
            </nav>
        </div>
    );
}
