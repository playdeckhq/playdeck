import { Container, getContainer } from '@cloudflare/containers';
import { redirectToHttps, withHsts } from '../src/https';

// The app's settings are baked in when its image is built (image_vars in wrangler.jsonc): a Next.js app reads
// its public settings at build time. Nothing is passed at start.
export class PersonaWeb extends Container<Env> {
    override defaultPort = 3000;
    override sleepAfter = '30m';
}

export default {
    async fetch(request, env) {
        // Passkey sign-in works only on a secure page, so a visit over plain http is sent to the same address on https.
        const moved = redirectToHttps(request);
        if (moved !== null) return moved;
        return withHsts(await getContainer(env.PERSONA_WEB).fetch(request));
    },
} satisfies ExportedHandler<Env>;
