-- owner: persona
-- The API's own copy of the Agent Cards it has read from agents registered on Concordium, so that an agent can be
-- found by what it says about itself. Concordium's registry can only be searched by number and card address.
-- A card's words are kept only when its bytes hashed to the value its owner pinned on chain.
-- Rollback: drop table public.concordium_agent_cards.

CREATE TABLE "concordium_agent_cards" (
	"network" text NOT NULL,
	"number" text NOT NULL,
	"owner_account" text NOT NULL,
	"card_url" text,
	"card_hash" text,
	"status" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"name" text,
	"description" text,
	"skills" text[],
	"a2a_url" text,
	"haystack" text,
	"problem" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "concordium_agent_cards_pkey" PRIMARY KEY("network","number")
);
--> statement-breakpoint
ALTER TABLE "concordium_agent_cards" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "concordium_agent_cards_checked_idx" ON "concordium_agent_cards" USING btree ("network","checked_at");--> statement-breakpoint
CREATE POLICY "Service role full access on concordium_agent_cards" ON "concordium_agent_cards" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.concordium_agent_cards FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.concordium_agent_cards TO service_role;
