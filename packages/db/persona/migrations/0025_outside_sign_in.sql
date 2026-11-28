-- owner: persona
-- An owner's sign-in to an outside MCP server that asks for one (services/api/agent/outside_sign_in.py). "sign_in"
-- says where it stands and how to sign in (the server's metadata, the client Playdeck signs in as, a started sign-in's
-- state hash); it holds no secret and is what the owner sees of it. The tokens and a client secret are sealed with
-- TOKEN_ENCRYPTION_KEY (services/token_crypto.py) and bound to the owner and the server's row. A server that never
-- asked for a sign-in keeps all three null.
-- Rollback: alter table public.brought_servers drop constraint brought_servers_sign_in_tokens_sealed_check,
-- drop constraint brought_servers_sign_in_client_secret_sealed_check, drop column sign_in_client_secret,
-- drop column sign_in_tokens, drop column sign_in.

ALTER TABLE "brought_servers" ADD COLUMN "sign_in" jsonb;--> statement-breakpoint
ALTER TABLE "brought_servers" ADD COLUMN "sign_in_tokens" text;--> statement-breakpoint
ALTER TABLE "brought_servers" ADD COLUMN "sign_in_client_secret" text;--> statement-breakpoint
-- Only sealed values are written, so a token or secret in the clear is refused by the table as well as the API.
ALTER TABLE "brought_servers" ADD CONSTRAINT "brought_servers_sign_in_tokens_sealed_check" CHECK ("brought_servers"."sign_in_tokens" is null or "brought_servers"."sign_in_tokens" like 'enc:v1:%');--> statement-breakpoint
ALTER TABLE "brought_servers" ADD CONSTRAINT "brought_servers_sign_in_client_secret_sealed_check" CHECK ("brought_servers"."sign_in_client_secret" is null or "brought_servers"."sign_in_client_secret" like 'enc:v1:%');--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new columns until its next reload.
NOTIFY pgrst, 'reload schema';
