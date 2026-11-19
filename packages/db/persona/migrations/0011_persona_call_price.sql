-- owner: persona
-- What another agent pays for one call to a persona, set by the persona's owner. Null means calls are free.
-- The gateway asks for this amount before it passes a call on, and it is paid to the owner's Concordium account
-- (persona_concordium.owner_account). Whole micro CCD, so no price is ever rounded.
-- Rollback: alter table public.persona_concordium drop constraint persona_concordium_price_check, drop column price_micro_ccd.

ALTER TABLE "persona_concordium" ADD COLUMN "price_micro_ccd" bigint;--> statement-breakpoint
ALTER TABLE "persona_concordium" ADD CONSTRAINT "persona_concordium_price_check" CHECK ("persona_concordium"."price_micro_ccd" is null or "persona_concordium"."price_micro_ccd" between 1 and 1000000000);