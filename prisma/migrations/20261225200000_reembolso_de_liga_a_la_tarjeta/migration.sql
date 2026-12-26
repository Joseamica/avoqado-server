-- hz:866db0a4:D5: un cobro de liga de pago también se devuelve a la tarjeta, con la misma tabla que los pedidos en línea.
-- Aditiva: las filas de pedidos quedan exactamente igual (chargeId puesto; lo nuevo, en null).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "OnlineOrderCardRefund" ALTER COLUMN "chargeId" DROP NOT NULL;
ALTER TABLE "OnlineOrderCardRefund" ADD COLUMN "paymentId" TEXT,
ADD COLUMN "merchantSnapshot" JSONB,
ADD COLUMN "detalle" JSONB;

-- De un pedido o de una liga, nunca de los dos ni de nadie.
ALTER TABLE "OnlineOrderCardRefund" ADD CONSTRAINT "OnlineOrderCardRefund_un_solo_dueno"
CHECK (num_nonnulls("chargeId", "paymentId") = 1);
-- Una liga siempre sabe con qué cuenta de Stripe se cobró.
ALTER TABLE "OnlineOrderCardRefund" ADD CONSTRAINT "OnlineOrderCardRefund_liga_con_su_cuenta"
CHECK ("paymentId" IS NULL OR "merchantSnapshot" IS NOT NULL);

CREATE UNIQUE INDEX "OnlineOrderCardRefund_paymentId_key_key" ON "OnlineOrderCardRefund"("paymentId", "key");

-- Un solo reembolso en camino por cobro de liga.
CREATE UNIQUE INDEX "OnlineOrderCardRefund_uno_en_camino_por_liga" ON "OnlineOrderCardRefund"("paymentId")
WHERE "status" IN ('REQUESTED', 'SENDING', 'PENDING', 'SUCCEEDED');

ALTER TABLE "OnlineOrderCardRefund" ADD CONSTRAINT "OnlineOrderCardRefund_paymentId_fkey"
FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
