import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Storage is kept per test file, so each file gets the real directory schema once. Re-applying is a no-op.
if (env.TEST_MIGRATIONS === undefined) throw new Error("vitest.config.ts must bind TEST_MIGRATIONS");
await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
