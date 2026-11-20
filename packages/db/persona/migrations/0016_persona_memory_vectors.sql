-- owner: persona
-- A persona's sealed memory: Mem0 facts, encrypted per owner by the API, with embeddings for recall.
-- Rollback: drop function public.match_persona_memory; drop table public.persona_memory_vectors.

-- Supabase keeps extensions in their own schema; the API reaches the table only through PostgREST and the function.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;--> statement-breakpoint
CREATE TABLE "persona_memory_vectors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"collection" text NOT NULL,
	"user_id" uuid NOT NULL,
	"embedding" extensions.vector(1024) NOT NULL,
	"sealed" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "persona_memory_vectors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "persona_memory_vectors" ADD CONSTRAINT "persona_memory_vectors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "persona_memory_vectors_user_collection_idx" ON "persona_memory_vectors" USING btree ("user_id","collection");--> statement-breakpoint
CREATE POLICY "Service role full access on persona_memory_vectors" ON "persona_memory_vectors" AS PERMISSIVE FOR ALL TO public USING ((auth.role() = 'service_role'::text)) WITH CHECK ((auth.role() = 'service_role'::text));
--> statement-breakpoint
-- Backend only, like persona_receipts: without this, Supabase's default grants would let the browser roles reach the
-- table, with row level security as the only thing in the way.
REVOKE ALL ON public.persona_memory_vectors FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.persona_memory_vectors TO service_role;--> statement-breakpoint
-- Recall for one owner: the rows nearest to the query by cosine distance, as a similarity from 0 to 1. The owner
-- filter is part of the query, so one owner's search can never return another owner's rows.
CREATE FUNCTION public.match_persona_memory(
	query_embedding extensions.vector(1024),
	match_user uuid,
	match_collection text,
	match_count integer
) RETURNS TABLE (id uuid, sealed text, similarity double precision)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
	SELECT v.id, v.sealed, 1 - (v.embedding <=> query_embedding) AS similarity
	FROM public.persona_memory_vectors v
	WHERE v.user_id = match_user AND v.collection = match_collection
	ORDER BY v.embedding <=> query_embedding
	LIMIT least(greatest(match_count, 1), 100);
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.match_persona_memory(extensions.vector, uuid, text, integer) FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.match_persona_memory(extensions.vector, uuid, text, integer) TO service_role;
