-- Correos de los 30 días de prueba (hz:7ec64f51:D3): cada fila aparta un correo antes de mandarlo.
-- Aditiva: una tabla nueva y vacía, sin tocar ninguna fila de hoy.
CREATE TABLE "CorreoDeLaPrueba" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "etapa" TEXT NOT NULL,
    "correo" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "dia" TEXT NOT NULL,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "enviadoEn" TIMESTAMP(3),

    CONSTRAINT "CorreoDeLaPrueba_pkey" PRIMARY KEY ("id")
);

-- Cada etapa, una vez por negocio.
CREATE UNIQUE INDEX "CorreoDeLaPrueba_venueId_etapa_key" ON "CorreoDeLaPrueba"("venueId", "etapa");
-- Un destinatario, uno al día (también quien tiene varios negocios).
CREATE UNIQUE INDEX "CorreoDeLaPrueba_email_dia_key" ON "CorreoDeLaPrueba"("email", "dia");

ALTER TABLE "CorreoDeLaPrueba" ADD CONSTRAINT "CorreoDeLaPrueba_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
