import type { D1Migration } from "cloudflare:test";
import type { Env as BodyEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    // Optional so the Worker's own Env, which has no such binding, still satisfies Cloudflare.Env for the Agents SDK.
    interface Env extends BodyEnv {
      readonly TEST_MIGRATIONS?: D1Migration[];
    }
  }
}
