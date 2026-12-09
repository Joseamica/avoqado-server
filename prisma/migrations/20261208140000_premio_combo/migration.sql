-- Tarjeta de sellos, fase 2 (hz:ca384958:D3): premio combo. Dos columnas nulas, sin default ni backfill.
ALTER TABLE "LoyaltyConfig" ADD COLUMN "stampRewardParts" JSONB;
ALTER TABLE "Order" ADD COLUMN "stampRewardRequest" JSONB;
