-- hz:47a60776:D7 · iniciar un descanso sin internet: se guarda cada toque y los renglones se calculan. Sólo agrega; nada de hoy cambia.
CREATE TYPE "TipoDeToqueDeDescanso" AS ENUM ('INICIO', 'REGRESO', 'GERENTE');

CREATE TABLE "toques_de_descanso" (
    "id" TEXT NOT NULL,
    "llave" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "tipo" "TipoDeToqueDeDescanso" NOT NULL,
    "hora" TIMESTAMP(3) NOT NULL,
    "horaDelAparato" BOOLEAN NOT NULL DEFAULT false,
    "nombra" TEXT,
    "cuenta" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "toques_de_descanso_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "toques_de_descanso_llave_key" ON "toques_de_descanso"("llave");
CREATE INDEX "toques_de_descanso_staffId_venueId_hora_idx" ON "toques_de_descanso"("staffId", "venueId", "hora");
CREATE INDEX "toques_de_descanso_venueId_idx" ON "toques_de_descanso"("venueId");

ALTER TABLE "toques_de_descanso" ADD CONSTRAINT "toques_de_descanso_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "toques_de_descanso" ADD CONSTRAINT "toques_de_descanso_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
