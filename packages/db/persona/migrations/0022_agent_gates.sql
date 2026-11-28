-- owner: persona
-- Gate URLs. agent_gates: the Playdeck door in front of an address an owner chose (an A2A agent, an MCP server, or a
-- web or JSON endpoint), served by the gateway at https://gate.playdeck.co/g/<slug>. The secret the gate adds to each
-- request it sends on is kept encrypted by the API. A price is stored, not charged yet.
-- Rollback: drop table public.agent_gates.

CREATE TABLE "agent_gates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"target_url" text NOT NULL,
	"card_url" text,
	"access" text DEFAULT 'verified' NOT NULL,
	"public_per_minute" integer DEFAULT 10 NOT NULL,
	"price_micro_ccd" bigint,
	"secret" text NOT NULL,
	"secret_hint" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "agent_gates_slug_key" UNIQUE("slug"),
	CONSTRAINT "agent_gates_slug_check" CHECK ("agent_gates"."slug" ~ '^[a-z0-9]{8,32}$'),
	CONSTRAINT "agent_gates_name_check" CHECK (char_length("agent_gates"."name") between 1 and 80),
	CONSTRAINT "agent_gates_kind_check" CHECK ("agent_gates"."kind" in ('a2a', 'mcp', 'web')),
	CONSTRAINT "agent_gates_access_check" CHECK ("agent_gates"."access" in ('verified', 'public')),
	CONSTRAINT "agent_gates_target_check" CHECK ("agent_gates"."target_url" like 'https://%'),
	CONSTRAINT "agent_gates_per_minute_check" CHECK ("agent_gates"."public_per_minute" between 1 and 600),
	CONSTRAINT "agent_gates_price_check" CHECK ("agent_gates"."price_micro_ccd" is null or "agent_gates"."price_micro_ccd" between 1 and 1000000000)
);
--> statement-breakpoint
ALTER TABLE "agent_gates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_gates" ADD CONSTRAINT "agent_gates_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_gates_user_idx" ON "agent_gates" USING btree ("user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE POLICY "Service role full access on agent_gates" ON "agent_gates" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only, like agent_peers: without this, Supabase's default grants would let the browser roles reach the
-- table, with row level security as the only thing in the way.
REVOKE ALL ON public.agent_gates FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_gates TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new table until its next reload.
NOTIFY pgrst, 'reload schema';
