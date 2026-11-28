-- owner: persona
-- Facts an owner proved about themselves with Concordium Verify and Access V1 (age 18 or more, EU residence, EU
-- nationality), for their persona to carry. owner_proofs keeps the anchored request, the wallet's zero-knowledge
-- answer and both anchor transactions. No revealed value is ever stored: statements and proofs only.
-- Rollback: drop table public.owner_proofs.

CREATE TABLE "owner_proofs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"network" text DEFAULT 'testnet' NOT NULL,
	"badge" text NOT NULL,
	"owner_account" text NOT NULL,
	"facts" text[] DEFAULT '{}'::text[] NOT NULL,
	"proves" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"request" jsonb NOT NULL,
	"request_tx" text NOT NULL,
	"record" jsonb,
	"record_tx" text,
	"pin_value" text,
	"pin_tx" text,
	"proved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_proofs_status_check" CHECK ("owner_proofs"."status" in ('pending', 'proved', 'withdrawn')),
	CONSTRAINT "owner_proofs_request_tx_check" CHECK ("owner_proofs"."request_tx" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "owner_proofs_record_tx_check" CHECK ("owner_proofs"."record_tx" is null or "owner_proofs"."record_tx" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "owner_proofs_proved_check" CHECK ("owner_proofs"."status" <> 'proved' or ("owner_proofs"."record" is not null and "owner_proofs"."record_tx" is not null))
);
--> statement-breakpoint
ALTER TABLE "owner_proofs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "owner_proofs" ADD CONSTRAINT "owner_proofs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "owner_proofs_user_idx" ON "owner_proofs" USING btree ("user_id","status","proved_at" DESC NULLS LAST);--> statement-breakpoint
CREATE POLICY "Users read own owner proofs" ON "owner_proofs" AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));--> statement-breakpoint
CREATE POLICY "Service role full access on owner_proofs" ON "owner_proofs" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- The API writes; the owner only reads. Without this, Supabase's default grants would let the browser roles write,
-- with row level security as the only thing in the way.
REVOKE ALL ON public.owner_proofs FROM PUBLIC, anon;--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.owner_proofs FROM authenticated;--> statement-breakpoint
GRANT SELECT ON public.owner_proofs TO authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.owner_proofs TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new table until its next reload.
NOTIFY pgrst, 'reload schema';
