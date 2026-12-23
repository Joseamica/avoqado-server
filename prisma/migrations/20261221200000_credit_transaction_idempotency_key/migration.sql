-- hz:16b4e757:D3: llave del toque en «Canjear» / «Ajustar» un paquete a mano. Aditiva: las filas de hoy quedan en NULL y un índice
-- único de Postgres no compara NULL, así que las apps viejas (sin llave) siguen creando un movimiento por llamada.
ALTER TABLE "CreditTransaction" ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "CreditTransaction_venueId_idempotencyKey_key" ON "CreditTransaction"("venueId", "idempotencyKey");
