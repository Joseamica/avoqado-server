-- hz:126035cb:D20: una función comprada aparte conserva 3 días su acceso mientras se cobra su renovación, como los planes nuevos, y tiene su
-- propio correo si el banco la rechaza. No toca filas. Sólo permite más que antes: el SERVIDOR anterior sigue funcionando con ella.
--
-- Para regresar a la definición anterior, EN ESTE ORDEN y con el SERVIDOR anterior ya publicado (al revés, la función o el candado
-- rechazan las filas que quedaron, y fallan las entregas y las bajas de esas compras):
--   1. recortar las concesiones que pasan del fin de su periodo:
--        UPDATE "CapabilityGrant" g SET "endsAt" = p."endsAt" FROM "HybridPaymentPeriod" p, "HybridContract" c
--        WHERE p.id = g."paymentPeriodId" AND c.id = g."contractId" AND c."planId" IS NULL AND g."endsAt" > p."endsAt";
--   2. quitar los avisos nuevos: DELETE FROM "AvisoDelPlan" WHERE tipo = 'COBRO_FALLIDO_SUELTA';
--   3. volver a crear `hybrid_grant_origin_guard` como en 20261219000000 y el candado `AvisoDelPlan_tipo_check` como en 20261218200000.

-- 1. La misma función de 20261219000000, única vigente. Cambia una condición: los 3 días valen para todo contrato, no sólo con `planId`.
CREATE OR REPLACE FUNCTION hybrid_grant_origin_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."contractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "HybridContract" c JOIN "HybridPaymentPeriod" p ON p."stripeSubscriptionId" = c."stripeSubscriptionId"
    WHERE c.id = NEW."contractId" AND p.id = NEW."paymentPeriodId" AND c."venueId" = NEW."venueId" AND p."venueId" = NEW."venueId"
      AND NEW."startsAt" >= p."startsAt" AND NEW."endsAt" <= p."endsAt" + interval '3 days'
  ) THEN RAISE EXCEPTION 'CapabilityGrant paid origin mismatch'; END IF;
  IF NEW."localContractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ContratoLocal" l WHERE l.id = NEW."localContractId" AND l."venueId" = NEW."venueId"
  ) THEN RAISE EXCEPTION 'CapabilityGrant local origin mismatch'; END IF;
  RETURN NEW;
END $$;

-- 2. El correo propio. No reúsa COBRO_FALLIDO: ese tipo es la prueba de que se rechazó el PLAN (`planQueManda.ts`).
ALTER TABLE "AvisoDelPlan" DROP CONSTRAINT "AvisoDelPlan_tipo_check";
ALTER TABLE "AvisoDelPlan" ADD CONSTRAINT "AvisoDelPlan_tipo_check" CHECK (
    "tipo" IN ('VENCE_7D', 'VENCE_1D', 'VENCE_HOY', 'PASO_A_GRATIS', 'GRATIS_7D', 'COBRO_FALLIDO', 'IMPORTE_CAMBIO', 'COBRO_FALLIDO_SUELTA')
);
