-- Planes libres D1: los correos del plan (AvisoDelPlan) y el conteo de toques a funciones cerradas (ToqueDeFuncionCerrada).
-- Aditiva: dos tablas nuevas, sin tocar ninguna fila de hoy.

-- 1. El correo del plan. La llave (negocio, tipo, fecha) impide mandar dos veces el mismo aviso; DESCARTADO = al ir a mandarlo ya no aplicaba.
CREATE TABLE "AvisoDelPlan" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "tipo" TEXT NOT NULL,
    "paraFecha" TIMESTAMP(3) NOT NULL,
    "estado" TEXT NOT NULL DEFAULT 'PENDIENTE',
    "intentos" INTEGER NOT NULL DEFAULT 0,
    "reclamadoEn" TIMESTAMP(3),
    "enviadoEn" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AvisoDelPlan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AvisoDelPlan_tipo_check" CHECK (
        "tipo" IN ('VENCE_7D', 'VENCE_1D', 'VENCE_HOY', 'PASO_A_GRATIS', 'GRATIS_7D', 'COBRO_FALLIDO', 'IMPORTE_CAMBIO')
    ),
    CONSTRAINT "AvisoDelPlan_estado_check" CHECK ("estado" IN ('PENDIENTE', 'ENVIADO', 'FALLIDO', 'DESCARTADO')),
    CONSTRAINT "AvisoDelPlan_intentos_check" CHECK ("intentos" >= 0)
);

CREATE UNIQUE INDEX "AvisoDelPlan_venueId_tipo_paraFecha_key" ON "AvisoDelPlan"("venueId", "tipo", "paraFecha");
-- El reintento de los pendientes y «7 días después de pasar a Gratis» leen por estos dos, con tope.
CREATE INDEX "AvisoDelPlan_estado_createdAt_idx" ON "AvisoDelPlan"("estado", "createdAt");
CREATE INDEX "AvisoDelPlan_tipo_paraFecha_idx" ON "AvisoDelPlan"("tipo", "paraFecha");
ALTER TABLE "AvisoDelPlan" ADD CONSTRAINT "AvisoDelPlan_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2. Cada toque a una función que el plan no incluye (se cuenta; no lleva ActivityLog).
CREATE TABLE "ToqueDeFuncionCerrada" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "featureCode" TEXT NOT NULL,
    "staffId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ToqueDeFuncionCerrada_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ToqueDeFuncionCerrada_venueId_createdAt_idx" ON "ToqueDeFuncionCerrada"("venueId", "createdAt");
ALTER TABLE "ToqueDeFuncionCerrada" ADD CONSTRAINT "ToqueDeFuncionCerrada_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
