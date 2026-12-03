import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_API_KEY, TEST_API_LEVEL, TEST_BODY_KEY_CURRENT, TEST_BODY_KEY_NEXT } from "./test/fixtures.ts";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach a Cloudflare account from a test, whatever the config says later.
      remoteBindings: false,
      miniflare: {
        // Fixed values override anything a local .dev.vars or the shell might supply, so tests never see a real key.
        bindings: {
          BODY_KEYS: `${TEST_BODY_KEY_CURRENT},${TEST_BODY_KEY_NEXT}`,
          API_KEY: TEST_API_KEY,
          INVITE_ONLY: "true",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
        // The `API` binding in wrangler.jsonc names the service persona-api; this local Worker takes that name, so the
        // binding as configured is what the tests go through.
        workers: [
          {
            name: "persona-api",
            modules: true,
            scriptPath: "./test/fake-api.mjs",
            compatibilityDate: "2026-11-29",
            bindings: { API_KEY: TEST_API_KEY, LEVEL: TEST_API_LEVEL },
          },
        ],
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
