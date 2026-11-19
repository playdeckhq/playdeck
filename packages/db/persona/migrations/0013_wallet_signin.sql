-- owner: persona
-- One row for each sign-in message handed to a Concordium wallet. The wallet signs the message and the API marks
-- the row used in the statement that reads it, so a signed message signs a person in once and cannot be played
-- back. Rows are cleared by expiry.
-- Rollback: drop table public.wallet_signin_challenges.

CREATE TABLE "wallet_signin_challenges" (
	"nonce" text PRIMARY KEY NOT NULL,
	"account" text NOT NULL,
	"message" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wallet_signin_challenges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "wallet_signin_challenges_expires_idx" ON "wallet_signin_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "Service role full access on wallet_signin_challenges" ON "wallet_signin_challenges" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.wallet_signin_challenges FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.wallet_signin_challenges TO service_role;
