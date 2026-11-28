'use client';

import { useEffect } from 'react';

// Parts of the home page that now have a page of their own. The gate's refusals and older documents still point at
// these fragments, and a server never sees a fragment, so only the browser can send such a link on.
const MOVED = new Set(['#asking', '#check', '#bring', '#pays', '#off', '#stands-on', '#concordium']);

/** Sends a link to a part that left the home page on to where it is now. */
export function MovedAnchors() {
    useEffect(() => {
        if (MOVED.has(window.location.hash)) window.location.replace(`/concordium${window.location.hash}`);
    }, []);
    return null;
}
