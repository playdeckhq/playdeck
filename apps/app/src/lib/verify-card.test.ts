// Run with: npx tsx --test src/lib/verify-card.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalize } from "./jcs";
import { signingView } from "./verify";

// The card writes its scheme in the v0.3 shape. The server signs it as a v1.0 reader holds it
// (services/api/agent/a2a/card_signature.py, _security_schemes_as_read), so the browser must too.
const CARD = {
  name: "Alex Morgan",
  description: "Local test persona.",
  version: "1.0.0",
  securitySchemes: {
    peerToken: { type: "http", scheme: "bearer", description: "A token this persona's owner issued to your agent." },
    key: { type: "apiKey", in: "header", name: "X-Key", description: "A key." },
  },
};

test("a v0.3 http scheme is signed as the v1.0 httpAuthSecurityScheme", () => {
  const view = signingView(CARD) as { securitySchemes: Record<string, unknown> };
  assert.deepEqual(view.securitySchemes.peerToken, {
    httpAuthSecurityScheme: { description: "A token this persona's owner issued to your agent.", scheme: "bearer" },
  });
});

test("a v0.3 apiKey scheme moves `in` to `location`", () => {
  const view = signingView(CARD) as { securitySchemes: Record<string, unknown> };
  assert.deepEqual(view.securitySchemes.key, {
    apiKeySecurityScheme: { description: "A key.", location: "header", name: "X-Key" },
  });
});

test("the canonical bytes match what the server signs for the same card", () => {
  // Produced by services/api: canonical_bytes(signing_view(CARD)) for the card above.
  const fromServer =
    '{"description":"Local test persona.","name":"Alex Morgan","securitySchemes":{"key":{"apiKeySecurityScheme":{"description":"A key.","location":"header","name":"X-Key"}},"peerToken":{"httpAuthSecurityScheme":{"description":"A token this persona\'s owner issued to your agent.","scheme":"bearer"}}},"version":"1.0.0"}';
  assert.equal(canonicalize(signingView(CARD)), fromServer);
});
