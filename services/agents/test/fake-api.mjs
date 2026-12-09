// Stands in for persona-api behind the `API` service binding in tests (vitest.config.ts runs it as a Worker of that
// name), so no test reaches a network or an account. It answers the level route the way services/api does
// (api/agent_body.py): the body's own key only, the user id echoed, no caching. Plain JavaScript because Miniflare
// runs it as is, without the test build.
// The public facts route (services/api/api/agent_public.py), for the market's seller facts: every user is a registered
// agent with an active badge, a verified owner and its own wallet. Values made up, in the shapes page-facts.ts checks.
const FAKE_BADGE = "JyP9YKdMU6vqcwZE7jxPm";
const FAKE_OWNER = "3kBx1jYUSxk5e9iBx4E5YcHLNpVu2VgWfHxBpD1mWXpbgo8nZZ";
const FAKE_AGENT_WALLET = "4agentAccountXYZabcdefghijkmnopqrstuvwxyz123456789";

function publicFacts(userId) {
  return {
    user_id: userId,
    network: "testnet",
    registered: true,
    badge: { address: FAKE_BADGE, agent_id: "1259", status: "active" },
    owner: { account: FAKE_OWNER, verified: true },
    facts: [],
    wallet: { account: FAKE_AGENT_WALLET, whose: "agent", checked_at: "2026-12-09T10:00:00Z" },
    unread: [],
    checked_at: "2026-12-09T10:00:00Z",
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const known = url.pathname === "/internal/agents/level" || url.pathname === "/internal/agents/public";
    if (request.method !== "GET" || !known) return new Response(null, { status: 404 });
    if (request.headers.get("Authorization") !== `Bearer ${env.API_KEY}`) return new Response(null, { status: 401 });
    const userId = url.searchParams.get("user_id");
    if (userId === null || userId === "") return new Response(null, { status: 400 });
    const headers = { "Cache-Control": "no-store" };
    if (url.pathname === "/internal/agents/public") return Response.json(publicFacts(userId), { headers });
    return Response.json({ user_id: userId, level: env.LEVEL }, { headers });
  },
};
