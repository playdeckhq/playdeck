-- owner: persona
-- What a persona learned from its owner: lessons about how they write (from their edits to its drafts), and each
-- owner's memory key, sealed by the vault so only the vault can open it. Both are backend only, like
-- persona_memory_vectors: the API reads and writes them, the browser roles never reach them.
-- Rollback: drop table public.persona_lessons; drop table public.persona_memory_keys.

CREATE TABLE "persona_lessons" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"rule" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"evidence" integer DEFAULT 0 NOT NULL,
	"sealed" text NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "persona_lessons_user_rule_key" UNIQUE("user_id","rule"),
	CONSTRAINT "persona_lessons_status_check" CHECK ("persona_lessons"."status" in ('proposed', 'kept', 'removed')),
	CONSTRAINT "persona_lessons_evidence_check" CHECK ("persona_lessons"."evidence" >= 0)
);
--> statement-breakpoint
ALTER TABLE "persona_lessons" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "persona_memory_keys" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"wrapped" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "persona_memory_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "persona_lessons" ADD CONSTRAINT "persona_lessons_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "persona_memory_keys" ADD CONSTRAINT "persona_memory_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "persona_lessons_user_first_seen_idx" ON "persona_lessons" USING btree ("user_id","first_seen" DESC NULLS FIRST);--> statement-breakpoint
CREATE POLICY "Service role full access on persona_lessons" ON "persona_lessons" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
CREATE POLICY "Service role full access on persona_memory_keys" ON "persona_memory_keys" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));--> statement-breakpoint
-- Backend only: without this, Supabase's default grants would let the browser roles reach the tables, with row level
-- security as the only thing in the way.
REVOKE ALL ON public.persona_lessons FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.persona_lessons TO service_role;--> statement-breakpoint
REVOKE ALL ON public.persona_memory_keys FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.persona_memory_keys TO service_role;
