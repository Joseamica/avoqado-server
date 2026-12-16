-- Planes libres C6b: conciliar cada PREPAGO con lo que Stripe ya cobró, y archivar los perfiles de Stripe retirados.
ALTER TABLE "Venue" ADD COLUMN "stripeCustomerIdsAnteriores" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "ContratoLocal" ADD COLUMN "conciliacionIntentadaEn" TIMESTAMP(3),
ADD COLUMN "conciliacionCursor" TEXT,
ADD COLUMN "conciliadoEn" TIMESTAMP(3);
