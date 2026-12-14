-- Planes libres, B1: contratos locales (prueba, prepago, cortesía y prórroga) y el origen local de las concesiones.
-- Aditiva: ninguna fila de hoy cambia; las columnas nuevas nacen nulas.

-- HybridContract: identidad comercial v2, congelada al aprovisionar (null en los contratos clásicos).
ALTER TABLE "HybridContract" ADD COLUMN "ofertaNumero" INTEGER,
ADD COLUMN "planId" TEXT,
ADD COLUMN "seatCap" INTEGER;

-- HybridPaymentPeriod: último veredicto de la entrega (inválido = sellado con la primera fecha; válido otra vez = null).
-- hybrid_period_immutable_guard no la incluye: se puede escribir sobre un periodo ya existente.
ALTER TABLE "HybridPaymentPeriod" ADD COLUMN "revertidoAt" TIMESTAMP(3);

CREATE TABLE "ContratoLocal" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "tipo" TEXT NOT NULL,
    "prorrogaDe" TEXT,
    "planId" TEXT NOT NULL,
    "ofertaNumero" INTEGER NOT NULL,
    "featureCodes" TEXT[],
    "seatCap" INTEGER,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "clientKey" TEXT,
    "creadoPorId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContratoLocal_pkey" PRIMARY KEY ("id"),
    -- Decisión 6: sólo acceso, nunca cobertura pagada.
    CONSTRAINT "ContratoLocal_tipo_check" CHECK ("tipo" IN ('PRUEBA', 'PREPAGO', 'CORTESIA', 'PRORROGA')),
    CONSTRAINT "ContratoLocal_prorroga_check" CHECK (("tipo" = 'PRORROGA') = ("prorrogaDe" IS NOT NULL)),
    CONSTRAINT "ContratoLocal_window_check" CHECK ("endsAt" > "startsAt")
);

CREATE INDEX "ContratoLocal_venueId_endedAt_endsAt_idx" ON "ContratoLocal"("venueId", "endedAt", "endsAt");
CREATE UNIQUE INDEX "ContratoLocal_venueId_clientKey_key" ON "ContratoLocal"("venueId", "clientKey");
-- R2: una sola prueba por negocio, para siempre.
CREATE UNIQUE INDEX "ContratoLocal_una_prueba_por_negocio" ON "ContratoLocal"("venueId") WHERE "tipo" = 'PRUEBA';
ALTER TABLE "ContratoLocal" ADD CONSTRAINT "ContratoLocal_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CapabilityGrant: el origen local. Nunca junto al híbrido (ni contractId ni paymentPeriodId); el par pagado sigue igual.
ALTER TABLE "CapabilityGrant" ADD COLUMN "localContractId" TEXT;
CREATE INDEX "CapabilityGrant_localContractId_idx" ON "CapabilityGrant"("localContractId");
ALTER TABLE "CapabilityGrant" ADD CONSTRAINT "CapabilityGrant_localContractId_fkey" FOREIGN KEY ("localContractId") REFERENCES "ContratoLocal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CapabilityGrant" ADD CONSTRAINT "CapabilityGrant_local_o_hibrido" CHECK ("localContractId" IS NULL OR ("contractId" IS NULL AND "paymentPeriodId" IS NULL));

-- Reemplaza la función de 20260927170000 (única definición previa): la regla del origen pagado queda igual y se suma la del
-- origen local (su contrato es del mismo negocio). El trigger ya apunta a esta función por nombre.
CREATE OR REPLACE FUNCTION hybrid_grant_origin_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."contractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "HybridContract" c JOIN "HybridPaymentPeriod" p ON p."stripeSubscriptionId" = c."stripeSubscriptionId"
    WHERE c.id = NEW."contractId" AND p.id = NEW."paymentPeriodId" AND c."venueId" = NEW."venueId" AND p."venueId" = NEW."venueId"
      AND NEW."startsAt" >= p."startsAt" AND NEW."endsAt" <= p."endsAt"
  ) THEN RAISE EXCEPTION 'CapabilityGrant paid origin mismatch'; END IF;
  IF NEW."localContractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ContratoLocal" l WHERE l.id = NEW."localContractId" AND l."venueId" = NEW."venueId"
  ) THEN RAISE EXCEPTION 'CapabilityGrant local origin mismatch'; END IF;
  RETURN NEW;
END $$;
