-- Planes libres E1: el apunte de «cobro al vencer» (la dueña guarda su tarjeta y se cobra el día que termina su plan).
-- Aditiva: una tabla nueva y columnas nuevas con default; ninguna fila de hoy cambia de resultado. Nada se escribe mientras el
-- interruptor de planes libres esté apagado.

-- 1. Venue: sube cada vez que se guarda, cambia o quita la tarjeta (el apunte guarda la que vio).
ALTER TABLE "Venue" ADD COLUMN "revisionDeTarjeta" INTEGER NOT NULL DEFAULT 0;

-- 2. HybridPurchase: a qué apunte pertenece, si es el cobro automático (nunca «Pagar ahora») y su tope. Ninguna entra a las columnas
-- que hybrid_purchase_immutable_quote congela.
ALTER TABLE "HybridPurchase" ADD COLUMN "cobroAlVencerId" TEXT,
ADD COLUMN "cobroSinLaDuena" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "importeMaximoCents" INTEGER;

-- Un apunte lanza a lo más UN cobro automático; las compras de «Pagar ahora» (cobroSinLaDuena = false) no cuentan.
CREATE UNIQUE INDEX "HybridPurchase_un_cobro_automatico" ON "HybridPurchase"("cobroAlVencerId") WHERE "cobroSinLaDuena";

-- 3. El apunte.
CREATE TABLE "CobroAlVencer" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "estado" TEXT NOT NULL DEFAULT 'PENDIENTE',
    "planId" TEXT NOT NULL,
    "publicationId" TEXT NOT NULL,
    "intervalo" TEXT NOT NULL,
    "importeCents" INTEGER NOT NULL,
    "stripePaymentMethodId" TEXT NOT NULL,
    "tarjetaMarca" TEXT NOT NULL,
    "tarjetaUltimos4" TEXT NOT NULL,
    "setupIntentId" TEXT NOT NULL,
    "revisionDeTarjeta" INTEGER NOT NULL,
    "guardadaPorId" TEXT,
    "purchaseId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CobroAlVencer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CobroAlVencer_estado_check" CHECK (
        "estado" IN ('PENDIENTE', 'COBRANDO', 'HECHO', 'FALLO', 'VENCIDO', 'REVISAR', 'REEMPLAZADO', 'QUITADO')
    ),
    CONSTRAINT "CobroAlVencer_intervalo_check" CHECK ("intervalo" IN ('MONTHLY', 'YEARLY'))
);

CREATE UNIQUE INDEX "CobroAlVencer_setupIntentId_key" ON "CobroAlVencer"("setupIntentId");
CREATE UNIQUE INDEX "CobroAlVencer_purchaseId_key" ON "CobroAlVencer"("purchaseId");
CREATE INDEX "CobroAlVencer_estado_venueId_idx" ON "CobroAlVencer"("estado", "venueId");
-- Un solo apunte vivo por negocio; HECHO, FALLO, VENCIDO, REEMPLAZADO y QUITADO se quedan como historia.
CREATE UNIQUE INDEX "CobroAlVencer_uno_vivo" ON "CobroAlVencer"("venueId") WHERE "estado" IN ('PENDIENTE', 'COBRANDO', 'REVISAR');
ALTER TABLE "CobroAlVencer" ADD CONSTRAINT "CobroAlVencer_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. hybrid_grant_origin_guard (decisión 4). Reemplaza la definición de 20261215170000, única vigente. Las dos reglas siguen igual
-- (origen pagado y origen local) con una sola excepción: un contrato con planId (plan nuevo) acepta concesiones hasta el fin de su
-- periodo + 3 días de gracia. El contrato clásico (planId nulo) sigue sin pasar de `p."endsAt"`. El trigger ya apunta a la función
-- por nombre.
CREATE OR REPLACE FUNCTION hybrid_grant_origin_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."contractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "HybridContract" c JOIN "HybridPaymentPeriod" p ON p."stripeSubscriptionId" = c."stripeSubscriptionId"
    WHERE c.id = NEW."contractId" AND p.id = NEW."paymentPeriodId" AND c."venueId" = NEW."venueId" AND p."venueId" = NEW."venueId"
      AND NEW."startsAt" >= p."startsAt"
      AND (NEW."endsAt" <= p."endsAt" OR (c."planId" IS NOT NULL AND NEW."endsAt" <= p."endsAt" + interval '3 days'))
  ) THEN RAISE EXCEPTION 'CapabilityGrant paid origin mismatch'; END IF;
  IF NEW."localContractId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ContratoLocal" l WHERE l.id = NEW."localContractId" AND l."venueId" = NEW."venueId"
  ) THEN RAISE EXCEPTION 'CapabilityGrant local origin mismatch'; END IF;
  RETURN NEW;
END $$;
