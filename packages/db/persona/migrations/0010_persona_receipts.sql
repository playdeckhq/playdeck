-- owner: persona
-- One row for each thing an owner or their persona decided (an approval given or declined, an app connected or
-- removed, something done by a rule). The rows of one owner form a hash chain, and each row's hash is handed to
-- the gateway's record, which is anchored on Concordium. So an owner can show later what was decided and when,
-- and nobody can change it quietly. What a receipt says never leaves this table.
-- Rollback: drop table public.persona_receipts.

CREATE TABLE "persona_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"decided_by" text NOT NULL,
	"outcome" text NOT NULL,
	"what" text NOT NULL,
	"detail" text,
	"app" text,
	"source" text,
	"prev_hash" text NOT NULL,
	"hash" text NOT NULL,
	"witnessed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "persona_receipts_user_seq_key" UNIQUE("user_id","seq"),
	CONSTRAINT "persona_receipts_user_source_key" UNIQUE("user_id","source"),
	CONSTRAINT "persona_receipts_hash_key" UNIQUE("hash"),
	CONSTRAINT "persona_receipts_kind_check" CHECK ("persona_receipts"."kind" in ('decision', 'permission', 'action')),
	CONSTRAINT "persona_receipts_decided_by_check" CHECK ("persona_receipts"."decided_by" in ('you', 'rule')),
	CONSTRAINT "persona_receipts_outcome_check" CHECK ("persona_receipts"."outcome" in ('done', 'declined', 'refused', 'failed')),
	CONSTRAINT "persona_receipts_seq_check" CHECK ("persona_receipts"."seq" >= 1)
);
--> statement-breakpoint
ALTER TABLE "persona_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "persona_receipts" ADD CONSTRAINT "persona_receipts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "persona_receipts_user_at_idx" ON "persona_receipts" USING btree ("user_id","at");--> statement-breakpoint
CREATE POLICY "Service role full access on persona_receipts" ON "persona_receipts" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: the API is the one reader and writer. Without this, Supabase's default grants would let the
-- browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.persona_receipts FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.persona_receipts TO service_role;
