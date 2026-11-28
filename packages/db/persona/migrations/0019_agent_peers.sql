-- owner: persona
-- Agents talk to agents. agent_peers: other people's agents an owner let reach their persona with a bearer token
-- (only its SHA-256 is kept). trust_level on dm_threads and dm_messages: how the other side was checked, so the app
-- can show it ('verified', 'peer', 'public'; null on rows from before this migration).
-- Rollback: drop table public.agent_peers; alter table public.dm_threads drop column trust_level;
--           alter table public.dm_messages drop column trust_level.

CREATE TABLE "agent_peers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_hint" text DEFAULT '' NOT NULL,
	"permissions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"card_url" text,
	"outbound_token" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "agent_peers_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "agent_peers_token_hash_check" CHECK ("agent_peers"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_peers_name_check" CHECK (char_length("agent_peers"."name") between 1 and 80)
);
--> statement-breakpoint
ALTER TABLE "agent_peers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dm_messages" ADD COLUMN "trust_level" text;--> statement-breakpoint
ALTER TABLE "dm_threads" ADD COLUMN "trust_level" text;--> statement-breakpoint
ALTER TABLE "agent_peers" ADD CONSTRAINT "agent_peers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_peers_user_idx" ON "agent_peers" USING btree ("user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_peers_user_card_idx" ON "agent_peers" USING btree ("user_id","card_url") WHERE revoked_at IS NULL;--> statement-breakpoint
ALTER TABLE "dm_messages" ADD CONSTRAINT "dm_messages_trust_level_check" CHECK (trust_level IS NULL OR trust_level IN ('verified', 'peer', 'public'));--> statement-breakpoint
ALTER TABLE "dm_threads" ADD CONSTRAINT "dm_threads_trust_level_check" CHECK (trust_level IS NULL OR trust_level IN ('verified', 'peer', 'public'));--> statement-breakpoint
CREATE POLICY "Service role full access on agent_peers" ON "agent_peers" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only, like persona_receipts: without this, Supabase's default grants would let the browser roles reach the
-- table, with row level security as the only thing in the way.
REVOKE ALL ON public.agent_peers FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_peers TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API keeps writing rows without the new columns.
NOTIFY pgrst, 'reload schema';
