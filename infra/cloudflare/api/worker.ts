import { Container, getContainer } from '@cloudflare/containers';

import { allowedOrigins, unavailable, withCors } from '../src/cors';
import { settings, settingsFingerprint } from '../src/environment';
import { MODEL_RELAY_PREFIX, relayModel } from '../src/model-relay';

// Everything the API reads from its environment that this deployment sets. The secrets are put in with
// `wrangler secret put`, the rest is `vars` in wrangler.jsonc. Names not listed here never reach the container.
const API_SETTINGS = [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_KEY',
    'FRONTEND_URL',
    'FRONTEND_EXTRA_ORIGINS',
    'PUBLIC_PAGE_BASE_URL',
    'APP_SECRET_KEY',
    'TOKEN_ENCRYPTION_KEY',
    'CONCORDIUM_NETWORK',
    'CONCORDIUM_GATE_KEY',
    'CONCORDIUM_GATEWAY_URL',
    'CONCORDIUM_MAX_PAYMENT_MICRO_CCD',
    'CONCORDIUM_CARD_BASE_URL',
    'CONCORDIUM_CARD_INDEX_HOURS',
    'PLAYDECK_WEBHOOK_BASE_URL',
    'PLAYDECK_REGISTRY_URL',
    'PLAYDECK_DEPLOYER_URL',
    'WALLET_SIGNIN_EMAIL_DOMAIN',
    'LLM_PROVIDER',
    'CUSTOM_LLM_BASE_URL',
    'CUSTOM_LLM_API_KEY',
    'CUSTOM_LLM_MODEL',
    'AGENT_ENGINE',
    'PROACTIVE_LOOP_ENABLED',
    'FEATURE_CHAIN_UI',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
    'OPENROUTER_API_KEY',
    'OPENROUTER_MODEL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'LINKEDIN_CLIENT_ID',
    'LINKEDIN_CLIENT_SECRET',
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'NOTION_CLIENT_ID',
    'NOTION_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
    'NOTION_REDIRECT_URI',
    'LINKEDIN_REDIRECT_URI',
    'GITHUB_REDIRECT_URI',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_WEBHOOK_SECRET',
    'TELEGRAM_WEBHOOK_BASE_URL',
    'VAULT_URL',
    'VAULT_API_SECRET',
    'VAULT_EXPECTED_COMPOSE_HASH',
    'PLAYDECK_DEVELOPER_SEED',
    'APIFY_API_TOKEN',
    'PARALLEL_API_KEY',
    'SENTRY_DSN',
    'MEMORY_SEAL_KEY',
    // Extra bearer keys the API takes from its own services (api/guards.py), so each can hold a key of its own.
    'INTERNAL_SERVICE_KEYS',
    // Where the agents' body Worker answers, and the key the API sends it (agent/body_client.py).
    'AGENTS_BODY_URL',
    'AGENTS_BODY_KEY',
    // The keys the body sends the API: taken on /internal/agents/* only, never as a service key (api/guards.py).
    'AGENTS_BODY_API_KEYS',
    // The Agent ID lane on BNB Chain (agent/agentid_bind.py): off while the ledger's address is not set.
    'AGENTID_LEDGER_ADDRESS',
    'AGENTID_CHAIN_ID',
    'AGENTID_RPC_URL',
    // Playdeck Market (config.py): the escrow instance, and where buyers pay and download. Unset, each keeps its default.
    'ESCROW_CONTRACT',
    'MARKET_GATE_PUBLIC_URL',
    'MARKET_DOWNLOAD_BASE_URL',
] as const;

// Where the fingerprint of what the running container was started with is kept (never the settings).
const STARTED_WITH = 'settings-started-with';

export class PersonaApi extends Container<Env> {
    override defaultPort = 8000;
    // The API keeps conversations in memory, so it is one instance that stays up while anyone uses it. After
    // this long without a request it stops, and the next request starts it again (a few seconds).
    override sleepAfter = '30m';

    private readonly apiSettings: Record<string, string>;
    private readonly deployId: string;

    constructor(ctx: DurableObjectState<{}>, env: Env) {
        super(ctx, env);
        this.apiSettings = settings(env, API_SETTINGS);
        this.envVars = this.apiSettings;
        this.deployId = env.CF_VERSION_METADATA.id;
        // A container keeps the image and settings it was started with and outlives this object: a deploy with a
        // new image or a changed secret or var leaves the old one answering until it sleeps, which never happens
        // while anyone uses the app. A running container started by another deploy is stopped here; the next
        // request starts it from this one.
        void ctx.blockConcurrencyWhile(() => this.stopIfSettingsChanged());
    }

    private async startedWith(): Promise<string> {
        return `${this.deployId}:${await settingsFingerprint(this.apiSettings)}`;
    }

    override async onStart(): Promise<void> {
        try {
            await this.ctx.storage.put(STARTED_WITH, await this.startedWith());
        } catch (error) {
            // Not recorded, the next check finds no match and restarts the container once more than it had to.
            console.error('persona-api: the settings the container started with were not recorded', error);
        }
    }

    private async stopIfSettingsChanged(): Promise<void> {
        try {
            if (!this.ctx.container?.running) return;
            const startedWith = await this.ctx.storage.get<string>(STARTED_WITH);
            if (startedWith === (await this.startedWith())) return;
            console.log('persona-api: started by another deploy or with other settings, stopping it');
            await this.destroy();
        } catch (error) {
            // Left running with its old settings, as before this check existed; the API stays up.
            console.error('persona-api: the container could not be checked against its settings', error);
        }
    }
}

export default {
    fetch(request, env) {
        if (new URL(request.url).pathname.startsWith(MODEL_RELAY_PREFIX)) {
            const { CUSTOM_LLM_API_KEY, CHAT_UPSTREAM_URL, CHAT_UPSTREAM_KEY, CHAT_UPSTREAM_MODEL } = settings(env, [
                'CUSTOM_LLM_API_KEY',
                // Worker secrets only, never passed to the container: where chat goes before the AI binding.
                'CHAT_UPSTREAM_URL',
                'CHAT_UPSTREAM_KEY',
                'CHAT_UPSTREAM_MODEL',
            ]);
            const upstream =
                CHAT_UPSTREAM_URL && CHAT_UPSTREAM_KEY && CHAT_UPSTREAM_MODEL
                    ? { url: CHAT_UPSTREAM_URL, key: CHAT_UPSTREAM_KEY, model: CHAT_UPSTREAM_MODEL }
                    : undefined;
            return relayModel(request, { AI: env.AI, CUSTOM_LLM_API_KEY, upstream });
        }
        const { FRONTEND_URL, FRONTEND_EXTRA_ORIGINS } = settings(env, ['FRONTEND_URL', 'FRONTEND_EXTRA_ORIGINS']);
        const origins = allowedOrigins(FRONTEND_URL, FRONTEND_EXTRA_ORIGINS);
        return getContainer(env.PERSONA_API)
            .fetch(request)
            .catch((error: unknown) => {
                console.error('persona-api: the container could not be reached', error);
                return unavailable();
            })
            .then((response) => withCors(request, response, origins));
    },
} satisfies ExportedHandler<Env>;
