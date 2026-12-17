-- Planes libres C3: el pago de un plan por SPEI. Cada aviso es un IntentoDePago con su cotización congelada (decide el importe; nadie
-- lo recalcula al confirmar), y los comprobantes que sube la dueña cuelgan de él. Y la FK del abono hacia su intento (Fallo #1: una
-- sola, la de DepositoRecibido.intentoId; registradoEnIntentoId se queda sin FK).
-- Aditiva: dos tablas nuevas y una FK sobre una columna que hoy no tiene intentos (el registro de abonos no se ha estrenado).

-- 1. El aviso de pago.
CREATE TABLE "IntentoDePago" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "motivo" TEXT NOT NULL,
    "estado" TEXT NOT NULL DEFAULT 'INSTRUIDO',
    "cotizacion" JSONB,
    "importeCents" INTEGER,
    "origenContratoId" TEXT,
    "keepStaffVenueIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "ligadoAId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "creadoPorId" TEXT,
    "contratoId" TEXT,
    "cerradoPorId" TEXT,
    "cerradoEn" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntentoDePago_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntentoDePago_motivo_check" CHECK ("motivo" IN ('NUEVO', 'RENOVAR', 'CAMBIO', 'SIN_INSTRUCCION')),
    CONSTRAINT "IntentoDePago_estado_check" CHECK (
        "estado" IN ('INSTRUIDO', 'AVISADO', 'CONFIRMADO', 'NO_LLEGO', 'EN_DEVOLUCION', 'DEVUELTO', 'LIGADO')
    ),
    -- Todo aviso con instrucción nace con su cotización y un importe que cobrar; uno SIN_INSTRUCCION la recibe después (C5).
    -- «IS NOT NULL» explícito: un NULL > 0 da NULL y un CHECK con NULL pasa.
    CONSTRAINT "IntentoDePago_cotizacion_check" CHECK (
        "motivo" = 'SIN_INSTRUCCION' OR ("cotizacion" IS NOT NULL AND "importeCents" IS NOT NULL AND "importeCents" > 0)
    ),
    -- La cotización es un objeto (no un arreglo, un texto ni un número).
    CONSTRAINT "IntentoDePago_cotizacion_objeto_check" CHECK ("cotizacion" IS NULL OR jsonb_typeof("cotizacion") = 'object'),
    -- Con las dos, el importe de la cotización ES el de la columna: el mismo número JSON (falta o texto no cuentan como igual).
    CONSTRAINT "IntentoDePago_importe_check" CHECK (
        "cotizacion" IS NULL OR "importeCents" IS NULL OR ("cotizacion" -> 'importeCents') IS NOT DISTINCT FROM to_jsonb("importeCents")
    ),
    -- LIGADO dice a qué intento, y sólo LIGADO lo dice.
    CONSTRAINT "IntentoDePago_ligado_check" CHECK (("estado" = 'LIGADO') = ("ligadoAId" IS NOT NULL))
);

CREATE UNIQUE INDEX "IntentoDePago_folio_key" ON "IntentoDePago"("folio");
CREATE UNIQUE INDEX "IntentoDePago_contratoId_key" ON "IntentoDePago"("contratoId");
CREATE INDEX "IntentoDePago_venueId_estado_createdAt_idx" ON "IntentoDePago"("venueId", "estado", "createdAt");
CREATE INDEX "IntentoDePago_estado_updatedAt_id_idx" ON "IntentoDePago"("estado", "updatedAt", "id");
ALTER TABLE "IntentoDePago" ADD CONSTRAINT "IntentoDePago_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Los comprobantes de «Ya te pagué». La llave del negocio y su clientKey: el reenvío del mismo aviso no crea otro.
CREATE TABLE "ComprobanteDePago" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "intentoId" TEXT NOT NULL,
    "clientKey" TEXT NOT NULL,
    "archivoPath" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "montoCents" INTEGER NOT NULL,
    "banco" TEXT NOT NULL,
    "cuentaOrigen" TEXT NOT NULL,
    "fechaOperacion" DATE NOT NULL,
    "creadoPorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComprobanteDePago_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ComprobanteDePago_venueId_clientKey_key" ON "ComprobanteDePago"("venueId", "clientKey");
CREATE INDEX "ComprobanteDePago_intentoId_idx" ON "ComprobanteDePago"("intentoId");
ALTER TABLE "ComprobanteDePago" ADD CONSTRAINT "ComprobanteDePago_intentoId_fkey" FOREIGN KEY ("intentoId") REFERENCES "IntentoDePago"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. El abono aplicado a un plan (o devuelto de un aviso) apunta a un intento que existe.
ALTER TABLE "DepositoRecibido" ADD CONSTRAINT "DepositoRecibido_intentoId_fkey" FOREIGN KEY ("intentoId") REFERENCES "IntentoDePago"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
