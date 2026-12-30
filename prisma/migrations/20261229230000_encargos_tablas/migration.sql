-- Encargos (trabajo a la medida), bloque 1a-1: ajustes y etapas de la sucursal, el encargo con sus piezas, las versiones de su
-- cotización y las fotos. Sólo agrega: ocho tablas y dos tipos nuevos; ninguna fila de hoy cambia y nadie los usa todavía.
-- Las llaves hacia "Venue", "Customer" y "Staff" detienen un instante las escrituras de esas tablas: si no consigue el candado en
-- 5 s, falla completa y se vuelve a correr.
-- Reversión (no se ejecuta):
--   ALTER TABLE "WorkOrder" DROP CONSTRAINT "WorkOrder_currentQuoteId_fkey", DROP CONSTRAINT "WorkOrder_acceptedQuoteId_fkey";
--   DROP TABLE "WorkOrderFile", "WorkOrderQuoteLine", "WorkOrderQuoteItem", "WorkOrderQuote", "WorkOrderItem", "WorkOrder",
--     "WorkOrderStage", "WorkOrderSettings";
--   DROP TYPE "WorkOrderAcceptedVia", "WorkOrderStatus";
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "WorkOrderStatus" AS ENUM ('QUOTED', 'ACCEPTED', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WorkOrderAcceptedVia" AS ENUM ('LINK', 'STAFF');

-- CreateTable
CREATE TABLE "WorkOrderSettings" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "preset" TEXT NOT NULL DEFAULT 'general',
    "itemNoun" TEXT NOT NULL DEFAULT 'pieza',
    "depositPercent" DECIMAL(5,2) NOT NULL DEFAULT 50,
    "markupPercent" DECIMAL(6,2) NOT NULL DEFAULT 30,
    "validityDays" INTEGER NOT NULL DEFAULT 7,
    "ivaTratamiento" "IvaTratamiento" NOT NULL DEFAULT 'IVA_16',
    "terms" TEXT,
    "howToPay" TEXT,
    "contactPhone" TEXT,
    "satProductKey" TEXT,
    "satUnitKey" TEXT,
    "fields" JSONB NOT NULL DEFAULT '[]',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkOrderSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderStage" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkOrderStage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrder" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT,
    "status" "WorkOrderStatus" NOT NULL DEFAULT 'QUOTED',
    "publicToken" TEXT NOT NULL,
    "altaKey" TEXT NOT NULL,
    "currentQuoteId" TEXT,
    "acceptedQuoteId" TEXT,
    "sellerStaffId" TEXT,
    "createdByStaffId" TEXT,
    "cancelledByStaffId" TEXT,
    "ivaTratamiento" "IvaTratamiento" NOT NULL,
    "promisedOn" DATE,
    "promisedTime" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderItem" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "stageId" TEXT,
    "addedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkOrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderQuote" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "ivaTratamiento" "IvaTratamiento" NOT NULL,
    "total" DECIMAL(10,2) NOT NULL,
    "depositAmount" DECIMAL(10,2) NOT NULL,
    "validUntil" DATE NOT NULL,
    "promisedOn" DATE,
    "promisedTime" TEXT,
    "terms" TEXT,
    "sentAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "acceptedVia" "WorkOrderAcceptedVia",
    "acceptedByName" TEXT,
    "acceptedByStaffId" TEXT,
    "createdByStaffId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkOrderQuote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderQuoteItem" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "total" DECIMAL(10,2) NOT NULL,
    "fields" JSONB NOT NULL,
    "photoIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "markupPercent" DECIMAL(6,2),
    "costLines" JSONB,

    CONSTRAINT "WorkOrderQuoteItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderQuoteLine" (
    "id" TEXT NOT NULL,
    "quoteItemId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "concept" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL,
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "satProductKey" TEXT,
    "satUnitKey" TEXT,

    CONSTRAINT "WorkOrderQuoteLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkOrderFile" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "clientKey" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdByStaffId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkOrderFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrderSettings_venueId_key" ON "WorkOrderSettings"("venueId");

-- CreateIndex
CREATE INDEX "WorkOrderStage_venueId_position_idx" ON "WorkOrderStage"("venueId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrder_publicToken_key" ON "WorkOrder"("publicToken");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrder_currentQuoteId_key" ON "WorkOrder"("currentQuoteId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrder_acceptedQuoteId_key" ON "WorkOrder"("acceptedQuoteId");

-- CreateIndex
CREATE INDEX "WorkOrder_venueId_status_promisedOn_idx" ON "WorkOrder"("venueId", "status", "promisedOn");

-- CreateIndex
CREATE INDEX "WorkOrder_venueId_createdAt_idx" ON "WorkOrder"("venueId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkOrder_customerId_idx" ON "WorkOrder"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrder_venueId_number_key" ON "WorkOrder"("venueId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrder_venueId_altaKey_key" ON "WorkOrder"("venueId", "altaKey");

-- CreateIndex
CREATE INDEX "WorkOrderItem_workOrderId_idx" ON "WorkOrderItem"("workOrderId");

-- CreateIndex
CREATE INDEX "WorkOrderItem_stageId_readyAt_idx" ON "WorkOrderItem"("stageId", "readyAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrderQuote_workOrderId_number_key" ON "WorkOrderQuote"("workOrderId", "number");

-- CreateIndex
CREATE INDEX "WorkOrderQuoteItem_itemId_idx" ON "WorkOrderQuoteItem"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrderQuoteItem_quoteId_itemId_key" ON "WorkOrderQuoteItem"("quoteId", "itemId");

-- CreateIndex
CREATE INDEX "WorkOrderQuoteLine_quoteItemId_idx" ON "WorkOrderQuoteLine"("quoteItemId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkOrderFile_itemId_clientKey_key" ON "WorkOrderFile"("itemId", "clientKey");

-- AddForeignKey
ALTER TABLE "WorkOrderSettings" ADD CONSTRAINT "WorkOrderSettings_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderStage" ADD CONSTRAINT "WorkOrderStage_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_currentQuoteId_fkey" FOREIGN KEY ("currentQuoteId") REFERENCES "WorkOrderQuote"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_acceptedQuoteId_fkey" FOREIGN KEY ("acceptedQuoteId") REFERENCES "WorkOrderQuote"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_sellerStaffId_fkey" FOREIGN KEY ("sellerStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_cancelledByStaffId_fkey" FOREIGN KEY ("cancelledByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderItem" ADD CONSTRAINT "WorkOrderItem_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderItem" ADD CONSTRAINT "WorkOrderItem_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "WorkOrderStage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuote" ADD CONSTRAINT "WorkOrderQuote_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuote" ADD CONSTRAINT "WorkOrderQuote_acceptedByStaffId_fkey" FOREIGN KEY ("acceptedByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuote" ADD CONSTRAINT "WorkOrderQuote_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuoteItem" ADD CONSTRAINT "WorkOrderQuoteItem_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "WorkOrderQuote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuoteItem" ADD CONSTRAINT "WorkOrderQuoteItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "WorkOrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderQuoteLine" ADD CONSTRAINT "WorkOrderQuoteLine_quoteItemId_fkey" FOREIGN KEY ("quoteItemId") REFERENCES "WorkOrderQuoteItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderFile" ADD CONSTRAINT "WorkOrderFile_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "WorkOrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkOrderFile" ADD CONSTRAINT "WorkOrderFile_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Un encargo tiene a lo más UN borrador (la versión sin mandar). Prisma no expresa índices parciales: va a mano.
CREATE UNIQUE INDEX "WorkOrderQuote_un_borrador" ON "WorkOrderQuote"("workOrderId") WHERE "sentAt" IS NULL;

-- Guarda el id de una ficha de cliente, así que lleva el disparador de las demás tablas (migración 20261218130000): si esa ficha se
-- juntó con otra, se guarda la que quedó.
CREATE TRIGGER "ficha_juntada_WorkOrder" BEFORE INSERT OR UPDATE OF "customerId" ON "WorkOrder"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
