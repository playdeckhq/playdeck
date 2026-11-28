-- owner: persona
-- Spending inside limits (services/api/agent/budgets.py): budgets the owner gives their persona, each spend the
-- persona asks for, and the passkeys the owner approves spends with. The API writes through the service role; the
-- owner reads their own rows through RLS.
-- Rollback: drop table public.persona_spend_requests; drop table public.persona_passkeys; drop table public.persona_budgets.

CREATE TABLE "persona_budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"task_id" text,
	"cap_micro_ccd" bigint NOT NULL,
	"asset" text DEFAULT 'CCD' NOT NULL,
	"payees" text[] DEFAULT '{}'::text[] NOT NULL,
	"verified_only" boolean DEFAULT true NOT NULL,
	"ask_above_micro_ccd" bigint DEFAULT 0 NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "persona_budgets_name_check" CHECK (char_length("persona_budgets"."name") between 1 and 80),
	CONSTRAINT "persona_budgets_cap_micro_ccd_check" CHECK ("persona_budgets"."cap_micro_ccd" between 1 and 1000000000),
	CONSTRAINT "persona_budgets_asset_check" CHECK ("persona_budgets"."asset" = 'CCD'),
	CONSTRAINT "persona_budgets_ask_above_micro_ccd_check" CHECK ("persona_budgets"."ask_above_micro_ccd" >= 0),
	CONSTRAINT "persona_budgets_status_check" CHECK ("persona_budgets"."status" in ('active', 'paused', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "persona_budgets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "persona_passkeys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"public_key" text NOT NULL,
	"sign_count" bigint DEFAULT 0 NOT NULL,
	"rp_id" text NOT NULL,
	"transports" text[] DEFAULT '{}'::text[] NOT NULL,
	"label" text DEFAULT 'This device' NOT NULL,
	"in_vault" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "persona_passkeys_credential_id_key" UNIQUE("credential_id")
);
--> statement-breakpoint
ALTER TABLE "persona_passkeys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "persona_spend_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"budget_id" uuid,
	"url" text NOT NULL,
	"host" text NOT NULL,
	"payee" text NOT NULL,
	"payer" text,
	"asset" text DEFAULT 'CCD' NOT NULL,
	"amount_micro_ccd" bigint NOT NULL,
	"request" jsonb NOT NULL,
	"hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approval" jsonb,
	"passkey_id" text,
	"approved_at" timestamp with time zone,
	"receipt_hash" text,
	"tx_hash" text,
	"memo" text,
	"result_body" text,
	"delivered_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "persona_spend_requests_hash_key" UNIQUE("hash"),
	CONSTRAINT "persona_spend_requests_amount_micro_ccd_check" CHECK ("persona_spend_requests"."amount_micro_ccd" > 0),
	CONSTRAINT "persona_spend_requests_status_check" CHECK ("persona_spend_requests"."status" in ('pending', 'approved', 'paying', 'paid', 'declined', 'refused', 'expired', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "persona_spend_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "persona_budgets" ADD CONSTRAINT "persona_budgets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "persona_passkeys" ADD CONSTRAINT "persona_passkeys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "persona_spend_requests" ADD CONSTRAINT "persona_spend_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "persona_spend_requests" ADD CONSTRAINT "persona_spend_requests_budget_id_fkey" FOREIGN KEY ("budget_id") REFERENCES "public"."persona_budgets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "persona_budgets_user_idx" ON "persona_budgets" USING btree ("user_id","status","ends_at");--> statement-breakpoint
CREATE INDEX "persona_passkeys_user_idx" ON "persona_passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "persona_spend_requests_user_idx" ON "persona_spend_requests" USING btree ("user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "persona_spend_requests_budget_idx" ON "persona_spend_requests" USING btree ("budget_id","status");--> statement-breakpoint
CREATE INDEX "persona_spend_requests_payer_idx" ON "persona_spend_requests" USING btree ("payer","status");--> statement-breakpoint
CREATE POLICY "Users read own budgets" ON "persona_budgets" AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));--> statement-breakpoint
CREATE POLICY "Service role full access on persona_budgets" ON "persona_budgets" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text));--> statement-breakpoint
CREATE POLICY "Users read own passkeys" ON "persona_passkeys" AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));--> statement-breakpoint
CREATE POLICY "Service role full access on persona_passkeys" ON "persona_passkeys" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text));--> statement-breakpoint
CREATE POLICY "Users read own spend requests" ON "persona_spend_requests" AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));--> statement-breakpoint
CREATE POLICY "Service role full access on persona_spend_requests" ON "persona_spend_requests" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text));