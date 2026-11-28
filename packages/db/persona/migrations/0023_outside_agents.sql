-- owner: persona
-- Agents a user brought to Concordium from the "Bring your agent" page (services/api/agent/concordium/outside_agents.py).
-- The chain is the record of ownership and state; a row says which agents the user brought here, and holds the Agent
-- Card when Playdeck serves it for them.
-- Rollback: drop table public.outside_agents.

CREATE TABLE "outside_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"network" text DEFAULT 'testnet' NOT NULL,
	"token_id" text NOT NULL,
	"badge" text NOT NULL,
	"key_namespace" text NOT NULL,
	"key_type" text NOT NULL,
	"public_key_hex" text NOT NULL,
	"address" text NOT NULL,
	"name" text NOT NULL,
	"card_url" text NOT NULL,
	"card_hash" text NOT NULL,
	"card_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outside_agents_network_token_key" UNIQUE("network","token_id"),
	CONSTRAINT "outside_agents_name_check" CHECK (char_length("outside_agents"."name") between 1 and 80),
	CONSTRAINT "outside_agents_card_hash_check" CHECK ("outside_agents"."card_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "outside_agents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outside_agents" ADD CONSTRAINT "outside_agents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outside_agents_user_idx" ON "outside_agents" USING btree ("user_id");--> statement-breakpoint
CREATE POLICY "Users read own outside agents" ON "outside_agents" AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));--> statement-breakpoint
CREATE POLICY "Service role full access on outside_agents" ON "outside_agents" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- The API writes; the owner only reads. Without this, Supabase's default grants would let the browser roles write,
-- with row level security as the only thing in the way.
REVOKE ALL ON public.outside_agents FROM PUBLIC, anon;--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.outside_agents FROM authenticated;--> statement-breakpoint
GRANT SELECT ON public.outside_agents TO authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.outside_agents TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new table until its next reload.
NOTIFY pgrst, 'reload schema';
