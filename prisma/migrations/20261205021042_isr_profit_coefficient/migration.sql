-- hz:7dc9092c:D18 (D18b): coeficiente de utilidad de una sociedad, capturado por el contador «desde» un mes (LISR art. 14).
-- Tabla nueva: no toca filas existentes.
CREATE TABLE "IsrProfitCoefficient" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "rfc" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "profitCoefficient" DECIMAL(8,4) NOT NULL,
    "ptuPaidCents" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IsrProfitCoefficient_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IsrProfitCoefficient_organizationId_rfc_period_key" ON "IsrProfitCoefficient"("organizationId", "rfc", "period");
