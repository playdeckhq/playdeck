/**
 * Made-up values for tests only. They guard nothing: the real BODY_KEYS and API_KEY are secrets set at deploy.
 * Read by vitest.config.ts (in Node) and by the tests (in workerd), so this file imports nothing.
 */
export const TEST_BODY_KEY_CURRENT = "test-body-key-current-0123456789abcdef";
export const TEST_BODY_KEY_NEXT = "test-body-key-next-0123456789abcdefghij";
export const TEST_API_KEY = "test-api-key-not-a-secret-0123456789";
/*
 * The level test/fake-api.mjs gives every user. Facts, so a body set up at verified that passes a facts power can only
 * have read it through the API binding.
 */
export const TEST_API_LEVEL = "facts";
