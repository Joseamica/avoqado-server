-- Planes libres B4 (P5): el plan de cada negocio con contratos nuevos, como lo leyó la última pasada del conciliador, para las listas,
-- los filtros y los envíos del equipo de Avoqado. Aditiva: una tabla nueva y vacía; la llena la primera pasada.
CREATE TABLE "FotoDelPlan" (
    "venueId" TEXT NOT NULL,
    "leidaEn" TIMESTAMP(3) NOT NULL,
    "legible" BOOLEAN NOT NULL,
    "nivel" TEXT,
    "planId" TEXT,
    "nombre" TEXT,
    "condicion" TEXT,
    "yaPago" BOOLEAN NOT NULL,
    "cobroTipo" TEXT,
    "cobroPlanId" TEXT,
    "cobroNombre" TEXT,
    "cobroNivel" TEXT,
    "cobroIntervalo" TEXT,
    "cobroCents" INTEGER,
    "cobroEstado" TEXT,

    CONSTRAINT "FotoDelPlan_pkey" PRIMARY KEY ("venueId")
);

ALTER TABLE "FotoDelPlan" ADD CONSTRAINT "FotoDelPlan_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
