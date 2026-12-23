-- Planes editables B3: el aviso interno de cada mañana con las altas a medias (un renglón por día y destinatario).
-- CreateTable
CREATE TABLE "AvisoAltasAMedias" (
    "day" TEXT NOT NULL,
    "correo" TEXT NOT NULL,
    "modo" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AvisoAltasAMedias_pkey" PRIMARY KEY ("day","correo")
);
