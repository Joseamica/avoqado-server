-- hz:dffff673:D9: un guardado del panel se hace una sola vez. Sólo agrega.
CREATE TABLE "panel_envios" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "arranque" TEXT NOT NULL,
    "status" INTEGER,
    "tipo" TEXT,
    "cuerpo" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "panel_envios_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "panel_envios_createdAt_idx" ON "panel_envios"("createdAt");
