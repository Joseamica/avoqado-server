-- Créditos en el carrito (hz:a5bfc2b4:D1): de qué pedido guardado («se prepara al llegar») viene cada movimiento de crédito. Aditiva: las
-- filas de hoy quedan en NULL. La llave nace NOT VALID para no recorrer la tabla con el candado del ALTER puesto (las filas nuevas se
-- revisan igual); la valida la migración siguiente. `lock_timeout`: si la tabla está ocupada, falla a los 5 s en vez de formar canjes detrás.
-- Si salta, no queda nada a medias: `prisma migrate resolve --rolled-back 20261224150000_credito_de_un_pedido_guardado` y vuelve a desplegar.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "CreditTransaction" ADD COLUMN "guardadoId" TEXT;

ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_guardadoId_fkey"
  FOREIGN KEY ("guardadoId") REFERENCES "OnlineOrderGuardado"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
