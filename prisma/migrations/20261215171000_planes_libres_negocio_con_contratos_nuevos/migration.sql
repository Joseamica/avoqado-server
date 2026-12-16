-- Planes libres (D8, parada 6 «A»): el negocio dice en su propia fila si alguna vez tuvo un contrato nuevo. Aditiva: con un valor por
-- defecto constante no reescribe la tabla. El llenado marca a los que ya tienen uno (ninguno en producción: el interruptor está apagado).
ALTER TABLE "Venue" ADD COLUMN "conContratosNuevos" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Venue" v SET "conContratosNuevos" = true
WHERE EXISTS (SELECT 1 FROM "ContratoLocal" c WHERE c."venueId" = v."id")
   OR EXISTS (SELECT 1 FROM "HybridContract" h WHERE h."venueId" = v."id" AND h."planId" IS NOT NULL);
