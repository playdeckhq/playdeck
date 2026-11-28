-- owner: persona
-- EUDemo, a test euro token on Concordium testnet (a protocol-level token, 6 decimals), next to CCD: a budget may be
-- in either unit, and an owner may price a call in either or both. Amounts stay whole numbers of the unit's smallest
-- part (a millionth), in the existing *_micro_ccd columns for budgets and spends and a new column for the price.
-- Rollback: alter table public.persona_concordium drop constraint persona_concordium_price_eudemo_check, drop column
-- price_eudemo; delete EUDemo budgets, then put back persona_budgets_asset_check as "asset" = 'CCD'.

ALTER TABLE "persona_budgets" DROP CONSTRAINT "persona_budgets_asset_check";--> statement-breakpoint
ALTER TABLE "persona_concordium" ADD COLUMN "price_eudemo" bigint;--> statement-breakpoint
ALTER TABLE "persona_concordium" ADD CONSTRAINT "persona_concordium_price_eudemo_check" CHECK ("persona_concordium"."price_eudemo" is null or "persona_concordium"."price_eudemo" between 1 and 1000000000);--> statement-breakpoint
ALTER TABLE "persona_budgets" ADD CONSTRAINT "persona_budgets_asset_check" CHECK ("persona_budgets"."asset" in ('CCD', 'EUDemo'));--> statement-breakpoint
-- PostgREST caches the schema; without this the API would not see the new column until its next reload.
NOTIFY pgrst, 'reload schema';
