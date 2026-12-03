interface Env {
	readonly AGENT_COMPUTER: DurableObjectNamespace<import("./index").AgentComputer>;
	readonly WORKSPACES: R2Bucket;
	readonly IDLE_LIMIT_MS?: string;
	/** Worker secret. Unset means every request is refused. */
	readonly S0_KEY?: string;
	/** Worker secret. Added by the outbound handler for httpbin.org only; never enters the container. */
	readonly S0_INJECT?: string;
}

declare namespace Cloudflare {
	interface GlobalProps {
		mainModule: typeof import("./index");
		durableNamespaces: "AgentComputer";
	}
}
