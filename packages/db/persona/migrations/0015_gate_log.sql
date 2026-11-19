-- owner: persona
-- Written and read by the gateway alone.
-- The gate's record as table rows: one line per row, in the order they were added. Used where the gateway runs
-- without a disk of its own (a container on a managed platform); on a server the same lines go to a file.
-- Rollback: drop table public.gate_log.

CREATE TABLE "gate_log" (
	"position" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "gate_log_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"line" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gate_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "gate_log_name_position_idx" ON "gate_log" USING btree ("name","position");--> statement-breakpoint
CREATE POLICY "Service role full access on gate_log" ON "gate_log" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));
--> statement-breakpoint
-- Backend only: the gateway writes and reads the record with the service role. Without this, Supabase's default
-- grants would let the browser roles reach the table, with row level security as the only thing in the way.
REVOKE ALL ON public.gate_log FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT ON public.gate_log TO service_role;--> statement-breakpoint
GRANT USAGE ON SEQUENCE public.gate_log_position_seq TO service_role;
