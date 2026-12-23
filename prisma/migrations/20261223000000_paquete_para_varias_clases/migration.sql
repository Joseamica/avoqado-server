-- Paquete para varias clases (hz:cf6cbc51:D5): las clases ADICIONALES de un renglón y de su saldo. Dos tablas nuevas y vacías.
-- ADD CONSTRAINT toma un candado sobre "Product", "CreditPackItem" y "CreditItemBalance" hasta el COMMIT: con lock_timeout la
-- migración falla a los 5 s en vez de dejar las ventas formadas detrás.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "CreditPackItemProduct" (
    "creditPackItemId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,

    CONSTRAINT "CreditPackItemProduct_pkey" PRIMARY KEY ("creditPackItemId","productId")
);

-- CreateTable
CREATE TABLE "CreditItemBalanceProduct" (
    "creditItemBalanceId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,

    CONSTRAINT "CreditItemBalanceProduct_pkey" PRIMARY KEY ("creditItemBalanceId","productId")
);

-- CreateIndex
CREATE INDEX "CreditPackItemProduct_productId_idx" ON "CreditPackItemProduct"("productId");

-- CreateIndex
CREATE INDEX "CreditItemBalanceProduct_productId_idx" ON "CreditItemBalanceProduct"("productId");

-- AddForeignKey
ALTER TABLE "CreditPackItemProduct" ADD CONSTRAINT "CreditPackItemProduct_creditPackItemId_fkey" FOREIGN KEY ("creditPackItemId") REFERENCES "CreditPackItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditPackItemProduct" ADD CONSTRAINT "CreditPackItemProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditItemBalanceProduct" ADD CONSTRAINT "CreditItemBalanceProduct_creditItemBalanceId_fkey" FOREIGN KEY ("creditItemBalanceId") REFERENCES "CreditItemBalance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditItemBalanceProduct" ADD CONSTRAINT "CreditItemBalanceProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
