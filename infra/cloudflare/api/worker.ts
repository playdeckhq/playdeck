import { Container, getContainer } from '@cloudflare/containers';

import { settings } from '../src/environment';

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
] as const;

export class PersonaApi extends Container<Env> {
    override defaultPort = 8000;
    // The API keeps conversations in memory, so it is one instance that stays up while anyone uses it. After
    // this long without a request it stops, and the next request starts it again (a few seconds).
    override sleepAfter = '30m';

    constructor(ctx: DurableObjectState<{}>, env: Env) {
        super(ctx, env);
        this.envVars = settings(env, API_SETTINGS);
    }
}

export default {
    fetch(request, env) {
        return getContainer(env.PERSONA_API).fetch(request);
    },
} satisfies ExportedHandler<Env>;
