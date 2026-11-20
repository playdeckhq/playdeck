import { Container, getContainer } from '@cloudflare/containers';

// The app's settings are baked in when its image is built (image_vars in wrangler.jsonc): a Next.js app reads
// its public settings at build time. Nothing is passed at start.
export class PersonaWeb extends Container<Env> {
    override defaultPort = 3000;
    override sleepAfter = '30m';
}

export default {
    fetch(request, env) {
        return getContainer(env.PERSONA_WEB).fetch(request);
    },
} satisfies ExportedHandler<Env>;
