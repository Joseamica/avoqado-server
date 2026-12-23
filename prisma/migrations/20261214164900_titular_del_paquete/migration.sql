-- Tienda en línea (hz:433063d4:D18): la titular de un renglón que vende un paquete, en su propia fila (no en la foto, que
-- leen todos los lectores de renglones). Una fila por renglón; sin fila (la caja del POS) la titular es el cliente de la cuenta.
-- · Tabla nueva y vacía: sus FK se validan al instante. Pero ADD CONSTRAINT toma un candado sobre "OrderItem" y "Venue" hasta el
--   COMMIT; con lock_timeout (molde 20261028100000) la migración falla a los 5 s en vez de dejar las ventas formadas detrás.
-- · Sin llave a "Customer" a propósito: la entrega comprueba que la titular sea clienta del negocio y, si no, retiene el renglón.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "CreditPackLineTitular" (
    "orderItemId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditPackLineTitular_pkey" PRIMARY KEY ("orderItemId")
);

-- AddForeignKey
ALTER TABLE "CreditPackLineTitular" ADD CONSTRAINT "CreditPackLineTitular_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditPackLineTitular" ADD CONSTRAINT "CreditPackLineTitular_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
