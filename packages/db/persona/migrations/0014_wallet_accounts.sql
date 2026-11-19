-- owner: persona
-- Which user a Concordium account signs in as. Written on an account's first sign-in and read on every later one,
-- so a person keeps their persona whatever happens to the e-mail address on their user. The network is part of the
-- key: the same address on testnet and on mainnet is two accounts.
-- Rollback: drop table public.wallet_accounts.

CREATE TABLE "wallet_accounts" (
	"network" text NOT NULL,
	"account" text NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_accounts_pkey" PRIMARY KEY("network","account")
);
--> statement-breakpoint
ALTER TABLE "wallet_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "wallet_accounts" ADD CONSTRAINT "wallet_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wallet_accounts_user_idx" ON "wallet_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE POLICY "Service role full access on wallet_accounts" ON "wallet_accounts" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.wallet_accounts FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.wallet_accounts TO service_role;
