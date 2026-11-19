-- owner: persona
-- Where a persona stands on Concordium: the key it signs with on another chain, the owner account that key is
-- bound to (Key Registry, CIS-8), its entry in the Agent Registry (CIS-8004) and the exact bytes of its pinned
-- Agent Card. Concordium takes the place of the old agent registry, and this table is the API's record of it.
-- Rollback: drop table public.persona_concordium.

CREATE TABLE "persona_concordium" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"network" text NOT NULL,
	"key_namespace" text NOT NULL,
	"key_address" text NOT NULL,
	"owner_account" text,
	"token_id" text,
	"badge" text,
	"card_url" text,
	"card_json" text,
	"card_hash" text,
	"status" text DEFAULT 'none' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "persona_concordium_network_badge_key" UNIQUE("network","badge"),
	CONSTRAINT "persona_concordium_status_check" CHECK ("persona_concordium"."status" in ('none', 'key_bound', 'registered', 'pinned', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "persona_concordium" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "persona_concordium" ADD CONSTRAINT "persona_concordium_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "Service role full access on persona_concordium" ON "persona_concordium" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.persona_concordium FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.persona_concordium TO service_role;
