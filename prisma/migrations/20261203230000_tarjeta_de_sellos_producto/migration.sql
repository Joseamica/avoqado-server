-- Tarjeta de sellos, fase 1: qué da sello y qué producto o categoría se regala.
-- Sólo columnas nuevas con valor por omisión: nada se borra ni se renombra, y los negocios de hoy siguen igual
-- (listas vacías = toda venta con cliente suma; sin categoría de premio ni partes = el premio de siempre).

-- AlterTable
ALTER TABLE "LoyaltyConfig" ADD COLUMN     "stampEarnCategoryIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "stampEarnCategoryProductIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "stampEarnProductIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "stampRewardCategoryId" TEXT;

-- AlterTable
ALTER TABLE "StampReward" ADD COLUMN     "parts" JSONB;
