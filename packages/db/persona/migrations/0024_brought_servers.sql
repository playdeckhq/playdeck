-- owner: persona
-- Outside MCP servers an owner brought in (services/api/agent/brought_servers.py): the server, what it said about
-- itself, who stands behind it, and the owner's rule (ask every time, spend limit 0, an off switch). Each call the
-- persona asks for is a pending_approvals row and a receipt, not a row here.
-- Rollback: drop table public.brought_servers.

CREATE TABLE "brought_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"host" text NOT NULL,
	"name" text NOT NULL,
	"title" text,
	"server_version" text,
	"protocol_version" text NOT NULL,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"standing" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rule" text DEFAULT 'ask' NOT NULL,
	"spend_limit_micro_ccd" bigint DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "brought_servers_user_url_key" UNIQUE("user_id","url"),
	CONSTRAINT "brought_servers_url_check" CHECK ("brought_servers"."url" like 'https://%' and char_length("brought_servers"."url") <= 2048),
	CONSTRAINT "brought_servers_rule_check" CHECK ("brought_servers"."rule" in ('ask')),
	CONSTRAINT "brought_servers_spend_check" CHECK ("brought_servers"."spend_limit_micro_ccd" >= 0)
);
--> statement-breakpoint
ALTER TABLE "brought_servers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "brought_servers" ADD CONSTRAINT "brought_servers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "brought_servers_user_idx" ON "brought_servers" USING btree ("user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE POLICY "Service role full access on brought_servers" ON "brought_servers" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only, like agent_gates: without this, Supabase's default grants would let the browser roles reach the
-- table, with row level security as the only thing in the way.
REVOKE ALL ON public.brought_servers FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.brought_servers TO service_role;--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new table until its next reload.
NOTIFY pgrst, 'reload schema';
