-- hz:456f47b2:D2 — lo que ya se le avisó a Meta (Conversions API): una fila por organización y evento.
-- Tabla nueva y vacía: crearla no bloquea nada.

-- CreateTable
CREATE TABLE "MetaConversion" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "eventTime" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaConversion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MetaConversion_organizationId_event_key" ON "MetaConversion"("organizationId", "event");

-- AddForeignKey
ALTER TABLE "MetaConversion" ADD CONSTRAINT "MetaConversion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
