-- owner: persona
-- Signing in with a passkey (services/api/agent/passkey_signin.py). One row for each question handed to a device's
-- passkey, marked used in the statement that reads it, so an answer signs a person in once; and the passkeys
-- themselves with the user each one is. Not persona_passkeys, which approve payments.
-- Rollback: drop table public.signin_passkeys, public.passkey_signin_challenges.

CREATE TABLE "passkey_signin_challenges" (
	"challenge_hash" text PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "passkey_signin_challenges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signin_passkeys" (
	"credential_id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"sign_count" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "signin_passkeys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "signin_passkeys" ADD CONSTRAINT "signin_passkeys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "passkey_signin_challenges_expires_idx" ON "passkey_signin_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "signin_passkeys_user_idx" ON "signin_passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "signin_passkeys_created_idx" ON "signin_passkeys" USING btree ("created_at");--> statement-breakpoint
CREATE POLICY "Service role full access on passkey_signin_challenges" ON "passkey_signin_challenges" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
CREATE POLICY "Service role full access on signin_passkeys" ON "signin_passkeys" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the tables, with row level security as the only thing in the way.
REVOKE ALL ON public.passkey_signin_challenges, public.signin_passkeys FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.passkey_signin_challenges, public.signin_passkeys TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new tables until its next reload.
NOTIFY pgrst, 'reload schema';
