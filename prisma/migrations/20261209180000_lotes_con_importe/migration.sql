-- «Lotes con importe» (hz:77bc0e80:D41, F1, T2), 1 de 5: la tabla del interruptor con su fila «lotes». SÓLO agrega, sin carga: el
-- importe de los lotes lo carga la tarea de encendido, no estas migraciones. Con el interruptor apagado el servidor responde exactamente
-- lo de hoy. Las columnas nuevas van en las cuatro migraciones siguientes, una tabla por archivo; esta no altera ninguna tabla.

-- CreateTable
CREATE TABLE "ValuationSwitch" (
    "id" TEXT NOT NULL,
    "loadedAt" TIMESTAMPTZ(3),
    "boletoHasta" TIMESTAMPTZ(3),
    "rescateEn" TIMESTAMPTZ(3),

    CONSTRAINT "ValuationSwitch_pkey" PRIMARY KEY ("id")
);

-- La única fila de esta fase: el interruptor «lotes», con las tres fechas nulas (la fila «deuda» llega en F4).
INSERT INTO "ValuationSwitch" ("id") VALUES ('lotes') ON CONFLICT DO NOTHING;
