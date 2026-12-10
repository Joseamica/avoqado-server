-- hz:de3ca3e4:D1 (salida A): el número de las cajas de cada sucursal (`subirVersionDeCajas`). Nueva y vacía: nace con el primer
-- cambio de cada sucursal. Sin llave foránea a "Venue" a propósito (Codex plan r1 #2).
CREATE TABLE "CashRegisterStateVersion" (
    "venueId" TEXT NOT NULL,
    "version" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashRegisterStateVersion_pkey" PRIMARY KEY ("venueId")
);
