/**
 * Made-up values for tests only. They guard nothing: the real BODY_KEYS and API_KEY are secrets set at deploy.
 * Read by vitest.config.ts (in Node) and by the tests (in workerd), so this file imports nothing.
 */
export const TEST_BODY_KEY_CURRENT = "test-body-key-current-0123456789abcdef";
export const TEST_BODY_KEY_NEXT = "test-body-key-next-0123456789abcdefghij";
export const TEST_API_KEY = "test-api-key-not-a-secret-0123456789";
/* The .invalid top-level domain never resolves (RFC 2606), so no test can reach a real API by accident. */
export const TEST_API_URL = "https://api.playdeck.invalid";
