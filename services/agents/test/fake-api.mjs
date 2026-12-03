// Stands in for persona-api behind the `API` service binding in tests (vitest.config.ts runs it as a Worker of that
// name), so no test reaches a network or an account. It answers the level route the way services/api does
// (api/agent_body.py): the body's own key only, the user id echoed, no caching. Plain JavaScript because Miniflare
// runs it as is, without the test build.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/internal/agents/level") return new Response(null, { status: 404 });
    if (request.headers.get("Authorization") !== `Bearer ${env.API_KEY}`) return new Response(null, { status: 401 });
    const userId = url.searchParams.get("user_id");
    if (userId === null || userId === "") return new Response(null, { status: 400 });
    return Response.json({ user_id: userId, level: env.LEVEL }, { headers: { "Cache-Control": "no-store" } });
  },
};
